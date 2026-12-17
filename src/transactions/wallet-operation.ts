import { Earning } from '../earnings/earnings.schema';
import { apply, Coins, Diamonds, funding, LotDebit, RefundReview, saveFunding, spendCoins, spendDiamonds } from '../earnings/funding';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ClientSession, Model, Types } from 'mongoose';
import { Transaction } from './schemas/transaction.schema';
import { AdminAdjustmentDto } from './dto/admin-wallet.dto';
import { User } from '../users/schemas/user.schema';
import { Level } from '../levels/schemas/level.schema';
import { Broadcast } from '../broadcasts/schemas/broadcast.schema';
import { BroadcastPkBattle } from '../broadcasts/schemas/pk-battle.schema';
import { VoiceRoom } from '../voice-rooms/schemas/voice-room.schema';
import { VoiceRoomPk } from '../voice-rooms/schemas/voice-room-pk.schema';

export class WalletOperation {
  readonly affected = new Set<string>();
  reversedGift?: Transaction;

  constructor(
    private readonly ledger: Model<Transaction>,
    private readonly session: ClientSession,
    private readonly audit: {
      adminId: string; requestId: string; operationId: string;
      operationFingerprint: string; description: string;
    },
  ) {}

  private async post(user: string, currency: string | undefined, amount: number, original?: Transaction, primary = true) {
    if (!Number.isSafeInteger(amount) || !amount || !['coins', 'diamonds', 'xp'].includes(currency ?? '')) {
      throw new BadRequestException('قيمة أو وحدة غير صالحة');
    }
    const field = currency as 'coins' | 'diamonds' | 'xp';
    const before = await this.ledger.db.model<User>(User.name).findOneAndUpdate({
      _id: user, isDeleted: { $ne: true },
      [field]: { $gte: Math.max(0, -amount), $lte: Number.MAX_SAFE_INTEGER - Math.max(0, amount) },
    }, { $inc: { [field]: amount } }, { session: this.session, returnDocument: 'before' }).select('+funding');
    if (!before && original?.type === 'gift_received') {
      throw new RefundReview(original.operationId!, user, 'Recipient balance unavailable');
    }
    if (!before) throw new ConflictException('الحساب غير متاح أو الرصيد غير كافٍ لإتمام العملية');
    const balanceBefore = before[field];
    const balanceAfter = balanceBefore + amount;
    if (!Number.isSafeInteger(balanceAfter)) throw new ConflictException('رصيد غير صالح');
    if (field === 'xp' && before.currentLevel > 1) {
      const level = await this.ledger.db.model<Level>(Level.name).findOne({ level: before.currentLevel }).session(this.session);
      if (!level || balanceAfter < level.minXP) throw new ConflictException('تتطلب العملية مراجعة مكافآت المستوى قبل الاسترداد');
    }

    let coinSources: Coins | undefined;
    let diamondSources: Diamonds | undefined;
    const lotDebits: LotDebit[] = [];
    if (field !== 'xp') {
      const db = this.ledger.db;
      const state = funding(before);
      if (field === 'coins') {
        if (original || amount > 0) {
          coinSources = original ? original.coinSources : { admin: amount };
          if (!coinSources) throw new ConflictException('Missing original coin sources');
          apply(state.coins, coinSources, Math.sign(amount));
        } else coinSources = spendCoins(state, -amount);
      } else if (original?.type === 'gift_received') {
        diamondSources = await this.reverseEarning(original, user);
        apply(state.diamonds, diamondSources, -1);
      } else if (original || amount > 0) {
        diamondSources = original ? original.diamondSources : { admin: amount };
        if (!diamondSources) throw new ConflictException('Missing original diamond sources');
        apply(state.diamonds, diamondSources, Math.sign(amount));
        for (const lot of original?.lotDebits ?? []) {
          const restored = await db.model<Earning>(Earning.name).updateOne({
            _id: lot.id, user, status: { $in: ['earned','pending','bonus'] },
          }, { $inc: { [lot.field]: lot.amount } }, { session: this.session });
          if (!restored.modifiedCount) throw new ConflictException('Gift lot needs review');
        }
      } else diamondSources = await spendDiamonds(db, this.session, user, state, -amount, lotDebits);
      await saveFunding(db, this.session, before, state, field === 'coins' ? amount : 0, field === 'diamonds' ? amount : 0);
    }

    const row = await new this.ledger({
      coinSources, diamondSources, lotDebits, earningId: original?.earningId,
      pkId: original?.pkId, pkBattleId: original?.pkBattleId,
      ...this.audit, _id: primary ? this.audit.operationId : new Types.ObjectId(),
      user, amount, currency, balanceBefore, balanceAfter, status: 'completed',
      type: original ? 'refund' : 'admin_adjustment', source: 'admin',
      reversalOf: original?._id.toString(), referenceId: original?.operationId,
    }).save({ session: this.session });
    this.affected.add(user);
    if (original) {
      const changed = await this.ledger.updateOne({ _id: original._id, status: 'completed', reversedBy: { $exists: false } },
        { $set: { status: 'refunded', reversedBy: String(row._id) } }, { session: this.session });
      if (changed.modifiedCount !== 1) throw new ConflictException('تم استرداد هذه العملية مسبقاً');
    }
    return row;
  }

