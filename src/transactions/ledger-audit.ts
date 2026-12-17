import { Transaction } from './schemas/transaction.schema';

export const currencies = ['coins', 'diamonds', 'xp'] as const;
export type Currency = typeof currencies[number];
export type Account = Record<Currency, number> & { _id: unknown; username: string; isDeleted?: boolean };
export type Entry = Pick<Transaction, 'amount' | 'type' | 'status' | 'currency' | 'operationId' |
  'balanceBefore' | 'balanceAfter' | 'senderId' | 'recipientId' | 'referenceId' | 'source' |
  'giftId' | 'totalCoins' | 'diamondsGranted' | 'commissionDiamonds' | 'quantity' | 'unitPrice' | 'reversedBy' | 'reversalOf' | 'pkId' | 'pkBattleId' |
  'convertedDiamonds' | 'rateDiamonds' | 'rateCoins' | 'policyVersion' | 'requestId'> &
  { user: unknown; _id: unknown; createdAt: Date; problems?: string[] };

export function unitFor(row: Entry) {
  if (currencies.includes(row.currency as Currency)) return row.currency as Currency;
  if (row.currency) return;
  if (row.type === 'gift_received') return 'diamonds';
  if (['gift_sent', 'admin_adjustment', 'deposit', 'store_purchase'].includes(row.type)) return 'coins';
}

export function validConversionPair(rows: Entry[]) {
  const debit = rows.find(t => t.currency === 'diamonds');
  const credit = rows.find(t => t.currency === 'coins');
  if (rows.length !== 2 || !debit || !credit || !debit.operationId || !debit.requestId || !debit.user ||
      String(debit._id) !== debit.operationId || String(debit.user) !== String(credit.user)) return false;
  const { rateDiamonds, rateCoins, convertedDiamonds, totalCoins, policyVersion } = debit;
  if (!rateDiamonds || !rateCoins || !convertedDiamonds || !totalCoins || !policyVersion ||
      ![rateDiamonds, rateCoins, convertedDiamonds, totalCoins, policyVersion].every(n => Number.isSafeInteger(n) && n > 0) ||
      rateCoins >= rateDiamonds || convertedDiamonds % rateDiamonds !== 0 ||
      convertedDiamonds / rateDiamonds * rateCoins !== totalCoins) return false;
  return debit.amount === -convertedDiamonds && credit.amount === totalCoins &&
    rows.every(t => t.type === 'conversion' && t.status === 'completed' && t.referenceId === debit.operationId &&
      valid(t.balanceBefore) && valid(t.balanceAfter) && t.balanceBefore + t.amount === t.balanceAfter) &&
    (['requestId','operationId','rateDiamonds','rateCoins','convertedDiamonds','totalCoins','policyVersion'] as const)
      .every(k => debit[k] === credit[k]);
}

