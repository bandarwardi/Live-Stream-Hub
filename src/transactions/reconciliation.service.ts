import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { createHash } from 'crypto';
import { Transaction } from './schemas/transaction.schema';
import { User } from '../users/schemas/user.schema';
import { Account, Entry, checkLinks, currencies, inspectWallet, unitFor } from './ledger-audit';
import { Earning } from '../earnings/earnings.schema';
import { Withdrawal } from '../withdrawals/schemas/withdrawal.schema';
import { WithdrawalAudit } from '../withdrawals/schemas/withdrawal-audit.schema';
import { Setting } from '../settings/schemas/setting.schema';

const projection = {
  user: 1, currency: 1, type: 1, status: 1, amount: 1, balanceBefore: 1, balanceAfter: 1,
  operationId: 1, createdAt: 1, senderId: 1, recipientId: 1, giftId: 1, referenceId: 1,
  quantity: 1, unitPrice: 1, totalCoins: 1, diamondsGranted: 1, commissionDiamonds: 1, pkId: 1, pkBattleId: 1, source: 1,
  reversalOf: 1, reversedBy: 1,
  convertedDiamonds: 1, rateDiamonds: 1, rateCoins: 1, policyVersion: 1, requestId: 1,
  withdrawalId: 1,
};

type FindingSeverity = 'error' | 'review';
type FinancialFinding = {
  severity: FindingSeverity;
  category: string;
  message: string;
  userId?: string;
  withdrawalId?: string;
  requestId?: string;
  earningId?: string;
  transactionId?: string;
  expected?: number | string;
  actual?: number | string;
  referenceHint?: string;
};

const withdrawalPolicyDefaults = {
  enabled: false, currency: 'USD', diamondsPerUsd: 1000, minimumDiamonds: 5000,
  maximumUsdCents: 50000, dailyLimitUsdCents: 100000, monthlyLimitUsdCents: 500000,
  feeBps: 0, settlementDays: 7, maxOpenRequests: 1, requireVerifiedAccount: true,
};
const activeWithdrawalStatuses = new Set([
  'pending', 'under_review', 'approved', 'processing', 'reconciliation_required',
]);
const releasedWithdrawalStatuses = new Set(['rejected', 'cancelled', 'failed']);
const validEarningSources = new Set(['broadcast', 'voice', 'dm']);
const coinSourceKeys = new Set(['legacy', 'admin', 'reward', 'convertedBonus', 'convertedEarned', 'paid']);

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validInteger(value: unknown, minimum = 0): value is number {
  return Number.isSafeInteger(value) && Number(value) >= minimum;
}

function normalizeWithdrawalPolicy(raw: unknown) {
  if (!isRecord(raw)) return null;
  const policy = { ...withdrawalPolicyDefaults, ...raw };
  const integerFields = ['diamondsPerUsd', 'minimumDiamonds', 'maximumUsdCents', 'dailyLimitUsdCents',
    'monthlyLimitUsdCents', 'feeBps', 'settlementDays', 'maxOpenRequests'] as const;
  const valid = policy.currency === 'USD' && typeof policy.enabled === 'boolean' &&
    typeof policy.requireVerifiedAccount === 'boolean' && integerFields.every(key => validInteger(policy[key])) &&
    policy.diamondsPerUsd >= 100 && policy.minimumDiamonds >= 1 && policy.maximumUsdCents >= 1 &&
    policy.dailyLimitUsdCents >= policy.maximumUsdCents && policy.monthlyLimitUsdCents >= policy.dailyLimitUsdCents &&
    policy.feeBps < 10000 && policy.settlementDays <= 365 && policy.maxOpenRequests >= 1 &&
    policy.diamondsPerUsd % 100 === 0;
  const canonical = Object.fromEntries(Object.keys(withdrawalPolicyDefaults)
    .map(key => [key, (policy as Record<string, unknown>)[key]]));
  const version = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  return { value: policy, version, valid };
}

