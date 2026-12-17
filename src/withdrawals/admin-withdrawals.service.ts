import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { createHash } from 'crypto';
import { AdminRole } from '../admins/schemas/admin.schema';
import { Earning } from '../earnings/earnings.schema';
import { funding, HeldLot, releaseEarnedDiamonds, saveFunding } from '../earnings/funding';
import { NotificationsService } from '../notifications/notifications.service';
import { PayoutMethodsService } from '../payout-methods/payout-methods.service';
import { Setting } from '../settings/schemas/setting.schema';
import { Transaction } from '../transactions/schemas/transaction.schema';
import { User } from '../users/schemas/user.schema';
import { AdminWithdrawalActionDto, CompleteWithdrawalPaymentDto, SetFinancialVerificationDto,
  StartWithdrawalPaymentDto, UpdateWithdrawalPolicyDto } from './dto/admin-withdrawals.dto';
import { WithdrawalAudit } from './schemas/withdrawal-audit.schema';
import { Withdrawal } from './schemas/withdrawal.schema';

const statuses = ['pending', 'under_review', 'approved', 'processing', 'paid', 'rejected', 'cancelled', 'failed', 'reconciliation_required'];
const openStatuses = ['pending', 'under_review', 'approved', 'processing', 'reconciliation_required'];