export function checkLinks(rows: Entry[], linked: Entry[]) {
  const byId = new Map(linked.map(t => [String(t._id), t]));
  const gifts = new Map<string, Entry[]>();
  const conversions = new Map<string, Entry[]>();
  for (const t of linked) {
    if (t.type === 'conversion' && t.operationId) {
      const pair = conversions.get(t.operationId) ?? [];
      pair.push(t);
      conversions.set(t.operationId, pair);
    }
    if (t.operationId && ['gift_sent', 'gift_received'].includes(t.type)) {
      const group = gifts.get(t.operationId) ?? [];
      group.push(t);
      gifts.set(t.operationId, group);
    }
  }
  for (const row of rows) {
    if (row.type === 'conversion' && !validConversionPair(conversions.get(row.operationId ?? '') ?? [])) {
      row.problems = ['قيود تحويل الألماس ناقصة أو مكررة أو لا تطابق الحساب والسعر والأرصدة'];
      continue;
    }
    if (row.status === 'pending' || row.status === 'failed') continue;
    const issues: string[] = [];
    if (row.currency && !row.operationId) issues.push('قيد حديث بلا معرّف عملية');
    if (row.type === 'admin_adjustment' && row.operationId && !['coins', 'diamonds'].includes(row.currency ?? '')) {
      issues.push('وحدة التعديل الإداري غير صالحة');
    }
    if (row.type === 'reward' && row.amount <= 0) issues.push('قيمة المكافأة غير صالحة');
    if (row.type === 'refund' || row.reversalOf || row.reversedBy || (row.status === 'refunded' && row.operationId)) {
      const refund = row.type === 'refund';
      const other = byId.get((refund ? row.reversalOf : row.reversedBy) ?? '');
      const source = refund ? other : row;
      const reversal = refund ? row : other;
      if (!source || !reversal || source.status !== 'refunded' || source.type === 'refund' ||
          reversal.status !== 'completed' || reversal.type !== 'refund' ||
          source.reversedBy !== String(reversal._id) || reversal.reversalOf !== String(source._id) ||
          String(source.user) !== String(reversal.user) || source.currency !== reversal.currency ||
          source.amount !== -reversal.amount || reversal.referenceId !== source.operationId) {
        issues.push('قيد الاسترداد مفقود أو لا يعكس القيد الأصلي');
      }
    }
    if (row.operationId && ['gift_sent', 'gift_received'].includes(row.type)) {
      const pair = gifts.get(row.operationId) ?? [];
      const sent = pair.find(t => t.type === 'gift_sent');
      const received = pair.find(t => t.type === 'gift_received');
      if (pair.length !== 2 || !sent || !received || sent.status !== received.status ||
          String(sent._id) !== row.operationId || sent.senderId !== String(sent.user) ||
          sent.recipientId !== String(received.user) || sent.senderId === sent.recipientId ||
          sent.currency !== 'coins' || received.currency !== 'diamonds' ||
          sent.amount >= 0 || !Number.isSafeInteger(sent.commissionDiamonds ?? 0) || (sent.commissionDiamonds ?? 0) < 0 ||
          received.amount <= 0 || -sent.amount !== received.amount + (sent.commissionDiamonds ?? 0) || sent.totalCoins !== -sent.amount ||
          sent.diamondsGranted !== received.amount || !sent.quantity || !sent.unitPrice ||
          !Number.isSafeInteger(sent.quantity) || !Number.isSafeInteger(sent.unitPrice) ||
          sent.quantity < 1 || sent.unitPrice < 1 || !sent.giftId || !sent.referenceId ||
          sent.quantity * sent.unitPrice !== sent.totalCoins ||
          (sent.pkBattleId && (sent.source !== 'broadcast' || !sent.pkId || !/^[a-f\d]{24}$/.test(sent.pkBattleId))) ||
          (['senderId','recipientId','referenceId','giftId','quantity','unitPrice','totalCoins',
            'diamondsGranted','commissionDiamonds','source','pkId','pkBattleId'] as const).some(key => sent[key] !== received[key])) {
        issues.push('طرفا الهدية غير متطابقين أو أحدهما مفقود');
      }
    }
    row.problems = issues;
  }
}

const valid = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

// IDs of gift receipts are hashes. For equal timestamps, use the balance links,
// not ObjectId ordering, to reconstruct a possible start and end of the group.
function endpoints(group: Entry[], previous?: number) {
  if (group.length === 1) return { start: group[0].balanceBefore!, end: group[0].balanceAfter! };
  const degree = new Map<number, number>();
  const edges = new Map<number, number[]>();
  for (const row of group) {
    const a = row.balanceBefore!, b = row.balanceAfter!;
    degree.set(a, (degree.get(a) ?? 0) + 1);
    degree.set(b, (degree.get(b) ?? 0) - 1);
    for (const [from, to] of [[a,b],[b,a]]) {
      const neighbours = edges.get(from) ?? [];
      neighbours.push(to);
      edges.set(from, neighbours);
    }
  }
  const seen = new Set<number>();
  const stack = [group[0].balanceBefore!];
  while (stack.length) {
    const point = stack.pop()!;
    if (seen.has(point)) continue;
    seen.add(point);
    for (const next of edges.get(point) ?? []) if (!seen.has(next)) stack.push(next);
  }
  if (seen.size !== degree.size) return;
  const changed = [...degree].filter(([, delta]) => delta !== 0);
  if (changed.length === 0) {
    if (previous === undefined) return 'ambiguous';
    if (degree.has(previous)) return { start: previous, end: previous };
    return;
  }
  const start = changed.find(([, n]) => n === 1);
  const end = changed.find(([, n]) => n === -1);
  if (changed.length === 2 && start && end) return { start: start[0], end: end[0] };
}