function safeSum(values: number[]) {
  let total = 0;
  for (const value of values) {
    total += value;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

@Injectable()
export class ReconciliationService {
  private scanning = false;

  constructor(@InjectModel(Transaction.name) private readonly ledger: Model<Transaction>) {}

  // Only load matching counterpart entries for the current batch, including
  // counterparties outside the selected account. Never expose those accounts.
  private async *entries(session: ClientSession, user?: Types.ObjectId): AsyncGenerator<Entry> {
    const cursor = this.ledger.aggregate([
      ...(user ? [{ $match: { user } }] : []),
      { $sort: { user: 1, createdAt: 1, _id: 1 } }, { $project: projection },
    ]).session(session).allowDiskUse(true).cursor<Entry>({ batchSize: 500 });
    try {
      for (;;) {
        const batch: Entry[] = [];
        while (batch.length < 500) {
          const entry = await cursor.next();
          if (!entry) break;
          batch.push(entry);
        }
        if (!batch.length) break;
        const operations = new Set<string>();
        const ids = new Set<string>();
        for (const entry of batch) {
          if (entry.operationId && ['gift_sent', 'gift_received', 'conversion'].includes(entry.type)) operations.add(entry.operationId);
          for (const ref of [entry.reversalOf, entry.reversedBy]) {
            if (ref && /^[a-f0-9]{24}$/i.test(ref)) ids.add(ref);
          }
        }
        const conditions: Record<string, unknown>[] = [];
        if (operations.size) conditions.push({ operationId: { $in: [...operations] }, type: { $in: ['gift_sent', 'gift_received', 'conversion'] } });
        if (ids.size) conditions.push({ _id: { $in: [...ids].map(id => new Types.ObjectId(id)) } });
        const linked = conditions.length ? await this.ledger.aggregate<Entry>([
          { $match: { $or: conditions } }, { $project: projection },
        ]).session(session).exec() : [];
        checkLinks(batch, linked);
        yield* batch;
        if (batch.length < 500) break;
      }
    } finally {
      await cursor.close();
    }
  }

  async report(userId?: string, scope = 'all', page = '1') {
    if ((userId !== undefined && (typeof userId !== 'string' || !/^[a-f0-9]{24}$/i.test(userId))) ||
        !['all', 'error', 'review', 'matched'].includes(scope) ||
        typeof page !== 'string' || !/^[1-9]\d{0,7}$/.test(page)) {
      throw new BadRequestException('تحقق من رقم الحساب وخيارات التقرير');
    }
    if (!userId && this.scanning) throw new ConflictException('هناك مطابقة شاملة قيد التنفيذ. أعد المحاولة بعد اكتمالها.');
    if (!userId) this.scanning = true;
    try {
      const session = await this.ledger.db.startSession({ snapshot: true });
      try {
        return await this.scan(session, userId ? new Types.ObjectId(userId) : undefined, scope, Number(page));
      } finally {
        await session.endSession();
      }
    } finally {
      if (!userId) this.scanning = false;
    }
  }

  private async scan(session: ClientSession, user: Types.ObjectId | undefined, scope: string, page: number) {
    const startedAt = new Date();
    const accounts = this.ledger.db.model<User>(User.name).aggregate([
      ...(user ? [{ $match: { _id: user } }] : []),
      { $sort: { _id: 1 } }, { $project: { username: 1, coins: 1, diamonds: 1, xp: 1, isDeleted: 1 } },
    ]).session(session).cursor<Account>({ batchSize: 500 });
    const entries = this.entries(session, user);
    const summaries = currencies.map(currency => ({
      currency, matched: 0, error: 0, review: 0, excess: 0n, shortage: 0n,
    }));
    const rows: ReturnType<typeof inspectWallet>[] = [];
    const pageSize = 100;
    let total = 0, scanned = 0, orphaned = 0, transactions = 0, ignored = 0;
    try {
      let account = await accounts.next();
      let next = await entries.next();
      // Merge the two ordered streams so accounts without transactions and
      // transactions whose account has disappeared are both included.
      while (account || !next.done) {
        const id = !account || (!next.done && String(next.value.user) < String(account._id))
          ? String(next.value!.user) : String(account._id);
        const current = account && String(account._id) === id ? account : undefined;
        const history: Entry[] = [];
        while (!next.done && String(next.value.user) === id) {
          const entry = next.value;
          history.push(entry);
          transactions++;
          if (['failed', 'pending'].includes(entry.status)) ignored++;
          next = await entries.next();
        }
        if (current) scanned++;
        else orphaned++;
        for (const summary of summaries) {
          if (!current && !history.some(row => !unitFor(row) || unitFor(row) === summary.currency)) continue;
          const wallet = inspectWallet(current, id, summary.currency, history);
          if (wallet.status === 'error') summary.error++;
          else if (wallet.status === 'review') summary.review++;
          else summary.matched++;
          if (wallet.difference !== null) {
            const delta = BigInt(wallet.difference);
            if (delta > 0n) summary.excess += delta;
            else summary.shortage -= delta;
          }
          if (scope === 'all' ? !user && wallet.status === 'matched' : scope !== wallet.status) continue;
          if (total++ >= (page - 1) * pageSize && rows.length < pageSize) rows.push(wallet);
        }
        if (current) account = await accounts.next();
      }
    } finally {
      await entries.return(undefined);
      await accounts.close();
    }
    if (user && !scanned && !orphaned) throw new NotFoundException('لا يوجد حساب أو سجل لهذا المعرّف');
    return {
      startedAt, finishedAt: new Date(), scanned, orphaned, transactions, ignored,
      page, pageSize, total, rows,
      summaries: summaries.map(s => ({ ...s, excess: s.excess.toString(), shortage: s.shortage.toString() })),
      financialAudit: await this.scanFinancial(session, user, scope, page),
    };
  }

  private async scanFinancial(session: ClientSession, user: Types.ObjectId | undefined, scope: string, page: number) {
    const db = this.ledger.db;
    const withdrawals = db.model<Withdrawal>(Withdrawal.name);
    const earnings = db.model<Earning>(Earning.name);
    const audits = db.model<WithdrawalAudit>(WithdrawalAudit.name);
    const settings = db.model<Setting>(Setting.name);
    const users = db.model<User>(User.name);
    const findings: FinancialFinding[] = [];
    const totals = { error: 0, review: 0 };
    const pageSize = 100;
    let total = 0, scannedWithdrawals = 0, scannedEarnings = 0, scannedAccounts = 0;
    const include = (finding: FinancialFinding) => {
      totals[finding.severity]++;
      const matches = scope === 'all' || scope === finding.severity;
      if (matches && total++ >= (page - 1) * pageSize && findings.length < pageSize) findings.push(finding);
    };
    const add = (severity: FindingSeverity, category: string, message: string,
      refs: Omit<FinancialFinding, 'severity' | 'category' | 'message'> = {}) =>
      include({ severity, category, message, ...refs });

    const [currentSetting, policyAuditRows] = await Promise.all([
      settings.findOne({ key: 'withdrawal_policy' }).select('value updatedAt').session(session).lean().exec(),
      audits.find({ subjectType: 'policy', subjectId: 'withdrawal_policy' })
        .select('createdAt +metadata').sort({ createdAt: 1, _id: 1 }).session(session).lean().exec(),
    ]);
    const auditRows = policyAuditRows as any[];
    const firstBefore = auditRows.length && isRecord(auditRows[0]?.metadata?.before)
      ? auditRows[0].metadata.before : undefined;
    const initialRaw = firstBefore ?? currentSetting?.value;
    const initialPolicy = normalizeWithdrawalPolicy(initialRaw);
    const policyTimeline = auditRows.map(row => ({
      at: row.createdAt as Date,
      policy: normalizeWithdrawalPolicy(row.metadata?.after),
    })).filter(row => Number.isFinite(row.at?.getTime?.()) && row.policy);
    const policyFor = (createdAt: Date) => {
      let selected = initialPolicy;
      let known = !!initialPolicy && (!auditRows.length || !!firstBefore);
      for (const row of policyTimeline) {
        if (row.at > createdAt) break;
        selected = row.policy;
        known = true;
      }
      return { policy: selected, known };
    };

    const ledgerFilter: Record<string, unknown> = { type: 'withdrawal' };
    if (user) ledgerFilter.user = user;
    const ledgerByWithdrawal = new Map<string, any[]>();
    const ledgerCursor = this.ledger.find(ledgerFilter)
      .select('user amount currency type status source requestId operationId referenceId withdrawalId balanceBefore balanceAfter createdAt')
      .sort({ createdAt: 1, _id: 1 }).session(session).lean().cursor();
    try {
      for await (const entry of ledgerCursor) {
        const id = typeof entry.withdrawalId === 'string' ? entry.withdrawalId : '';
        if (!id) {
          add('error', 'withdrawal_ledger_unlinked', 'قيد سحب بلا معرّف طلب سحب مرتبط', {
            userId: String(entry.user), transactionId: String(entry._id),
          });
          continue;
        }
        const list = ledgerByWithdrawal.get(id) ?? [];
        list.push(entry);
        ledgerByWithdrawal.set(id, list);
      }
    } finally {
      await ledgerCursor.close();
    }

    const seenWithdrawals = new Set<string>();
    const userTotals = new Map<string, { frozen: number; paidNet: number }>();
    const heldLots = new Map<string, { amount: number; userId: string; withdrawals: { id: string; requestId: string }[] }>();
    const paymentRefs = new Map<string, { count: number; first: { id: string; requestId: string }; hint: string }>();
    const withdrawalFilter: Record<string, unknown> = user ? { user: String(user) } : {};
    const withdrawalCursor = withdrawals.find(withdrawalFilter)
      .select('user requestId diamonds currency diamondsPerUsd grossAmountMinor feeBps feeAmountMinor netAmountMinor policyVersion status paymentReference paidAt rejectedAt cancelledAt failedAt createdAt +heldLots')
      .sort({ createdAt: 1, _id: 1 }).session(session).lean().cursor();
    try {
      for await (const row of withdrawalCursor) {
        scannedWithdrawals++;
        const id = String(row._id), userId = String(row.user);
        seenWithdrawals.add(id);
        const refs = { userId, withdrawalId: id, requestId: row.requestId };
        const userTotal = userTotals.get(userId) ?? { frozen: 0, paidNet: 0 };
        const createdAtValid = row.createdAt instanceof Date && Number.isFinite(row.createdAt.getTime());
        if (!createdAtValid) add('error', 'withdrawal_created_at_missing', 'طلب السحب بلا وقت إنشاء صالح', refs);
        if (activeWithdrawalStatuses.has(row.status)) {
          if (!validInteger(row.diamonds, 1)) {
            add('error', 'withdrawal_amount_invalid', 'قيمة الألماس المحجوزة في الطلب غير صالحة', refs);
          } else {
            userTotal.frozen += row.diamonds;
            if (!Number.isSafeInteger(userTotal.frozen)) add('error', 'withdrawal_total_overflow', 'إجمالي حجوزات الحساب يتجاوز حدود الدقة', refs);
          }
          const lots = Array.isArray(row.heldLots) ? row.heldLots : [];
          const lotTotal = safeSum(lots.filter((lot: any) => validInteger(lot?.amount, 1)).map((lot: any) => lot.amount));
          const validLots = lots.length > 0 && lots.every((lot: any) => typeof lot?.earningId === 'string' &&
            lot.earningId.length > 0 && validInteger(lot.amount, 1));
          if (!validLots || lotTotal !== row.diamonds) {
            add('error', 'withdrawal_hold_missing', 'الحجز لا يحتوي حصص أرباح صالحة تطابق مبلغ الطلب', {
              ...refs, expected: row.diamonds, actual: lotTotal ?? 'invalid',
            });
          }
          for (const lot of lots) {
            if (typeof lot?.earningId !== 'string' || !lot.earningId || !validInteger(lot?.amount, 1)) continue;
            const previous = heldLots.get(lot.earningId) ?? { amount: 0, userId, withdrawals: [] };
            previous.amount += lot.amount;
            previous.withdrawals.push({ id, requestId: row.requestId });
            heldLots.set(lot.earningId, previous);
          }
        }
        if (row.status === 'paid') {
          if (validInteger(row.netAmountMinor)) {
            userTotal.paidNet += row.netAmountMinor;
            if (!Number.isSafeInteger(userTotal.paidNet)) add('error', 'withdrawn_total_overflow', 'إجمالي المدفوعات يتجاوز حدود الدقة', refs);
          }
          if (!row.paidAt) add('error', 'paid_without_settlement', 'الطلب معلّم كمدفوع دون وقت تسوية مسجل', refs);
          if (!(typeof row.paymentReference === 'string' && row.paymentReference.trim())) {
            add('error', 'paid_without_reference', 'الطلب معلّم كمدفوع دون مرجع دفع', refs);
          }
        }
        userTotals.set(userId, userTotal);

        if (row.paymentReference != null && typeof row.paymentReference !== 'string') {
          add('error', 'payment_reference_invalid', 'مرجع الدفع ليس نصاً صالحاً', refs);
        }
        if (typeof row.paymentReference === 'string' && row.paymentReference.trim()) {
          const normalized = row.paymentReference.trim().toLowerCase();
          const previous = paymentRefs.get(normalized);
          const hint = normalized.length > 6 ? normalized.slice(-6) : normalized;
          if (previous) previous.count++;
          else paymentRefs.set(normalized, { count: 1, first: { id, requestId: row.requestId }, hint });
        }

        if (!validInteger(row.diamonds, 1) || !validInteger(row.diamondsPerUsd, 1) ||
            !validInteger(row.grossAmountMinor) || !validInteger(row.feeBps) || row.feeBps >= 10000 ||
            !validInteger(row.feeAmountMinor) || !validInteger(row.netAmountMinor) || row.currency !== 'USD') {
          add('error', 'withdrawal_policy_amount_invalid', 'مبالغ السحب أو عملته تحتوي قيماً غير صالحة', refs);
        } else {
          const grossNumerator = BigInt(row.diamonds) * 100n;
          const rate = BigInt(row.diamondsPerUsd);
          const divisible = grossNumerator % rate === 0n;
          const expectedGross = divisible ? Number(grossNumerator / rate) : null;
          const expectedFee = expectedGross === null ? null : Number(BigInt(expectedGross) * BigInt(row.feeBps) / 10000n);
          const expectedNet = expectedGross === null || expectedFee === null ? null : expectedGross - expectedFee;
          if (expectedGross === null || !Number.isSafeInteger(expectedGross) || row.grossAmountMinor !== expectedGross ||
              row.feeAmountMinor !== expectedFee || row.netAmountMinor !== expectedNet) {
            add('error', 'withdrawal_fee_arithmetic_mismatch', 'المبلغ الإجمالي أو العمولة أو الصافي لا يطابق حساب الطلب', {
              ...refs, expected: expectedNet ?? 'unrepresentable', actual: row.netAmountMinor,
            });
          }
          const effective = createdAtValid ? policyFor(row.createdAt) : { policy: null, known: false };
          if (!effective.policy || !effective.known) {
            add('review', 'withdrawal_policy_snapshot_unavailable', 'لا تتوفر نسخة سياسة معتمدة يمكن مطابقتها بتاريخ الطلب', refs);
          } else {
            const policy = effective.policy;
            if (!policy.valid) add('error', 'withdrawal_policy_invalid', 'نسخة سياسة السحب المعتمدة غير صالحة', refs);
            if (row.policyVersion !== policy.version || row.diamondsPerUsd !== policy.value.diamondsPerUsd ||
                row.feeBps !== policy.value.feeBps || row.currency !== policy.value.currency) {
              add('error', 'withdrawal_policy_snapshot_mismatch', 'سعر الطلب أو عمولته لا يطابق نسخة السياسة السارية وقت إنشائه', {
                ...refs, expected: policy.version, actual: row.policyVersion,
              });
            }
            if (!policy.value.enabled || row.diamonds < policy.value.minimumDiamonds ||
                row.grossAmountMinor > policy.value.maximumUsdCents) {
              add('error', 'withdrawal_policy_limits_mismatch', 'الطلب لا يطابق حدود أو حالة سياسة السحب وقت إنشائه', refs);
            }
          }
        }

        const expectedLedgerStatus = activeWithdrawalStatuses.has(row.status) ? 'pending' :
          row.status === 'paid' ? 'completed' : releasedWithdrawalStatuses.has(row.status) ? 'failed' : undefined;
        const linked = ledgerByWithdrawal.get(id) ?? [];
        if (linked.length !== 1) {
          add('error', linked.length ? 'withdrawal_ledger_duplicate' : 'withdrawal_ledger_missing',
            linked.length ? 'للطلب أكثر من قيد سحب في دفتر المعاملات' : 'طلب السحب بلا قيد مقابل في دفتر المعاملات', {
              ...refs, actual: linked.length, expected: 1,
            });
        }
        for (const entry of linked) {
          if (expectedLedgerStatus && (entry.status !== expectedLedgerStatus || entry.amount !== -row.diamonds ||
              entry.currency !== 'diamonds' || String(entry.user) !== userId || entry.requestId !== row.requestId ||
              entry.operationId !== id || entry.referenceId !== id ||
              entry.source !== (row.status === 'paid' ? 'cash_withdrawal_paid' : 'cash_withdrawal'))) {
            add('error', 'withdrawal_ledger_mismatch', 'قيد دفتر السحب لا يطابق المبلغ أو الحساب أو الحالة المطلوبة', {
              ...refs, transactionId: String(entry._id), expected: `${expectedLedgerStatus}:${-row.diamonds}`,
              actual: `${entry.status}:${entry.amount}`,
            });
          }
        }
        if (!expectedLedgerStatus) add('review', 'withdrawal_status_unrecognized', 'حالة طلب السحب تحتاج مراجعة يدوية', refs);
        if (releasedWithdrawalStatuses.has(row.status) && !row.rejectedAt && !row.cancelledAt && !row.failedAt) {
          add('error', 'withdrawal_release_unrecorded', 'الطلب المرفوض أو الملغى أو الفاشل بلا وقت تحرير مسجل', refs);
        }
      }
    } finally {
      await withdrawalCursor.close();
    }

    for (const [reference, duplicate] of paymentRefs) {
      if (duplicate.count > 1) add('error', 'duplicate_payment_reference', 'مرجع الدفع مستخدم في أكثر من طلب سحب', {
        withdrawalId: duplicate.first.id, requestId: duplicate.first.requestId,
        referenceHint: duplicate.hint, actual: duplicate.count,
      });
    }
    for (const [id, rows] of ledgerByWithdrawal) {
      if (!seenWithdrawals.has(id)) {
        for (const entry of rows) add('error', 'withdrawal_ledger_orphan', 'قيد السحب يشير إلى طلب غير موجود', {
          userId: String(entry.user), withdrawalId: id, requestId: entry.requestId,
          transactionId: String(entry._id),
        });
      }
    }

    const earningTotals = new Map<string, { earned: number; pending: number }>();
    const seenHeldLots = new Set<string>();
    const earningFilter: Record<string, unknown> = user ? { user: String(user) } : {};
    const earningCursor = earnings.find(earningFilter)
      .select('user source coinSources gross commissionBps commissionDiamonds eligible bonus remainingEligible remainingBonus status settledAt createdAt')
      .sort({ createdAt: 1, _id: 1 }).session(session).lean().cursor();
    try {
      for await (const row of earningCursor) {
        scannedEarnings++;
        const earningId = String(row._id), userId = String(row.user);
        const refs = { userId, earningId };
        const numericFields = ['gross', 'commissionBps', 'commissionDiamonds', 'eligible', 'bonus', 'remainingEligible', 'remainingBonus'];
        if (numericFields.some(key => !validInteger((row as any)[key])) || row.gross <= 0 || row.commissionBps >= 10000) {
          add('error', 'earning_amount_invalid', 'مصدر الربح يحتوي مبلغاً أو معدل عمولة غير صالح', refs);
        } else {
          const coinSources = isRecord(row.coinSources) ? row.coinSources : {};
          const validSources = Object.entries(coinSources).every(([key, value]) => coinSourceKeys.has(key) && validInteger(value));
          const sourceGross = validSources ? safeSum(Object.values(coinSources) as number[]) : null;
          if (!validSources || sourceGross !== row.gross) {
            add('error', 'earning_coin_source_mismatch', 'مصادر العملات لا تساوي إجمالي الهدية أو تحتوي نوعاً غير معروف', {
              ...refs, expected: row.gross, actual: sourceGross ?? 'invalid',
            });
          }
          const expectedCommission = Number(BigInt(row.gross) * BigInt(row.commissionBps) / 10000n);
          const net = row.gross - expectedCommission;
          const verifiedCoins = safeSum([
            validInteger(coinSources.paid) ? coinSources.paid : 0,
            validInteger(coinSources.convertedEarned) ? coinSources.convertedEarned : 0,
          ]);
          const sourceEligible = validEarningSources.has(row.source);
          const maximumEligible = sourceEligible && verifiedCoins !== null
            ? Number(BigInt(net) * BigInt(verifiedCoins) / BigInt(row.gross)) : 0;
          if (row.commissionDiamonds !== expectedCommission || row.eligible + row.bonus !== net ||
              row.remainingEligible > row.eligible || row.remainingBonus > row.bonus) {
            add('error', 'earning_calculation_mismatch', 'صافي الربح أو العمولة أو الرصيد المتبقي لا يطابق الحساب المسجل', {
              ...refs, expected: net, actual: row.eligible + row.bonus,
            });
          }
          if (row.eligible > 0 && !sourceEligible) {
            add('error', 'eligible_earning_invalid_source', 'يوجد ربح مؤهل بمصدر غير مسموح', refs);
          } else if (row.source === 'broadcast' || row.source === 'voice') {
            if (row.eligible !== maximumEligible) add('error', 'eligible_earning_source_amount_mismatch',
              'قيمة الربح المؤهل لا تتبع مصدر العملات الموثق', { ...refs, expected: maximumEligible, actual: row.eligible });
          } else if (row.source === 'dm' && row.eligible !== 0 && row.eligible !== maximumEligible) {
            add('review', 'dm_earning_policy_ambiguous', 'قيمة ربح الرسائل الخاصة تختلف عن المصدر الموثق ولا تتوفر نسخة إعداد DM التاريخية', {
              ...refs, expected: maximumEligible, actual: row.eligible,
            });
          }
          if (row.status === 'pending' && row.eligible <= 0) {
            add('error', 'pending_earning_without_entitlement', 'ربح معلّق بلا استحقاق مؤهل', refs);
          }
          if (row.status === 'earned' && row.eligible > 0 && !row.settledAt) {
            add('error', 'earning_settlement_missing', 'ربح مؤهل بحالة مستحق دون وقت تسوية', refs);
          }
          if (row.status === 'refunded' && (row.remainingEligible !== 0 || row.remainingBonus !== 0)) {
            add('error', 'refunded_earning_balance', 'ربح مسترد ما زال يحمل رصيداً قابلاً للصرف', refs);
          }
        }

        const held = heldLots.get(earningId);
        if (held) {
          seenHeldLots.add(earningId);
          if (held.userId !== userId || row.status !== 'earned') {
            const ref = held.withdrawals[0];
            add('error', 'withdrawal_hold_earning_invalid', 'حصة الحجز لا تخص ربحاً مستحقاً لهذا الحساب', {
              userId: held.userId, earningId, withdrawalId: ref?.id, requestId: ref?.requestId,
            });
          }
          if (validInteger(row.eligible) && validInteger(row.remainingEligible) && held.amount + row.remainingEligible > row.eligible) {
            const ref = held.withdrawals[0];
            add('error', 'withdrawal_hold_overallocated', 'الرصيد المتبقي والحجز النشط يتجاوزان استحقاق الربح الأصلي', {
              userId, earningId, withdrawalId: ref?.id, requestId: ref?.requestId,
              expected: row.eligible, actual: held.amount + row.remainingEligible,
            });
          }
        }

        if (row.status === 'earned' || row.status === 'pending') {
          const sum = earningTotals.get(userId) ?? { earned: 0, pending: 0 };
          const key = row.status;
          const balance = row.remainingEligible;
          if (validInteger(balance)) {
            sum[key] += balance;
            if (!Number.isSafeInteger(sum[key])) add('error', 'earning_total_overflow', 'إجمالي أرصدة الأرباح يتجاوز حدود الدقة', refs);
          }
          earningTotals.set(userId, sum);
        }
      }
    } finally {
      await earningCursor.close();
    }
    for (const [earningId, held] of heldLots) {
      if (seenHeldLots.has(earningId)) continue;
      const ref = held.withdrawals[0];
      add('error', 'withdrawal_hold_earning_missing', 'طلب سحب يحجز حصة ربح غير موجودة', {
        userId: held.userId, earningId, withdrawalId: ref?.id, requestId: ref?.requestId,
      });
    }

    const ownerCursor = users.find(user ? { _id: user } : {})
      .select('+funding').sort({ _id: 1 }).session(session).lean().cursor();
    const seenUsers = new Set<string>();
    try {
      for await (const owner of ownerCursor) {
        scannedAccounts++;
        const userId = String(owner._id);
        seenUsers.add(userId);
        const wallet = (isRecord(owner.funding) ? owner.funding : {}) as Record<string, any>;
        const diamondBuckets = (isRecord(wallet.diamonds) ? wallet.diamonds : {}) as Record<string, any>;
        const withdraw = userTotals.get(userId) ?? { frozen: 0, paidNet: 0 };
        const earningsForUser = earningTotals.get(userId) ?? { earned: 0, pending: 0 };
        const buckets = [
          ['frozen', withdraw.frozen, diamondBuckets.frozen ?? 0, 'frozen_balance_mismatch', 'رصيد الألماس المجمد لا يساوي طلبات السحب النشطة'],
          ['totalWithdrawn', withdraw.paidNet, wallet.totalWithdrawn ?? 0, 'withdrawn_total_mismatch', 'إجمالي المسحوبات لا يساوي صافي الطلبات المدفوعة'],
          ['earned', earningsForUser.earned, diamondBuckets.earned ?? 0, 'earned_balance_mismatch', 'رصيد الأرباح المستحقة لا يساوي حصص الأرباح المتبقية'],
          ['pending', earningsForUser.pending, diamondBuckets.pending ?? 0, 'pending_earnings_mismatch', 'رصيد الأرباح المعلقة لا يساوي حصص الأرباح غير المسواة'],
        ] as const;
        for (const [bucket, expected, actual, category, message] of buckets) {
          if (!validInteger(actual)) add('error', `${category}_invalid`, `قيمة ${bucket} في حساب التمويل غير صالحة`, { userId });
          else if (expected !== actual) add('error', category, message, { userId, expected, actual });
        }
        userTotals.delete(userId);
        earningTotals.delete(userId);
      }
    } finally {
      await ownerCursor.close();
    }
    for (const [userId, amount] of userTotals) {
      if (!seenUsers.has(userId) && (amount.frozen || amount.paidNet)) {
        add('error', 'withdrawal_owner_missing', 'طلب سحب أو دفعة مرتبطة بحساب غير موجود', { userId });
      }
    }
    for (const [userId, balance] of earningTotals) {
      if (!seenUsers.has(userId) && (balance.earned || balance.pending)) {
        add('error', 'earning_owner_missing', 'أرباح مؤهلة مرتبطة بحساب غير موجود', { userId });
      }
    }

    return {
      scannedWithdrawals, scannedEarnings, scannedAccounts, page, pageSize, total, findings,
      summary: { error: totals.error, review: totals.review, matched: totals.error === 0 && totals.review === 0 },
    };
  }
}