  adjust(input: AdminAdjustmentDto) {
    if (!Types.ObjectId.isValid(input.user) || typeof input.user !== 'string' || !/^[a-f0-9]{24}$/i.test(input.user)) throw new BadRequestException('معرف الحساب غير صالح');
    if (!['coins', 'diamonds'].includes(input.currency)) throw new BadRequestException('وحدة غير صالحة');
    return this.post(input.user, input.currency, input.amount);
  }

  private async reverseEarning(received: Transaction, user: string): Promise<Diamonds> {
    const id = received.operationId!;
    const lot = await this.ledger.db.model<Earning>(Earning.name).findById(id).session(this.session);
    if (!lot || lot.user !== user || lot.eligible + lot.bonus !== received.amount ||
        lot.gross !== received.totalCoins || lot.commissionDiamonds !== received.commissionDiamonds ||
        !['pending','bonus','earned'].includes(lot.status) ||
        lot.remainingBonus !== lot.bonus || lot.remainingEligible !== lot.eligible) {
      throw new RefundReview(id, user, 'Gift requires review: ' + (lot?.status ?? 'legacy') + ' or funds already spent');
    }
    const parts = { giftBonus: lot.bonus, [lot.status === 'pending' ? 'pending' : 'earned']: lot.eligible };
    lot.status = 'refunded';
    lot.refundId = this.audit.operationId;
    lot.remainingBonus = lot.remainingEligible = 0;
    await lot.save({ session: this.session });
    return parts;
  }