export function inspectWallet(account: Account | undefined, userId: string, currency: Currency, rows: Entry[]) {
  const actual = account?.[currency];
  const errors = new Map<string, string | undefined>();
  const reviews = new Map<string, string | undefined>();
  const flag = (kind: 'error' | 'review', reason: string, entry?: Entry) => {
    const list = kind === 'error' ? errors : reviews;
    if (!list.has(reason)) list.set(reason, entry ? String(entry._id) : undefined);
  };
  if (!account) flag('error', 'قيود مرتبطة بحساب غير موجود', rows[0]);
  else if (!valid(actual)) flag('error', 'رصيد الحساب سالب أو غير صالح');

  let previous: number | undefined;
  let opening: number | undefined;
  let expected: number | undefined;
  let net = 0n;
  let count = 0;
  let anchor: Entry | undefined;
  let last: Entry | undefined;
  let group: Entry[] = [];
  const finish = () => {
    if (!group.length) return;
    const ends = endpoints(group, previous);
    if (!ends || ends === 'ambiguous') {
      if (!ends) flag('error', 'تعذر وصل الأرصدة في قيود متزامنة', group[0]);
      else flag('review', 'تعذر تحديد ترتيب الأرصدة المتزامنة', group[0]);
      // Equal timestamps may hide the ordering, but cannot change the net movement.
      previous = undefined;
      if (expected !== undefined) {
        const sum = group.reduce((value, item) => value + BigInt(item.amount), BigInt(expected));
        expected = Number.isSafeInteger(Number(sum)) ? Number(sum) : undefined;
      }
    } else {
      if (previous !== undefined && previous !== ends.start) flag('error', 'انقطاع بين الرصيد الختامي والافتتاحي التالي', group[0]);
      if (expected === undefined) {
        opening = expected = ends.start;
        anchor = group.find(row => row.balanceBefore === ends.start);
        if (opening !== 0) flag('review', 'رصيد افتتاحي غير صفري يسبق الفترة الموثقة', anchor);
      }
      expected += ends.end - ends.start;
      if (!Number.isSafeInteger(expected)) {
        flag('error', 'إجمالي يتجاوز حدود الدقة', group[0]);
        expected = undefined;
      }
      previous = ends.end;
    }
    group = [];
  };

  for (const row of rows) {
    const unit = unitFor(row);
    if (unit && unit !== currency) continue;
    for (const issue of row.problems ?? []) flag('error', issue, row);
    if (row.status === 'pending' || row.status === 'failed') continue;
    if (group.length && group[0].createdAt.getTime() !== row.createdAt?.getTime?.()) finish();
    count++;
    last = row;
    const legacy = !row.currency && !row.operationId;
    const validAmount = Number.isSafeInteger(row.amount) && row.amount !== 0;
    const posted = row.status === 'completed' || row.status === 'refunded';
    if (unit && validAmount && posted) net += BigInt(row.amount);
    if (!unit || !validAmount || !['completed','refunded'].includes(row.status) ||
        !Number.isFinite(row.createdAt?.getTime?.()) || !valid(row.balanceBefore) || !valid(row.balanceAfter) ||
        row.balanceBefore + row.amount !== row.balanceAfter) {
      finish();
      if (!unit) flag(legacy ? 'review' : 'error', 'وحدة القيد غير محددة', row);
      if (!validAmount || !['completed','refunded'].includes(row.status)) flag('error', 'حالة أو قيمة غير صالحة', row);
      if (legacy && row.balanceBefore == null && row.balanceAfter == null) flag('review', 'قيود قديمة بلا أرصدة موثقة', row);
      else flag('error', 'قيد ناقص أو رصيده لا يساوي السابق مع الحركة', row);
      // Keep arithmetic independent of a corrupt closing balance. Do not
      // invent an opening balance if the history starts with legacy data.
      if (unit && validAmount && posted && Number.isFinite(row.createdAt?.getTime?.())) {
        if (expected === undefined && valid(row.balanceBefore)) {
          expected = opening = row.balanceBefore;
          anchor = row;
        }
        if (expected !== undefined) expected += row.amount;
        if (!Number.isSafeInteger(expected)) expected = undefined;
      } else {
        expected = undefined;
      }
      if (expected === undefined) {
        opening = undefined;
        anchor = undefined;
      }
      previous = undefined;
      continue;
    }
    if (!row.currency) flag('review', 'وحدة مستنتجة من نوع القيد', row);
    group.push(row);
  }
  finish();
  if (!count && actual === 0) expected = 0;
  if (expected !== undefined && expected < 0) flag('error', 'الرصيد المحسوب سالب', last);
  if (!count && valid(actual) && actual > 0) flag('review', 'رصيد دون حركات موثقة');
  if (valid(actual) && expected !== undefined && actual !== expected) flag('error', 'الرصيد الفعلي مختلف عن المحسوب', last);
  if (valid(actual) && previous !== undefined && actual !== previous) flag('error', 'الرصيد الفعلي مختلف عن آخر رصيد مسجل', last);
  const difference = valid(actual) && expected !== undefined ? BigInt(actual) - BigInt(expected) : null;
  const status = errors.size ? 'error' : reviews.size ? 'review' : 'matched';
  return {
    userId, username: account?.username, deleted: account?.isDeleted, currency, status, count,
    actual: valid(actual) ? actual : null, opening, expected, lastBalance: previous, net: net.toString(),
    difference: difference?.toString() ?? null, anchorId: anchor ? String(anchor._id) : undefined,
    lastId: last ? String(last._id) : undefined,
    findings: [...errors, ...reviews].map(([reason, id]) => ({ reason, id })),
  };
}
