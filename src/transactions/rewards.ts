import { apply, Coins, Diamonds, funding, saveFunding } from '../earnings/funding';
import { BadRequestException } from '@nestjs/common';
import { ClientSession, Connection } from 'mongoose';
import { User } from '../users/schemas/user.schema';
import { Level } from '../levels/schemas/level.schema';
import { StoreItem } from '../store/schemas/store-item.schema';
import { grantTerm, hasPendingOwnership, migrateLegacyStoreInventory } from '../store/inventory-migration';
import { InventoryItem } from '../store/schemas/inventory-item.schema';
import { Transaction } from './schemas/transaction.schema';

export class Rewards {
  readonly creditedUsers = new Set<string>();

  constructor(
    private readonly db: Connection,
    private readonly session: ClientSession,
    private readonly operationId: string,
    private readonly pkId?: string,
  ) {}

  async credit(user: string, currency: 'coins' | 'diamonds' | 'xp', amount: number, rewardKind: string) {
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new BadRequestException('Invalid reward');
    const before = await this.db.model<User>(User.name).findOneAndUpdate(
      { _id: user, isDeleted: { $ne: true } },
      { $inc: { [currency]: amount } }, { session: this.session, returnDocument: 'before' },
    ).select('+funding');
    if (!before) throw new BadRequestException('Reward account unavailable');
    const balanceBefore = before[currency] ?? 0;
    const balanceAfter = balanceBefore + amount;
    if (!Number.isSafeInteger(balanceAfter)) throw new BadRequestException('Invalid reward balance');
    let coinSources: Coins | undefined;
    let diamondSources: Diamonds | undefined;
    if (currency !== 'xp') {
      const state = funding(before);
      if (currency === 'coins') {
        coinSources = { reward: amount };
        apply(state.coins, coinSources);
      } else {
        const key = rewardKind.startsWith('pk_') ? 'pk' : rewardKind === 'level_reward' ? 'level' : 'daily';
        diamondSources = { [key]: amount };
        apply(state.diamonds, diamondSources);
      }
      await saveFunding(this.db, this.session, before, state, currency === 'coins' ? amount : 0,
        currency === 'diamonds' ? amount : 0);
    }
    const Ledger = this.db.model<Transaction>(Transaction.name);
    await new Ledger({
      user, amount, currency, coinSources, diamondSources, balanceBefore, balanceAfter, type: 'reward', rewardKind,
      description: rewardKind, status: 'completed', operationId: this.operationId, pkId: this.pkId,
      referenceId: this.pkId ?? this.operationId,
    }).save({ session: this.session });
    this.creditedUsers.add(user);
    return { before, balanceAfter };
  }

  async xp(user: string, amount: number, source: string) {
    const { before, balanceAfter: xp } = await this.credit(user, 'xp', amount, source);
    const oldLevel = before.currentLevel || 1;
    const levels = await this.db.model<Level>(Level.name)
      .find({ level: { $gt: oldLevel }, minXP: { $lte: xp } }).sort({ level: 1 }).session(this.session);
    const newLevel = levels[levels.length - 1];
    const info = { oldLevel, xp, gainedXP: amount, source };
    if (!newLevel) return { ...info, leveledUp: false, currentLevel: oldLevel, newLevel: undefined, rewards: undefined };

    const rewards = { coins: 0, diamonds: 0, storeItems: [] as User['inventory'] };
    const inventoryRecords = this.db.model<InventoryItem>(InventoryItem.name);
    if (levels.some(level => level.rewardStoreItem)) {
      await migrateLegacyStoreInventory(user, this.db.model<User>(User.name), this.db.model<StoreItem>(StoreItem.name),
        inventoryRecords, this.session);
    }
    for (const level of levels) {
      rewards.coins += level.rewardCoins || 0;
      rewards.diamonds += level.rewardDiamonds || 0;
      if (!level.rewardStoreItem) continue;
      const item = await this.db.model<StoreItem>(StoreItem.name)
        .findOne({ name: level.rewardStoreItem, isArchived: { $ne: true } }).session(this.session);
      if (!item) continue;
      const durationDays = item.durationDays;
      const isPermanent = item.isPermanent === true || durationDays === 0;
      if (!isPermanent && (!Number.isSafeInteger(durationDays) || durationDays < 1 || durationDays > 3650)) {
        throw new BadRequestException('Configured level reward has an invalid duration');
      }
      const unlockedAt = new Date();
      const itemId = item._id.toString();
      if (await hasPendingOwnership(inventoryRecords, user, itemId, this.session)) {
        // Keep the XP and currency reward transaction valid. Only omit the
        // ambiguous catalog item until its legacy ownership is reviewed.
        continue;
      }
      const term = await grantTerm(inventoryRecords, user, itemId, isPermanent, durationDays, unlockedAt, this.session);
      if (!term) continue;
      const { expiresAt } = term;
      const grantId = 'level:' + this.operationId + ':' + level._id.toString();
      const profileItem = {
        itemId, name: item.name, type: item.type, imageUrl: item.imageUrl, animationUrl: item.animationUrl,
        source: 'level_reward', unlockedAt, durationDays, isPermanent, expiresAt, transactionId: this.operationId,
      };
      await new inventoryRecords({
        user, storeItem: item._id, ...profileItem, grantId, status: 'active',
      }).save({ session: this.session });
      rewards.storeItems.push(profileItem);
    }
    for (const currency of ['coins', 'diamonds'] as const) {
      if (rewards[currency]) await this.credit(user, currency, rewards[currency], 'level_reward');
    }
    await this.db.model<User>(User.name).updateOne({ _id: user }, {
      $set: { currentLevel: newLevel.level, levelBadgeUrl: newLevel.badgeUrl ?? null },
    }, { session: this.session });
    return { ...info, leveledUp: true, newLevel, rewards };
  }
}