  async refund(id: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid transaction ID');
    const original = await this.ledger.findById(id).session(this.session);
    if (!original) throw new NotFoundException('العملية غير موجودة');
    if (original.type === 'conversion') throw new ConflictException('لا يمكن استرداد طرف واحد من تحويل الألماس');
    if (original.status !== 'completed' || original.operationId !== id || original.reversedBy) {
      throw new ConflictException('العملية غير مؤهلة للاسترداد أو سبق استردادها');
    }
    if (original.type === 'admin_adjustment' && original.adminId && ['coins', 'diamonds'].includes(original.currency ?? '')) {
      return this.post(String(original.user), original.currency, -original.amount, original);
    }
    const { senderId, recipientId, totalCoins, source, referenceId } = original;
    this.reversedGift = original;
    if (original.type !== 'gift_sent' || !senderId || !recipientId || senderId === recipientId ||
        String(original.user) !== senderId || original.currency !== 'coins' || !totalCoins || totalCoins <= 0 ||
        original.amount !== -totalCoins || !original.diamondsGranted || original.diamondsGranted + (original.commissionDiamonds ?? 0) !== totalCoins ||
        !['voice', 'broadcast', 'dm'].includes(source ?? '') || (original.pkBattleId && (source !== 'broadcast' || !original.pkId))) {
      throw new ConflictException('لا يوجد سجل هدية مكتمل يسمح بالاسترداد');
    }
    const related = await this.ledger.find({ operationId: id, _id: { $ne: id } }).session(this.session);
    const received = related.find(t => t.type === 'gift_received' && String(t.user) === recipientId &&
      t.currency === 'diamonds' && t.amount === original.diamondsGranted && t.giftId === original.giftId &&
      t.referenceId === referenceId && t.senderId === senderId && t.pkId === original.pkId && t.pkBattleId === original.pkBattleId);
    const xp = related.filter(t => t.type === 'reward' && t.currency === 'xp');
    if (!received || related.length !== xp.length + 1 || xp.length !== (source === 'dm' ? 1 : 2) ||
        !xp.some(t => String(t.user) === senderId && t.amount === totalCoins && t.rewardKind === 'send_gift') ||
        (source !== 'dm' && !xp.some(t => String(t.user) === recipientId && t.amount === totalCoins * 3 && t.rewardKind === 'receive_gift'))) {
      throw new RefundReview(id, recipientId, 'قيود الهدية ناقصة أو مرتبطة بمكافآت مستوى تحتاج إلى مراجعة');
    }
    const db = this.ledger.db;
    const session = this.session;
    await this.post(recipientId, received.currency, -received.amount, received, false);
    if (original.pkId) await this.reverseScore(original, totalCoins);
    if (source === 'voice' || source === 'broadcast') {
      const filter = { _id: referenceId, totalGiftsReceived: { $gte: totalCoins } };
      const change = { $inc: { totalGiftsReceived: -totalCoins } };
      const result = source === 'voice'
        ? await db.model<VoiceRoom>(VoiceRoom.name).updateOne(filter, change, { session })
        : await db.model<Broadcast>(Broadcast.name).updateOne(filter, change, { session });
      if (!result.modifiedCount) throw new ConflictException('تعذر مطابقة إجمالي الهدايا');
    } else {
      const message = await db.model('DirectMessage').updateOne({
        _id: original.messageId, conversation: referenceId, sender: senderId, type: 'gift', requestId: original.requestId,
      }, { $set: { 'giftData.refunded': true } }, { session });
      if (!message.modifiedCount) throw new ConflictException('تعذر مطابقة رسالة الهدية');
    }
    for (const reward of xp) await this.post(String(reward.user), 'xp', -reward.amount, reward, false);
    return this.post(senderId, 'coins', totalCoins, original);
  }

