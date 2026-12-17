import { ConflictException } from '@nestjs/common';
import { ClientSession, Connection, Types } from 'mongoose';
import { User } from '../users/schemas/user.schema';
import { Earning, EarningsReview } from './earnings.schema';

const coinKeys = ['legacy','admin','reward','convertedBonus','convertedEarned','paid'] as const;
const diamondKeys = ['level','pk','daily','admin','giftBonus','earned','pending','frozen','legacy'] as const;
export type Coins = Partial<Record<typeof coinKeys[number], number>>;
export type Diamonds = Partial<Record<typeof diamondKeys[number], number>>;
export type Funding = { coins: Coins; diamonds: Diamonds; totalWithdrawn: number };
type Owner = Pick<User, 'coins' | 'diamonds' | 'funding' | '_id'>;

export function check(parts: Coins | Diamonds, total: number, keys: readonly string[]) {
  let sum = 0;
  for (const [key, value] of Object.entries(parts)) {
    if (!keys.includes(key) || !Number.isSafeInteger(value) || value < 0) throw new ConflictException('Invalid funding source');
    sum += value;
  }
  if (sum !== total || !Number.isSafeInteger(sum)) throw new ConflictException('Wallet needs review');
}

export function funding(owner: Owner): Funding {
  const state = owner.funding ?? {
    coins: { legacy: owner.coins }, diamonds: { legacy: owner.diamonds }, totalWithdrawn: 0,
  };
  check(state.coins, owner.coins, coinKeys);
  check(state.diamonds, owner.diamonds, diamondKeys);
  return state;
}

export const spendable = ['level','pk','daily','admin','giftBonus','earned'] as const;
export function convertible(d: Diamonds) {
  return spendable.reduce((sum,key) => sum + (d[key] ?? 0), 0);
}

export function apply<K extends string>(balance: Partial<Record<K,number>>, parts: Partial<Record<K,number>>, sign = 1) {
  for (const key of Object.keys(parts) as K[]) {
    const next = (balance[key] ?? 0) + sign * parts[key]!;
    if (!Number.isSafeInteger(next) || next < 0) throw new ConflictException('Insufficient funds from original source');
    balance[key] = next;
  }
}

function take<K extends string>(balance: Partial<Record<K,number>>, amount: number, keys: readonly K[]) {
  const parts: Partial<Record<K,number>> = {};
  for (const key of keys) {
    const used = Math.min(balance[key] ?? 0, amount);
    if (used) parts[key] = used;
    amount -= used;
    if (!amount) break;
  }
  if (amount) throw new ConflictException('Insufficient spendable balance');
  apply(balance, parts, -1);
  return parts;
}

export function spendCoins(state: Funding, amount: number) {
  return take(state.coins, amount, coinKeys);
}

export type HeldLot = { earningId: string; amount: number };

export async function reserveEarnedDiamonds(db: Connection, session: ClientSession, user: string,
  state: Funding, amount: number): Promise<HeldLot[]> {
  if (!Number.isSafeInteger(amount) || amount <= 0 || (state.diamonds.earned ?? 0) < amount) {
    throw new ConflictException('Insufficient settled eligible diamonds');
  }
  const earnings = db.model<Earning>(Earning.name);
  const held: HeldLot[] = [];
  let remaining = amount;
  while (remaining > 0) {
    const lot = await earnings.findOne({ user, status: 'earned', remainingEligible: { $gt: 0 } })
      .sort({ settledAt: 1, createdAt: 1, _id: 1 }).session(session);
    if (!lot) throw new ConflictException('Settled earnings need review before withdrawal');
    const used = Math.min(remaining, lot.remainingEligible);
    const changed = await earnings.updateOne({ _id: lot._id, user, status: 'earned', remainingEligible: lot.remainingEligible },
      { $inc: { remainingEligible: -used } }, { session });
    if (changed.modifiedCount !== 1) throw new ConflictException('Earnings changed. Refresh your balance and retry.');
    held.push({ earningId: String(lot._id), amount: used });
    remaining -= used;
  }
  apply(state.diamonds, { earned: amount }, -1);
  apply(state.diamonds, { frozen: amount });
  return held;
}

export async function releaseEarnedDiamonds(db: Connection, session: ClientSession, user: string,
  state: Funding, held: HeldLot[]) {
  let total = 0;
  const earnings = db.model<Earning>(Earning.name);
  for (const row of held) {
    if (!Types.ObjectId.isValid(row.earningId) || !Number.isSafeInteger(row.amount) || row.amount <= 0) {
      throw new ConflictException('Withdrawal hold needs review');
    }
    const changed = await earnings.updateOne({ _id: row.earningId, user, status: 'earned' },
      { $inc: { remainingEligible: row.amount } }, { session });
    if (changed.modifiedCount !== 1) throw new ConflictException('Withdrawal earning lot needs review');
    total += row.amount;
  }
  if (!Number.isSafeInteger(total) || total <= 0) throw new ConflictException('Withdrawal hold needs review');
  apply(state.diamonds, { frozen: total }, -1);
  apply(state.diamonds, { earned: total });
  return total;
}

// Consume gift lots in order so a later refund cannot silently debit unrelated earnings.
export type LotDebit = { id: string; field: 'remainingBonus' | 'remainingEligible'; amount: number };
export async function spendDiamonds(db: Connection, session: ClientSession, user: string, state: Funding, amount: number, lots: LotDebit[] = []) {
  const parts = take(state.diamonds, amount, spendable);
  const ledger = db.model<Earning>(Earning.name);
  for (const key of ['giftBonus','earned'] as const) {
    let left = parts[key] ?? 0;
    const field = key === 'earned' ? 'remainingEligible' : 'remainingBonus';
    while (left > 0) {
      const lot = await ledger.findOne({ user, [field]: { $gt: 0 },
        status: key === 'earned' ? 'earned' : { $in: ['bonus','pending','earned'] },
      }).sort({ createdAt: 1, _id: 1 }).session(session);
      if (!lot) throw new ConflictException('Gift balance needs review');
      const used = Math.min(left, lot[field]);
      lots.push({ id: lot._id, field, amount: used });
      lot[field] -= used;
      await lot.save({ session });
      left -= used;
    }
  }
  return parts;
}

// Called in the same Mongo transaction as the corresponding aggregate balance update.
export async function saveFunding(db: Connection, session: ClientSession, owner: Owner, state: Funding,
  coinsDelta = 0, diamondsDelta = 0) {
  check(state.coins, owner.coins + coinsDelta, coinKeys);
  check(state.diamonds, owner.diamonds + diamondsDelta, diamondKeys);
  if (!owner.funding && (owner.coins || owner.diamonds)) {
    await db.model<EarningsReview>(EarningsReview.name).updateOne({ _id: 'legacy:' + owner._id },
      { $setOnInsert: { user: String(owner._id), reason: 'legacy', details: { coins: owner.coins, diamonds: owner.diamonds } } },
      { upsert: true, session });
  }
  const result = await db.model<User>(User.name).updateOne({
    _id: owner._id, coins: owner.coins + coinsDelta, diamonds: owner.diamonds + diamondsDelta,
  }, { $set: { funding: state } }, { session });
  if (!result.matchedCount) throw new ConflictException('Balance changed');
}

export function fraction(amount: number, numerator: number, denominator: number) {
  return Number(BigInt(amount) * BigInt(numerator) / BigInt(denominator));
}

export class RefundReview extends ConflictException {
  constructor(readonly giftId: string, readonly recipient: string, reason: string) {
    super(reason);
  }
}