@Injectable()
export class AdminWithdrawalsService {
  constructor(
    @InjectModel(Withdrawal.name) private readonly withdrawals: Model<Withdrawal>,
    @InjectModel(WithdrawalAudit.name) private readonly audit: Model<WithdrawalAudit>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Transaction.name) private readonly transactions: Model<Transaction>,
    @InjectModel(Earning.name) private readonly earnings: Model<Earning>,
    @InjectModel(Setting.name) private readonly settings: Model<Setting>,
    private readonly payoutMethods: PayoutMethodsService,
    private readonly notifications: NotificationsService,
  ) {}

  async summary() {
    const [earningRows, withdrawalRows] = await Promise.all([
      this.earnings.aggregate([{ $group: { _id: null, grossDiamonds: { $sum: '$gross' },
        commissionDiamonds: { $sum: '$commissionDiamonds' }, eligibleDiamonds: { $sum: '$eligible' } } }]).exec(),
      this.withdrawals.aggregate([{ $group: { _id: '$status', count: { $sum: 1 },
        grossAmountMinor: { $sum: '$grossAmountMinor' }, feeAmountMinor: { $sum: '$feeAmountMinor' },
        netAmountMinor: { $sum: '$netAmountMinor' } } }]).exec(),
    ]);
    const byStatus = Object.fromEntries(withdrawalRows.map(row => [row._id, row]));
    const sum = (keys: string[], field: string) => keys.reduce((total, key) => total + (byStatus[key]?.[field] ?? 0), 0);
    return {
      totalEarningsDiamonds: earningRows[0]?.grossDiamonds ?? 0,
      eligibleEarningsDiamonds: earningRows[0]?.eligibleDiamonds ?? 0,
      platformCommissionDiamonds: earningRows[0]?.commissionDiamonds ?? 0,
      paidUsdCents: sum(['paid'], 'netAmountMinor'),
      reservedUsdCents: sum(openStatuses, 'netAmountMinor'),
      paidFeesUsdCents: sum(['paid'], 'feeAmountMinor'),
      pendingCount: sum(['pending', 'under_review'], 'count'),
      rejectedCount: sum(['rejected'], 'count'),
      reconciliationRequiredCount: sum(['reconciliation_required'], 'count'),
      processingCount: sum(['processing'], 'count'),
      byStatus: statuses.map(status => ({ status, count: byStatus[status]?.count ?? 0 })),
    };
  }

  async list(filters: { page?: string; limit?: string; search?: string; status?: string; from?: string; to?: string }) {
    const page = this.parseInteger(filters.page ?? '1', 1, 100000, 'page');
    const limit = this.parseInteger(filters.limit ?? '20', 1, 100, 'limit');
    if (filters.status && !statuses.includes(filters.status)) throw new BadRequestException('Invalid withdrawal status');
    const query: Record<string, any> = {};
    if (filters.status) query.status = filters.status;
    if (filters.from || filters.to) {
      const range: Record<string, Date> = {};
      if (filters.from) range.$gte = this.parseDate(filters.from, 'from');
      if (filters.to) {
        const end = this.parseDate(filters.to, 'to');
        if (/^\d{4}-\d{2}-\d{2}$/.test(filters.to)) end.setUTCHours(23, 59, 59, 999);
        range.$lte = end;
      }
      if (range.$gte && range.$lte && range.$gte > range.$lte) throw new BadRequestException('Invalid date range');
      query.createdAt = range;
    }
    if (filters.search?.trim()) {
      const text = filters.search.trim().slice(0, 100);
      const safe = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const accountMatches = await this.users.find({ $or: [
        { username: new RegExp(safe, 'i') }, { displayName: new RegExp(safe, 'i') },
      ] }).select('_id').limit(200).lean();
      const or: Record<string, unknown>[] = [{ requestId: new RegExp(safe, 'i') }];
      if (Types.ObjectId.isValid(text)) or.push({ _id: new Types.ObjectId(text) });
      if (accountMatches.length) or.push({ user: { $in: accountMatches.map(account => account._id) } });
      query.$or = or;
    }
    const [data, total] = await Promise.all([
      this.withdrawals.find(query).populate('user', 'displayName username avatarUrl')
        .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.withdrawals.countDocuments(query),
    ]);
    return { data: data.map(row => this.safeRecord(row)), total, page, limit };
  }

  async detail(id: string, includePaymentDetails = false) {
    this.validateId(id, 'withdrawal');
    const row = await this.withdrawals.findById(id).select('+heldLots').lean();
    if (!row) throw new NotFoundException('Withdrawal not found');
    const [user, lots, history] = await Promise.all([
      this.users.findById(row.user).select('displayName username avatarUrl +payoutIdentityVerified').lean(),
      this.earnings.find({ _id: { $in: (row.heldLots ?? []).map(lot => lot.earningId) }, user: row.user })
        .select('source gross commissionDiamonds eligible settledAt').lean(),
      this.audit.find({ subjectType: 'withdrawal', subjectId: id }).sort({ createdAt: 1 }).lean(),
    ]);
    const byLot = new Map(lots.map(lot => [String(lot._id), lot]));
    return { ...this.safeRecord(row, includePaymentDetails), user: user && { id: String(user._id), displayName: user.displayName,
      username: user.username, avatarUrl: user.avatarUrl, financialIdentityVerified: user.payoutIdentityVerified === true },
      earningSources: (row.heldLots ?? []).map(held => {
        const lot = byLot.get(held.earningId);
        return { earningId: held.earningId, amount: held.amount, source: lot?.source ?? 'unavailable',
          originalGrossDiamonds: lot?.gross ?? null, eligibleDiamonds: lot?.eligible ?? null,
          commissionDiamonds: lot?.commissionDiamonds ?? null, settledAt: lot?.settledAt ?? null };
      }),
      audit: history.map(entry => ({ action: entry.action, actorId: entry.actorId, actorRole: entry.actorRole,
        fromStatus: entry.fromStatus, toStatus: entry.toStatus, reason: entry.reason, createdAt: entry.createdAt })) };
  }

  async sensitiveDestination(id: string) {
    this.validateId(id, 'withdrawal');
    const row = await this.withdrawals.findById(id).select('+destinationSnapshot').lean();
    if (!row) throw new NotFoundException('Withdrawal not found');
    return { withdrawalId: String(row._id), destination: this.payoutMethods.openWithdrawalSnapshot(row.destinationSnapshot as any) };
  }

  review(id: string, actor: any, input: AdminWithdrawalActionDto) {
    return this.act(id, actor, input, 'review', ['pending', 'under_review'], 'under_review', async (row, adminId) => {
      row.reviewedAt = new Date(); row.reviewedBy = adminId;
    });
  }

  approve(id: string, actor: any, input: AdminWithdrawalActionDto) {
    this.requireSuperAdmin(actor);
    return this.act(id, actor, input, 'approve', ['under_review'], 'approved', async row => {
      row.approvedAt = new Date(); row.approvedBy = String(actor.userId);
    });
  }

  reject(id: string, actor: any, input: AdminWithdrawalActionDto) {
    this.requireSuperAdmin(actor);
    return this.act(id, actor, input, 'reject', ['pending', 'under_review'], 'rejected', async (row, adminId, session) => {
      await this.releaseHold(row, session);
      row.rejectedAt = new Date(); row.rejectedBy = adminId; row.rejectionReason = input.reason.trim();
      await this.failHoldLedger(row, session);
    });
  }

  startPayment(id: string, actor: any, input: StartWithdrawalPaymentDto) {
    this.requireSuperAdmin(actor);
    return this.act(id, actor, input, 'start_payment', ['approved'], 'processing', async row => {
      row.processingAt = new Date(); row.processingBy = String(actor.userId);
      row.paymentReference = input.paymentReference.trim();
      row.paymentProofReference = input.paymentProofReference?.trim();
    }, { paymentReference: input.paymentReference, paymentProofReference: input.paymentProofReference });
  }

  completePayment(id: string, actor: any, input: CompleteWithdrawalPaymentDto) {
    this.requireSuperAdmin(actor);
    return this.act(id, actor, input, 'confirm_paid', ['processing', 'reconciliation_required'], 'paid',
      async (row, adminId, session) => {
        if (row.paymentReference && row.paymentReference !== input.paymentReference.trim()) {
          throw new ConflictException('Payment reference does not match the processing record');
        }
        const owner = await this.users.findOneAndUpdate({ _id: row.user, diamonds: { $gte: row.diamonds } },
          { $inc: { diamonds: -row.diamonds } }, { session, returnDocument: 'before' })
          .select('coins diamonds +funding');
        if (!owner) throw new ConflictException('Withdrawal balance needs review');
        const state = funding(owner);
        const frozen = state.diamonds.frozen ?? 0;
        if (!Number.isSafeInteger(frozen) || frozen < row.diamonds) throw new ConflictException('Withdrawal hold is missing');
        state.diamonds.frozen = frozen - row.diamonds;
        const cashPaid = state.totalWithdrawn + row.netAmountMinor;
        if (!Number.isSafeInteger(cashPaid)) throw new ConflictException('Withdrawn total exceeds safe limits');
        state.totalWithdrawn = cashPaid;
        await saveFunding(this.users.db, session, owner, state, 0, -row.diamonds);

        const paidAt = new Date();
        const ledger = await this.transactions.collection.updateOne({ withdrawalId: String(row._id), status: 'pending' },
          { $set: { status: 'completed', source: 'cash_withdrawal_paid', amount: -row.diamonds,
            currency: 'diamonds', balanceBefore: owner.diamonds, balanceAfter: owner.diamonds - row.diamonds,
            description: `Cash withdrawal ${row.requestId} paid`, createdAt: paidAt, updatedAt: paidAt } }, { session });
        if (ledger.matchedCount !== 1) throw new ConflictException('Withdrawal ledger entry needs review');
        row.paidAt = paidAt; row.paidBy = adminId; row.paymentReference = input.paymentReference.trim();
        row.paymentProofReference = input.paymentProofReference.trim();
      }, { paymentReference: input.paymentReference, paymentProofReference: input.paymentProofReference });
  }

  markFailed(id: string, actor: any, input: AdminWithdrawalActionDto) {
    this.requireSuperAdmin(actor);
    return this.act(id, actor, input, 'confirm_failed', ['processing', 'reconciliation_required'], 'failed',
      async (row, adminId, session) => {
        await this.releaseHold(row, session);
        row.failedAt = new Date(); row.failedBy = adminId; row.failureReason = input.reason.trim();
        await this.failHoldLedger(row, session);
      });
  }

  markUncertain(id: string, actor: any, input: AdminWithdrawalActionDto) {
    this.requireSuperAdmin(actor);
    return this.act(id, actor, input, 'mark_uncertain', ['processing'], 'reconciliation_required', async (row, adminId) => {
      row.reconciliationRequiredAt = new Date(); row.reconciliationRequiredBy = adminId;
      row.reconciliationReason = input.reason.trim();
    });
  }

  async setFinancialVerification(userId: string, actor: any, input: SetFinancialVerificationDto) {
    this.requireSuperAdmin(actor);
    this.validateId(userId, 'user');
    this.validateAction(input);
    const action = input.verified ? 'identity_verified' : 'identity_unverified';
    return this.auditAction('identity', userId, actor, input.actionId, action, input.reason.trim(),
      { verified: input.verified }, async session => {
        const user = await this.users.findOneAndUpdate({ _id: userId, isDeleted: { $ne: true } },
          { $set: { payoutIdentityVerified: input.verified } }, { session, returnDocument: 'before' })
          .select('+payoutIdentityVerified');
        if (!user) throw new NotFoundException('User not found');
        return { fromStatus: user.payoutIdentityVerified === true ? 'verified' : 'unverified',
          toStatus: input.verified ? 'verified' : 'unverified' };
      });
  }

  async getPolicy(includeFullPolicy = false) {
    const setting = await this.settings.findOne({ key: 'withdrawal_policy' }).lean();
    if (!setting) throw new NotFoundException('Withdrawal policy not found');
    const policy = setting.value as Record<string, unknown>;
    return includeFullPolicy ? policy : { enabled: policy?.enabled === true };
  }

  async updatePolicy(actor: any, input: UpdateWithdrawalPolicyDto) {
    this.requireSuperAdmin(actor);
    this.validateAction(input);
    const policy = {
      currency: input.currency, enabled: input.enabled, diamondsPerUsd: input.diamondsPerUsd,
      minimumDiamonds: input.minimumDiamonds, maximumUsdCents: input.maximumUsdCents,
      dailyLimitUsdCents: input.dailyLimitUsdCents, monthlyLimitUsdCents: input.monthlyLimitUsdCents,
      feeBps: input.feeBps, settlementDays: input.settlementDays,
      maxOpenRequests: input.maxOpenRequests, requireVerifiedAccount: input.requireVerifiedAccount,
    };
    if (policy.diamondsPerUsd % 100 !== 0 || policy.dailyLimitUsdCents < policy.maximumUsdCents ||
        policy.monthlyLimitUsdCents < policy.dailyLimitUsdCents) {
      throw new BadRequestException('Withdrawal limits must align with the rate and increase from request to month');
    }
    const fingerprint = this.hash([policy, input.reason.trim()]);
    const actionId = input.actionId;
    const prior = await this.audit.findOne({ subjectType: 'policy', subjectId: 'withdrawal_policy', actionId })
      .select('+fingerprint').lean();
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new ConflictException('This action ID belongs to another policy update');
      return { policy: await this.getPolicy(), replayed: true };
    }
    try {
      return await this.settings.db.transaction(async session => {
        const existing = await this.audit.findOne({ subjectType: 'policy', subjectId: 'withdrawal_policy', actionId })
          .select('+fingerprint').session(session);
        if (existing) {
          if (existing.fingerprint !== fingerprint) throw new ConflictException('This action ID belongs to another policy update');
          const setting = await this.settings.findOne({ key: 'withdrawal_policy' }).session(session);
          return { policy: setting?.value, replayed: true };
        }
        const setting = await this.settings.findOneAndUpdate({ key: 'withdrawal_policy' },
          { $set: { value: policy } }, { session, returnDocument: 'before' });
        if (!setting) throw new NotFoundException('Withdrawal policy not found');
        await new this.audit({ subjectType: 'policy', subjectId: 'withdrawal_policy', actionId,
          fingerprint, actorId: String(actor.userId), actorRole: actor.role, action: 'policy_updated',
          fromStatus: setting.value?.enabled ? 'enabled' : 'disabled', toStatus: policy.enabled ? 'enabled' : 'disabled',
          reason: input.reason.trim(), metadata: { before: setting.value, after: policy } }).save({ session });
        return { policy, replayed: false };
      });
    } catch (error) {
      const committed = await this.audit.findOne({ subjectType: 'policy', subjectId: 'withdrawal_policy', actionId })
        .select('+fingerprint').lean();
      if (committed) {
        if (committed.fingerprint !== fingerprint) throw new ConflictException('This action ID belongs to another policy update');
        return { policy: await this.getPolicy(), replayed: true };
      }
      throw error;
    }
  }

  private async act(id: string, actor: any, input: AdminWithdrawalActionDto, action: string,
    allowed: string[], nextStatus: string,
    mutate: (row: Withdrawal, adminId: string, session: ClientSession) => Promise<void> | void,
    metadata: Record<string, unknown> = {}) {
    this.validateId(id, 'withdrawal');
    this.validateAction(input);
    const subjectId = id;
    const fingerprint = this.hash([action, input.reason.trim(), metadata]);
    const findPrior = () => this.audit.findOne({ subjectType: 'withdrawal', subjectId, actionId: input.actionId })
      .select('+fingerprint');
    try {
      const result = await this.withdrawals.db.transaction(async session => {
        const prior = await findPrior().session(session);
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new ConflictException('This action ID belongs to another withdrawal action');
          const row = await this.withdrawals.findById(id).session(session);
          return { withdrawal: this.safeRecord(row), replayed: true };
        }
        const row = await this.withdrawals.findById(id).select('+heldLots').session(session);
        if (!row) throw new NotFoundException('Withdrawal not found');
        if (!allowed.includes(row.status)) throw new ConflictException(`Cannot ${action} a withdrawal in ${row.status} status`);
        const fromStatus = row.status;
        await mutate(row, String(actor.userId), session);
        row.status = nextStatus;
        await row.save({ session });
        await new this.audit({ subjectType: 'withdrawal', subjectId, actionId: input.actionId,
          fingerprint, actorId: String(actor.userId), actorRole: actor.role, action, fromStatus,
          toStatus: nextStatus, reason: input.reason.trim(), metadata }).save({ session });
        return { withdrawal: this.safeRecord(row), replayed: false };
      }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
      await this.dispatchWithdrawalStatus(result.withdrawal, nextStatus);
      return result;
    } catch (error) {
      const prior = await findPrior().lean();
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new ConflictException('This action ID belongs to another withdrawal action');
        const row = await this.withdrawals.findById(id);
        const result = { withdrawal: this.safeRecord(row), replayed: true };
        await this.dispatchWithdrawalStatus(result.withdrawal, nextStatus);
        return result;
      }
      throw error;
    }
  }

  private async dispatchWithdrawalStatus(withdrawal: any, fallbackStatus: string) {
    if (!withdrawal?.id || !withdrawal?.userId) return;
    const status = withdrawal.status || fallbackStatus;
    const userId = String(withdrawal.userId);
    const withdrawalId = String(withdrawal.id);
    await this.notifications.notifyWithdrawalStatus(userId, withdrawalId, status);
    this.notifications.emitFinancialStateChanged({
      userId, kind: 'withdrawal', withdrawalId, status,
      refreshWallet: ['pending', 'paid', 'rejected', 'cancelled', 'failed'].includes(status),
    });
  }

  private async auditAction(subjectType: 'identity', subjectId: string, actor: any, actionId: string,
    action: string, reason: string, metadata: Record<string, unknown>,
    mutate: (session: ClientSession) => Promise<{ fromStatus: string; toStatus: string }>) {
    const fingerprint = this.hash([action, reason, metadata]);
    const query = { subjectType, subjectId, actionId };
    const prior = await this.audit.findOne(query).select('+fingerprint').lean();
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new ConflictException('This action ID belongs to another identity decision');
      return { replayed: true, status: prior.toStatus };
    }
    try {
      return await this.audit.db.transaction(async session => {
        const existing = await this.audit.findOne(query).select('+fingerprint').session(session);
        if (existing) {
          if (existing.fingerprint !== fingerprint) throw new ConflictException('This action ID belongs to another identity decision');
          return { replayed: true, status: existing.toStatus };
        }
        const state = await mutate(session);
        await new this.audit({ ...query, fingerprint, actorId: String(actor.userId), actorRole: actor.role,
          action, fromStatus: state.fromStatus, toStatus: state.toStatus, reason, metadata }).save({ session });
        return { replayed: false, status: state.toStatus };
      });
    } catch (error) {
      const committed = await this.audit.findOne(query).select('+fingerprint').lean();
      if (committed) {
        if (committed.fingerprint !== fingerprint) throw new ConflictException('This action ID belongs to another identity decision');
        return { replayed: true, status: committed.toStatus };
      }
      throw error;
    }
  }

  private async releaseHold(row: Withdrawal, session: ClientSession) {
    const owner = await this.users.findById(row.user).select('coins diamonds +funding').session(session);
    if (!owner) throw new ConflictException('Withdrawal account needs review');
    const state = funding(owner);
    const released = await releaseEarnedDiamonds(this.withdrawals.db, session, String(row.user), state,
      (row.heldLots ?? []) as HeldLot[]);
    if (released !== row.diamonds) throw new ConflictException('Withdrawal hold amount does not match');
    await saveFunding(this.withdrawals.db, session, owner, state);
  }

  private async failHoldLedger(row: Withdrawal, session: ClientSession) {
    const result = await this.transactions.updateOne({ withdrawalId: String(row._id), status: 'pending' },
      { $set: { status: 'failed' } }, { session });
    if (result.modifiedCount !== 1) throw new ConflictException('Withdrawal ledger entry needs review');
  }

  private safeRecord(row: any, includePaymentDetails = false) {
    if (!row) return null;
    const populatedUser = row.user && typeof row.user === 'object' &&
      ['displayName', 'username', 'avatarUrl'].some(key => key in row.user);
    const user = populatedUser ? {
      id: String(row.user._id ?? row.user.id), displayName: row.user.displayName,
      username: row.user.username, avatarUrl: row.user.avatarUrl,
    } : undefined;
    const userId = user?.id ?? String(row.user?._id ?? row.user);
    return { id: String(row._id), requestId: row.requestId, userId, user,
      payoutMethodId: String(row.payoutMethod), destination: row.destinationSummary,
      diamonds: row.diamonds, currency: row.currency, diamondsPerUsd: row.diamondsPerUsd,
      grossAmountMinor: row.grossAmountMinor, feeBps: row.feeBps, feeAmountMinor: row.feeAmountMinor,
      netAmountMinor: row.netAmountMinor, status: row.status, policyVersion: row.policyVersion,
      ...(includePaymentDetails ? {
        paymentReference: row.paymentReference, paymentProofReference: row.paymentProofReference,
      } : {}),
      rejectionReason: row.rejectionReason, failureReason: row.failureReason,
      reconciliationReason: row.reconciliationReason, reviewedBy: row.reviewedBy, reviewedAt: row.reviewedAt,
      approvedBy: row.approvedBy, approvedAt: row.approvedAt, rejectedBy: row.rejectedBy, rejectedAt: row.rejectedAt,
      processingBy: row.processingBy, processingAt: row.processingAt, paidBy: row.paidBy, paidAt: row.paidAt,
      failedBy: row.failedBy, failedAt: row.failedAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
      cancelledAt: row.cancelledAt };
  }

  private validateAction(input: AdminWithdrawalActionDto) {
    if (!input || !/^[A-Za-z0-9_-]{12,128}$/.test(input.actionId ?? '') ||
        typeof input.reason !== 'string' || !input.reason.trim() || input.reason.trim().length > 500) {
      throw new BadRequestException('A valid action ID and reason are required');
    }
  }

  private validateId(id: string, kind: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException(`Invalid ${kind} ID`);
  }

  private parseInteger(value: string, min: number, max: number, label: string) {
    if (!/^\d+$/.test(value ?? '')) throw new BadRequestException(`Invalid ${label}`);
    const result = Number(value);
    if (!Number.isSafeInteger(result) || result < min || result > max) throw new BadRequestException(`Invalid ${label}`);
    return result;
  }

  private parseDate(value: string, label: string) {
    const date = new Date(value);
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value ?? '');
    if (!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value ?? '') || !Number.isFinite(date.getTime()) ||
        (dateOnly && date.toISOString().slice(0, 10) !== value)) {
      throw new BadRequestException(`Invalid ${label} date`);
    }
    return date;
  }

  private hash(value: unknown) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

  private requireSuperAdmin(actor: any) {
    if (!actor?.isAdmin || actor.role !== AdminRole.SUPER_ADMIN) throw new ForbiddenException('Super administrator permission required');
  }
}