  private async reverseScore(gift: Transaction, amount: number) {
    const db = this.ledger.db;
    const session = this.session;
    const unavailable = () => new ConflictException('لا يمكن تغيير مباراة منتهية أو غير متطابقة');
    if (gift.source === 'voice') {
      const battles = db.model<VoiceRoomPk>(VoiceRoomPk.name);
      const battle = await battles.findOne({ _id: gift.pkId, roomLocks: gift.referenceId, status: 'active',
        endsAt: { $gt: new Date() } }).session(session);
      if (!battle) throw unavailable();
      const side = String(battle.roomA) === gift.referenceId ? 'hostA' : 'hostB';
      if (String(battle[side]) !== gift.recipientId || battle.scores[side] < amount) throw unavailable();
      const contributions = db.model('VoiceRoomPkContribution');
      const match = { pk: battle._id, side, user: gift.senderId };
      const reduced = await contributions.updateOne({ ...match, coins: { $gte: amount } },
        { $inc: { coins: -amount } }, { session });
      if (!reduced.modifiedCount) throw unavailable();
      await contributions.deleteOne({ ...match, coins: 0 }, { session });
      await battles.updateOne({ _id: battle._id }, { $inc: { ['scores.' + side]: -amount } }, { session });
      return;
    }
    if (gift.source !== 'broadcast') throw unavailable();
    const broadcasts = db.model<Broadcast>(Broadcast.name);
    const [a, b, start] = gift.pkId!.split(':');
    if (!a || !b || !start || ![a, b].includes(gift.referenceId)) throw unavailable();
    const side = gift.referenceId === a ? 'hostA' : 'hostB';
    const battles = db.model<BroadcastPkBattle>(BroadcastPkBattle.name);
    const now = new Date();
    const battle = await battles.findOne({
      financialPkId: gift.pkId,
      status: 'active',
      settlementRequestedAt: null,
      endsAt: { $gt: now },
    }).select('+financialPkId').session(session);
    if (gift.pkBattleId && (!battle || String(battle._id) !== gift.pkBattleId)) throw unavailable();
    if (battle) {
      if (String(battle.broadcastA) !== a || String(battle.broadcastB) !== b ||
          battle.startedAt?.getTime() !== Number(start) ||
          String(side === 'hostA' ? battle.hostA : battle.hostB) !== gift.recipientId ||
          battle.scores[side] < amount) throw unavailable();
      const supporters = (battle.topGifters ?? []).map(gifter => ({
        userId: gifter.userId,
        username: gifter.username,
        displayName: gifter.displayName,
        avatarUrl: gifter.avatarUrl,
        totalCoins: gifter.totalCoins,
        side: gifter.side,
      }));
      const supporter = supporters.find(g => g.side === side && String(g.userId) === gift.senderId);
      if (!supporter || supporter.totalCoins < amount) throw unavailable();
      supporter.totalCoins -= amount;
      const nextScores = { hostA: battle.scores.hostA, hostB: battle.scores.hostB };
      nextScores[side] -= amount;
      const nextSupporters = supporters.filter(g => g.totalCoins > 0);
      const nextRevision = battle.revision + 1;
      const scoreChange = await battles.updateOne({
        _id: battle._id,
        status: 'active',
        settlementRequestedAt: null,
        revision: battle.revision,
        endsAt: { $gt: now },
        'scores.hostA': battle.scores.hostA,
        'scores.hostB': battle.scores.hostB,
      }, { $set: { scores: nextScores, topGifters: nextSupporters }, $inc: { revision: 1 } }, { session });
      if (scoreChange.modifiedCount !== 1) throw unavailable();
      const mirrorChange = await broadcasts.updateMany({
        _id: { $in: [a, b] },
        'pk.battleId': battle._id,
        'pk.status': 'active',
        'pk.revision': battle.revision,
        'pk.startedAt': battle.startedAt,
        'pk.endsAt': battle.endsAt,
        'pk.scores.hostA': battle.scores.hostA,
        'pk.scores.hostB': battle.scores.hostB,
      }, { $set: { 'pk.scores': nextScores, 'pk.topGifters': nextSupporters, 'pk.revision': nextRevision } }, { session });
      if (mirrorChange.matchedCount !== 2) throw unavailable();
      return;
    }

    // Preserve refunds for rounds that were active before independent round
    // records were introduced. New rounds must always have a matching record.
    for (const id of [a, b]) {
      const live = await broadcasts.findOne({ _id: id, 'pk.status': 'active', 'pk.startedAt': new Date(Number(start)),
        $or: [{ 'pk.battleId': null }, { 'pk.battleId': { $exists: false } }],
        'pk.opponentBroadcastId': id === a ? b : a, 'pk.endsAt': { $gt: now } }).session(session);
      if (!live || live.pk.scores[side] < amount) throw unavailable();
      const supporters = live.pk.topGifters ?? [];
      const supporter = supporters.find(g => g.side === side && String(g.userId) === gift.senderId);
      if (!supporter || supporter.totalCoins < amount) throw unavailable();
      supporter.totalCoins -= amount;
      await broadcasts.updateOne({ _id: id }, { $inc: { ['pk.scores.' + side]: -amount, 'pk.revision': 1 },
        $set: { 'pk.topGifters': supporters.filter(g => g.totalCoins > 0) } }, { session });
    }
  }
}
