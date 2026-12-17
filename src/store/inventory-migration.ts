import { ClientSession, Model, Types } from 'mongoose';
import { createHash } from 'crypto';
import { InventoryItem } from './schemas/inventory-item.schema';
import { StoreItem } from './schemas/store-item.schema';
import { User } from '../users/schemas/user.schema';

const STORE_TYPES = ['frame', 'entry_effect', 'chat_bubble'];
const day = 86400000;
const validDays = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0 && Number(n) <= 3650;

export function legacyInventoryFingerprint(row: any) {
  const dateValue = (value: unknown) => {
    if (value == null || value === '') return '';
    const date = new Date(value as any);
    return Number.isFinite(date.getTime()) ? date.toISOString() : String(value);
  };
  const canonical = {
    itemId: String(row.itemId ?? ''), name: String(row.name ?? ''), type: String(row.type ?? ''),
    imageUrl: String(row.imageUrl ?? ''), animationUrl: String(row.animationUrl ?? ''),
    unlockedAt: dateValue(row.unlockedAt), expiresAt: dateValue(row.expiresAt),
    durationDays: row.durationDays ?? null, isPermanent: row.isPermanent ?? null,
    source: String(row.source ?? ''), transactionId: String(row.transactionId ?? ''),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function needsMigration(user: { inventoryVersion?: number; inventoryRetryAt?: Date }) {
  return user.inventoryVersion !== 2 || (!!user.inventoryRetryAt && user.inventoryRetryAt.getTime() <= Date.now());
}

// Keep the original grants for receipts. Overlapping records already include
// earlier paid time, so never add their remaining durations together.
export async function reconcileOwnership(model: Model<InventoryItem>, user: string, session: ClientSession,
  itemId?: string, restore = false) {
  const now = new Date();
  const rows = await model.find({ user, ...(itemId ? { itemId } : {}),
    status: restore ? { $in: ['active', 'superseded'] } : 'active',
  }).sort({ isPermanent: -1, expiresAt: -1, unlockedAt: -1, _id: -1 }).session(session);
  const seen = new Set<string>();
  for (const row of rows) {
    const expired = !row.isPermanent && (!row.expiresAt || row.expiresAt <= now);
    const status = expired ? 'expired' : seen.has(row.itemId) ? 'superseded' : 'active';
    if (status === 'active') seen.add(row.itemId);
    if (status !== row.status) await model.updateOne({ _id: row._id }, { $set: { status } }, { session });
  }
  return seen;
}

export function currentInventory(model: Model<InventoryItem>, userId: string) {
  return model.aggregate<InventoryItem>([
      { $match: { user: new Types.ObjectId(userId), status: { $in: ['active', 'expired'] } } },
      { $sort: { status: 1, isPermanent: -1, expiresAt: -1, unlockedAt: -1, _id: -1 } },
      { $group: { _id: '$itemId', row: { $first: '$$ROOT' } } },
      { $replaceRoot: { newRoot: '$row' } },
      { $sort: { unlockedAt: -1, _id: -1 } },
    ]);
}

// Do not sell a second copy while the original entitlement is under review.
export async function hasPendingOwnership(model: Model<InventoryItem>, user: string, itemId: string, session: ClientSession) {
  const account = await model.db.model<User>(User.name).findOne({ _id: user, inventoryRetryAt: { $ne: null } })
    .select('inventory').session(session).lean();
  return account?.inventory?.some(row => row && STORE_TYPES.includes(row.type) &&
    String(row.itemId ?? '').trim().toLowerCase() === itemId.toLowerCase()) ?? false;
}

// The caller writes the owner's account in the same transaction to serialize grants.
export async function grantTerm(model: Model<InventoryItem>, user: string, itemId: string,
  permanent: boolean, days: number, now: Date, session: ClientSession) {
  await model.updateMany({ user, itemId, status: 'active', isPermanent: { $ne: true }, expiresAt: { $lte: now } },
    { $set: { status: 'expired' } }, { session });
  const active = await model.find({ user, itemId, status: 'active',
    $or: [{ isPermanent: true }, { expiresAt: { $gt: now } }],
  }).select('isPermanent expiresAt').session(session);
  if (active.some(row => row.isPermanent)) return null;
  const start = active.reduce((value, row) => Math.max(value, row.expiresAt?.getTime() ?? 0), now.getTime());
  if (active.length) await model.updateMany({ _id: { $in: active.map(row => row._id) } },
    { $set: { status: 'superseded' } }, { session });
  return { expiresAt: permanent ? null : new Date(start + days * day) };
}

export async function migrateLegacyStoreInventory(
  userId: string, userModel: Model<User>, storeItemModel: Model<StoreItem>,
  inventoryModel: Model<InventoryItem>, session: ClientSession,
) {
  const user = await userModel.findById(userId).select('inventory activeFrame activeEntryEffect activeChatBubble +inventoryVersion +inventoryRetryAt').session(session);
  if (!user || !needsMigration(user)) return;
  const remaining: User['inventory'] = [];
  const issues: string[] = [];
  const now = new Date();
  for (const [index, old] of (user.inventory ?? []).entries()) {
    if (!old) continue;
    if (!STORE_TYPES.includes(old.type)) { remaining.push(old); continue; }
    const defer = (reason: string) => {
      remaining.push(old);
      issues.push('#' + (index + 1) + ' ' + (old.itemId || old.name || old.type) + ' — ' + reason);
    };
    const rawId = String(old.itemId ?? '').trim();
    if (!rawId) { defer('معرّف العنصر مفقود'); continue; }
    const itemId = Types.ObjectId.isValid(rawId) ? rawId.toLowerCase() : rawId;
    const unlockedAt = new Date(old.unlockedAt);
    if (old.unlockedAt == null || !Number.isFinite(unlockedAt.getTime())) { defer('تاريخ الاقتناء غير صالح'); continue; }
    const product = Types.ObjectId.isValid(itemId) ? await storeItemModel.findById(itemId).session(session) : null;
    const name = old.name || product?.name;
    if (!name || typeof name !== 'string' || name.length > 100) { defer('اسم العنصر غير صالح'); continue; }
    const stored = old.expiresAt == null ? null : new Date(old.expiresAt);
    if (stored && (!Number.isFinite(stored.getTime()) || stored <= unlockedAt)) {
      defer('تاريخ الانتهاء غير صالح'); continue;
    }
    const days = old.durationDays ?? product?.durationDays;
    const permanent = !stored && (old.isPermanent === true ||
      (old.isPermanent == null && days === 0));
    if (!stored && !permanent && (!validDays(days) || days === 0)) {
      defer('مدة الملكية غير معروفة'); continue;
    }
    const durationDays = permanent ? 0 : stored && (!validDays(old.durationDays) || !old.durationDays)
      ? Math.ceil((stored.getTime() - unlockedAt.getTime()) / day) : Number(days);
    const expiresAt = permanent ? null : stored ?? new Date(unlockedAt.getTime() + durationDays * day);
    const grantId = 'legacy2:' + itemId + ':' + unlockedAt.getTime() + ':' + (old.transactionId ? 'tx:' + old.transactionId : 'until:' + (expiresAt?.getTime() ?? 'permanent'));
    const exists = await inventoryModel.exists({ user: userId, itemId,
      ...(old.transactionId ? { transactionId: old.transactionId } : { unlockedAt, expiresAt, isPermanent: permanent }),
    }).session(session);
    if (!exists) {
      await new inventoryModel({
        user: userId, storeItem: product?._id ?? null, itemId, name, type: old.type,
        imageUrl: old.imageUrl ?? product?.imageUrl, animationUrl: old.animationUrl ?? product?.animationUrl,
        durationDays, isPermanent: permanent, unlockedAt, expiresAt, grantId,
        source: ['purchase','gift','level_reward','pk_reward','admin_grant'].includes(old.source) ? old.source : 'legacy',
        transactionId: old.transactionId ?? null, status: expiresAt && expiresAt <= now ? 'expired' : 'active',
      }).save({ session });
    }
  }
  // Repair only old migrations with positive duration and a missing product.
  const suspect = await inventoryModel.find({ user: userId, grantId: /^legacy:/, storeItem: null,
    status: 'active', isPermanent: true, expiresAt: null }).session(session);
  for (const row of suspect) {
    if (!validDays(row.durationDays) || !row.durationDays) {
      issues.push(row.itemId + ' — تعذر إثبات المدة من السجل المرحّل سابقًا');
      continue;
    }
    const expiresAt = new Date(row.unlockedAt.getTime() + row.durationDays * day);
    await inventoryModel.updateOne({ _id: row._id }, { $set: { isPermanent: false, expiresAt,
      status: expiresAt <= now ? 'expired' : 'active' } }, { session });
  }
  const active = await reconcileOwnership(inventoryModel, userId, session);
  const clear: Record<string, null> = {};
  for (const field of ['activeFrame', 'activeEntryEffect', 'activeChatBubble'] as const) {
    const id = user[field];
    if (id && !active.has(id) && !remaining.some(row => row?.itemId === id)) clear[field] = null;
  }
  await userModel.updateOne({ _id: user._id }, {
    $set: { ...clear, inventory: remaining, inventoryVersion: 2, inventoryIssues: issues,
      storeInventoryMigratedAt: issues.length ? null : now,
      ...(issues.length ? { inventoryRetryAt: new Date(now.getTime() + day) } : {}) },
    ...(!issues.length ? { $unset: { inventoryRetryAt: 1 } } : {}),
  }, { session, timestamps: false });
}
