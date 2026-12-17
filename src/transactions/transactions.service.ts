import { EarningsService } from '../earnings/earnings.service';
import { apply, funding, RefundReview, saveFunding, spendCoins } from '../earnings/funding';
import { BadRequestException, ForbiddenException, Injectable, ConflictException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Conversation } from '../chat/schemas/conversation.schema';
import { DirectMessage } from '../chat/schemas/direct-message.schema';
import { VoiceRoomPk } from '../voice-rooms/schemas/voice-room-pk.schema';
import { Rewards } from './rewards';
import { Broadcast } from '../broadcasts/schemas/broadcast.schema';
import { BroadcastPkBattle } from '../broadcasts/schemas/pk-battle.schema';
import { Gift } from '../gifts/schemas/gift.schema';
import { ClientSession, Model, Types } from 'mongoose';
import { createHash } from 'crypto';
import { User } from '../users/schemas/user.schema';
import { VoiceRoom } from '../voice-rooms/schemas/voice-room.schema';
import { Transaction } from './schemas/transaction.schema';
import { AdminAdjustmentDto, RefundDto } from './dto/admin-wallet.dto';
import { WalletOperation } from './wallet-operation';

export const comparePkContributions = (
  a: { totalCoins: number; userId: unknown }, b: { totalCoins: number; userId: unknown },
) => b.totalCoins - a.totalCoins || (String(a.userId) < String(b.userId) ? -1 : String(a.userId) > String(b.userId) ? 1 : 0);

@Injectable()
export class TransactionsService {
  constructor(
    private readonly earnings: EarningsService,
    @InjectModel(Transaction.name) private transactionModel: Model<Transaction>,
  ) {}

  onWalletChange?: (ids: string[], gift?: Transaction) => void;

  async adminOperation(adminId: string, input: RefundDto | AdminAdjustmentDto, originalId?: string) {
    if (originalId !== undefined && !/^[a-f0-9]{24}$/.test(originalId)) throw new BadRequestException('رقم العملية غير صالح');
    if (!Types.ObjectId.isValid(adminId) || typeof input?.requestId !== 'string' ||
        !/^[A-Za-z0-9_-]{12,128}$/.test(input.requestId) ||
        typeof input.description !== 'string' || !input.description.trim() || input.description.length > 255) {
      throw new BadRequestException('رقم الطلب وسبب العملية مطلوبان');
    }
    const { requestId } = input;
    const description = input.description.trim();
    const adjustment = input as AdminAdjustmentDto;
    const operationId = createHash('sha256').update('admin:' + adminId + ':' + requestId).digest('hex').slice(0, 24);
    const operationFingerprint = JSON.stringify(originalId ? ['refund', originalId, description] :
      ['adjust', adjustment.user, adjustment.currency, adjustment.amount, description]);
    const audit = { adminId, operationId, requestId, operationFingerprint, description };
    const lookup = async (session: ClientSession | null) => {
      const existing = await this.transactionModel.findById(operationId).session(session);
      if (existing && (existing.adminId !== adminId || existing.operationFingerprint !== operationFingerprint)) {
        throw new ConflictException('رقم الطلب مستخدم لعملية مختلفة');
      }
      return existing;
    };
    try {
      const result = await this.transactionModel.db.transaction(async session => {
        const existing = await lookup(session);
        if (existing) return { receipt: existing, affected: [] as string[], gift: undefined };
        const operation = new WalletOperation(this.transactionModel, session, audit);
        const receipt = originalId ? await operation.refund(originalId) : await operation.adjust(adjustment);
        return { receipt, affected: [...operation.affected], gift: operation.reversedGift };
      });
      if (result.affected.length) this.onWalletChange?.(result.affected, result.gift);
      return { receipt: result.receipt, replayed: !result.affected.length };
    } catch (error) {
      const existing = await lookup(null);
      if (existing) return { receipt: existing, replayed: true };
      if (error instanceof RefundReview) await this.earnings.flagRefund(error, adminId, requestId);
      else if (originalId && error instanceof ConflictException) {
        const gift = await this.transactionModel.findOne({ _id: originalId, type: 'gift_sent', status: 'completed' });
        if (gift?.recipientId) {
          await this.earnings.flagRefund(new RefundReview(originalId, gift.recipientId, error.message), adminId, requestId);
        }
      }
      throw error;
    }
  }

  private operationId(senderId: string, requestId: string) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) {
      throw new BadRequestException('A valid gift request ID is required');
    }
    return createHash('sha256').update(senderId + ':' + requestId).digest('hex').slice(0, 24);
  }

  async giftReceipt(senderId: string, requestId: string) {
    return this.transactionModel.findOne({
      _id: this.operationId(senderId, requestId), user: senderId, type: 'gift_sent',
    }).select('-operationFingerprint -adminId').lean();
  }

  async giftMessage(sender: string, id: string) {
    return this.transactionModel.db.model<DirectMessage>(DirectMessage.name).findOne({ _id: id, sender, type: 'gift' })
      .populate('sender', 'username displayName avatarUrl');
  }

  async transferGift(input: {
    source: 'voice' | 'broadcast' | 'dm'; sourceId: string; senderId: string;
    giftId: string; quantity?: number; requestId?: string; expectedPrice?: number;
    recipientId?: string; seatIndex?: number; joined?: boolean; joinedVoiceId?: string;
    expectedRecipientId?: string; expectedBattleId?: string | null; expectedLegacyPkStartedAt?: string | null;
    saveMessage?: (gift: Record<string, unknown>, session: ClientSession) => Promise<any>;
  }) {
    const { senderId, source, sourceId, giftId, quantity = 1, requestId = '', seatIndex } = input;
    const operationId = this.operationId(senderId, requestId);
    if (input.expectedPrice !== undefined && (!Number.isSafeInteger(input.expectedPrice) || input.expectedPrice <= 0)) {
      throw new BadRequestException('Invalid gift price');
    }
    for (const id of [senderId, sourceId, giftId, ...(source === 'voice' ? [input.recipientId] : [])]) {
      if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) throw new BadRequestException('Invalid gift identifier');
    }
    if (source === 'broadcast' && (
      (input.expectedRecipientId !== undefined && (typeof input.expectedRecipientId !== 'string' ||
        !/^[a-f0-9]{24}$/.test(input.expectedRecipientId))) ||
      (input.expectedBattleId != null && (typeof input.expectedBattleId !== 'string' || !/^[a-f0-9]{24}$/.test(input.expectedBattleId))) ||
      (input.expectedBattleId !== undefined && !input.expectedRecipientId) ||
      (input.expectedBattleId === undefined && (input.expectedRecipientId !== undefined || input.expectedLegacyPkStartedAt !== undefined)) ||
      (input.expectedLegacyPkStartedAt != null && (typeof input.expectedLegacyPkStartedAt !== 'string' ||
        !Number.isFinite(Date.parse(input.expectedLegacyPkStartedAt))))
    )) throw new BadRequestException('Invalid gift context');
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 188 ||
        (source === 'voice' && (!Number.isInteger(seatIndex) || seatIndex! < 0))) {
      throw new BadRequestException('Invalid quantity or seat');
    }
    const fingerprint: string = JSON.stringify([
      source, sourceId, giftId, quantity, input.recipientId, seatIndex,
      ...(source === 'broadcast' && input.expectedBattleId !== undefined
        ? [input.expectedRecipientId, input.expectedBattleId, input.expectedLegacyPkStartedAt ?? null, input.expectedPrice]
        : []),
    ]);
    const db = this.transactionModel.db;
    const replay = async (session: ClientSession | null) => {
      const row = await this.transactionModel.findById(operationId).session(session);
      if (!row) return null;
      const legacy = source === 'voice' && !row.operationId && quantity === 1 &&
        row.operationFingerprint === [sourceId, giftId, input.recipientId, -row.amount].join(':');
      if (row.type !== 'gift_sent' || String(row.user) !== senderId ||
          (!legacy && row.operationFingerprint !== fingerprint)) {
        throw new BadRequestException('Gift request ID already in use');
      }
      const message = row.messageId ? await db.model<DirectMessage>(DirectMessage.name).findById(row.messageId)
        .session(session).populate('sender', 'username displayName avatarUrl') : undefined;
      return { replayed: true as const, receipt: row, message };
    };

    try {
      return await db.transaction(async session => {
        const previous = await replay(session);
        if (previous) return previous;
        let recipientId: string;
        let voiceHost: string | undefined;
        let broadcast: Broadcast | null = null;
        const rooms = db.model<VoiceRoom>(VoiceRoom.name);
        if (source === 'broadcast' && !input.joined) throw new ForbiddenException('Join the room before sending gifts');
        if (source === 'dm') {
          const chat = await db.model<Conversation>(Conversation.name).findOne({ _id: sourceId, participants: senderId }).session(session);
          if (!chat || chat.participants.length !== 2) throw new ForbiddenException('Invalid conversation');
          recipientId = chat.participants.map(String).find(id => id !== senderId) ?? '';
          const prior = await db.model<DirectMessage>(DirectMessage.name).findOne({ conversation: sourceId, sender: senderId, requestId })
            .session(session).populate('sender', 'username displayName avatarUrl');
          if (prior) {
            if (prior.type !== 'gift' || prior.giftData?.id !== giftId || (prior.giftData.count ?? 1) !== quantity) {
              throw new BadRequestException('Message request ID already in use');
            }
            return { replayed: true as const, receipt: null, message: prior };
          }
        } else if (source === 'voice') {
          const room = await rooms.findOne({ _id: sourceId, isLive: true, status: 'live', bannedUsers: { $ne: senderId } }).session(session);
          if (!room) throw new ForbiddenException('Room unavailable');
          voiceHost = String(room.host);
          if (!input.joined) {
            // A viewer of the other PK team can only support this room's host.
            const origin = input.joinedVoiceId;
            if (!origin || origin === sourceId || input.recipientId !== voiceHost ||
                !await rooms.exists({ _id: origin, isLive: true, bannedUsers: { $ne: senderId } }).session(session) ||
                !await db.model<VoiceRoomPk>(VoiceRoomPk.name).exists({ roomLocks: { $all: [sourceId, origin] },
                  status: 'active', endsAt: { $gt: new Date() } }).session(session)) {
              throw new ForbiddenException('Join the room before sending gifts');
            }
          }
          if (room.privacy === 'private' && voiceHost !== senderId && !room.moderators.map(String).includes(senderId)
              && !room.seats.some(s => String(s.userId) === senderId)
              && !await db.model('RoomInvitation').exists({ roomId: sourceId, recipient: senderId, status: 'accepted' }).session(session)) {
            throw new ForbiddenException('Private room');
          }
          const seat = room.seats.find(s => s.index === seatIndex);
          recipientId = seat?.userId?.toString() || (seatIndex === 0 ? voiceHost : '');
          if (recipientId !== input.recipientId) throw new BadRequestException('Recipient changed. Refresh the gift tray.');
        } else {
          broadcast = await db.model<Broadcast>(Broadcast.name).findOne({ _id: sourceId, isLive: true, status: 'live' }).session(session);
          if (!broadcast) throw new BadRequestException('Broadcast unavailable');
          recipientId = String(broadcast.broadcaster);
          if (input.expectedRecipientId !== undefined && input.expectedRecipientId !== recipientId) {
            throw new BadRequestException('Recipient changed. Refresh the gift tray.');
          }
          this.assertBroadcastGiftContext(broadcast, input.expectedBattleId, input.expectedLegacyPkStartedAt);
        }
        if (!recipientId || senderId === recipientId) throw new BadRequestException('Invalid recipient');
        const item = await db.model<Gift>(Gift.name).findOne({ _id: giftId, isActive: true }).session(session);
        if (!item || (input.expectedPrice !== undefined && input.expectedPrice !== item.price)) {
          throw new BadRequestException('Gift unavailable or price changed. Refresh the gift list.');
        }
        const totalCoins = item.price * quantity;
        if (!Number.isSafeInteger(item.price) || item.price <= 0 || !Number.isSafeInteger(totalCoins * 3)) {
          throw new BadRequestException('Invalid gift price');
        }
        const gift = { id: giftId, name: item.name, price: item.price, count: quantity, totalPrice: totalCoins,
          icon: 'gift', imageUrl: item.imageUrl, animationUrl: item.animationUrl };
        const users = db.model<User>(User.name);
        const available = { isDeleted: { $ne: true }, isBanned: { $ne: true } };
        const sender = await users.findOneAndUpdate({
          _id: senderId, ...available, coins: { $gte: totalCoins },
          ...(source === 'dm' && { blockedUserIds: { $ne: recipientId } }),
        }, { $inc: { coins: -totalCoins } }, { session, returnDocument: 'before' }).select('+funding');
        if (!sender || !Number.isSafeInteger(sender.coins)) throw new ForbiddenException('Insufficient coins or account unavailable');
        const senderState = funding(sender);
        const coinSources = spendCoins(senderState, totalCoins);
        await saveFunding(db, session, sender, senderState, -totalCoins);
        const message = source === 'dm' ? await input.saveMessage?.(gift, session) : undefined;
        if (source === 'dm' && !message) throw new BadRequestException('Gift message unavailable');
        const { net, commissionDiamonds, diamondSources } = await this.earnings.record(
          session, operationId, recipientId, source, item.price, totalCoins, coinSources);
        const recipient = await users.findOneAndUpdate({
          _id: recipientId, ...available, ...(source === 'dm' && { blockedUserIds: { $ne: senderId } }),
        }, { $inc: { diamonds: net } }, { session, returnDocument: 'before' }).select('+funding');
        if (!recipient || !Number.isSafeInteger(recipient.diamonds + net)) throw new ForbiddenException('Recipient unavailable');
        const recipientState = funding(recipient);
        apply(recipientState.diamonds, diamondSources);
        await saveFunding(db, session, recipient, recipientState, 0, net);
        let pkId: string | undefined;
        if (source === 'voice') {
          await rooms.updateOne({ _id: sourceId }, { $inc: { totalGiftsReceived: totalCoins } }, { session });
          if (recipientId === voiceHost) {
            const team = await db.model<VoiceRoomPk>(VoiceRoomPk.name).findOne({
              roomLocks: sourceId, status: 'active', endsAt: { $gt: new Date() },
            }).session(session);
            if (!input.joined && !team) throw new BadRequestException('PK ended');
            if (team) {
              const side = String(team.hostA) === recipientId ? 'hostA' : 'hostB';
              if (String(team[side]) !== recipientId || String(side === 'hostA' ? team.roomA : team.roomB) !== sourceId ||
                  !Number.isSafeInteger(team.scores[side] + totalCoins)) throw new BadRequestException('Invalid PK host');
              pkId = String(team._id);
              const scored = await db.model<VoiceRoomPk>(VoiceRoomPk.name).updateOne(
                { _id: team._id, status: 'active', endsAt: { $gt: new Date() } },
                { $inc: { ['scores.' + side]: totalCoins } }, { session });
              if (!scored.modifiedCount) throw new BadRequestException('PK just ended. Retry gift.');
              await db.model('VoiceRoomPkContribution').updateOne(
                { pk: team._id, side, user: senderId }, { $inc: { coins: totalCoins } }, { session, upsert: true });
            }
          }
        }
        const pkResult = broadcast ? await this.scoreBroadcast(
          broadcast, sender, totalCoins, session, input.expectedBattleId, input.expectedLegacyPkStartedAt,
        ) : undefined;
        if (pkResult) pkId = pkResult.pkId;
        const meta = { operationId, source, referenceId: sourceId, giftId, giftName: item.name, unitPrice: item.price,
          quantity, totalCoins, diamondsGranted: net, commissionDiamonds, earningId: operationId, coinSources, diamondSources, senderId, recipientId, pkId,
          pkBattleId: pkResult?.battleId ?? undefined, messageId: message?._id?.toString() };
        const receipt = await new this.transactionModel({
          ...meta, _id: operationId, requestId, operationFingerprint: fingerprint, user: senderId,
          type: 'gift_sent', amount: -totalCoins, currency: 'coins', description: 'Sent gift ' + item.name + ' × ' + quantity,
          balanceBefore: sender.coins, balanceAfter: sender.coins - totalCoins,
        }).save({ session });
        await new this.transactionModel({
          ...meta, user: recipientId, type: 'gift_received', amount: net, currency: 'diamonds',
          description: 'Received gift ' + item.name + ' × ' + quantity,
          balanceBefore: recipient.diamonds, balanceAfter: recipient.diamonds + net,
        }).save({ session });
        const rewards = new Rewards(db, session, operationId, pkId);
        const senderXPResult = await rewards.xp(senderId, totalCoins, 'send_gift');
        const hostXPResult = source === 'dm' ? undefined : await rewards.xp(recipientId, totalCoins * 3, 'receive_gift');
        return { replayed: false as const, receipt, message, gift, recipientId, pkResult, senderXPResult, hostXPResult,
          recipientName: recipient.displayName || recipient.username, recipientAvatar: recipient.avatarUrl };
      });
    } catch (error) {
      // Concurrent requests can race the unique key or lose the commit acknowledgement.
      const previous = await replay(null);
      if (previous) return previous;
      throw error;
    }
  }

  private assertBroadcastGiftContext(
    broadcast: Broadcast, expectedBattleId?: string | null, expectedLegacyPkStartedAt?: string | null, now = new Date(),
  ) {
    if (expectedBattleId === undefined) return;
    const pk = broadcast.pk;
    const active = pk?.status === 'active' && pk.endsAt && pk.endsAt.getTime() > now.getTime();
    const battleId = active ? pk.battleId?.toString() ?? null : null;
    const legacyStartedAt = active && !battleId ? pk.startedAt?.getTime() ?? null : null;
    const expectedStartedAt = expectedLegacyPkStartedAt ? Date.parse(expectedLegacyPkStartedAt) : null;
    if (battleId !== expectedBattleId || legacyStartedAt !== expectedStartedAt) {
      throw new BadRequestException('PK state changed. Refresh the gift tray before sending.');
    }
  }

  private async scoreBroadcast(
    broadcast: Broadcast, sender: User, amount: number, session: ClientSession,
    expectedBattleId?: string | null, expectedLegacyPkStartedAt?: string | null,
  ) {
    const scoringTime = new Date();
    this.assertBroadcastGiftContext(broadcast, expectedBattleId, expectedLegacyPkStartedAt, scoringTime);
    const model = this.transactionModel.db.model<Broadcast>(Broadcast.name);
    const battles = this.transactionModel.db.model<BroadcastPkBattle>(BroadcastPkBattle.name);
    const id = String(broadcast._id);
    await model.updateOne({ _id: id }, { $inc: { totalGiftsReceived: amount } }, { session });
    const pk = broadcast.pk;
    if (pk?.status !== 'active' || !pk.endsAt || pk.endsAt.getTime() <= scoringTime.getTime()) return;
    const battleId = pk.battleId?.toString();
    if (!battleId) {
      // A match already active during rollout has no round document. Keep its
      // established financial key and embedded-state scoring until it settles.
      const side = pk.pkRole;
      const other = String(pk.opponentBroadcastId);
      if (!side || !pk.startedAt || !Types.ObjectId.isValid(other) || other === id) {
        throw new BadRequestException('Invalid legacy PK state');
      }
      const broadcastIdA = side === 'hostA' ? id : other;
      const broadcastIdB = side === 'hostB' ? id : other;
      const pkId = [broadcastIdA, broadcastIdB, pk.startedAt.getTime()].join(':');
      const scores = { hostA: pk.scores.hostA, hostB: pk.scores.hostB };
      scores[side] += amount;
      if (!Number.isSafeInteger(scores[side])) throw new BadRequestException('Invalid PK score');
      const contributors = pk.topGifters ?? [];
      const existing = contributors.find(g => g.side === side && String(g.userId) === String(sender._id));
      if (existing) existing.totalCoins += amount;
      else contributors.push({ userId: sender._id, username: sender.username, displayName: sender.displayName || sender.username,
        avatarUrl: sender.avatarUrl || '', totalCoins: amount, side });
      const revision = (pk.revision ?? 0) + 1;
      const updated = await model.updateMany({
        $or: [
          { _id: broadcastIdA, 'pk.opponentBroadcastId': broadcastIdB, 'pk.pkRole': 'hostA' },
          { _id: broadcastIdB, 'pk.opponentBroadcastId': broadcastIdA, 'pk.pkRole': 'hostB' },
        ],
        isLive: true, 'pk.status': 'active', 'pk.startedAt': pk.startedAt, 'pk.endsAt': pk.endsAt,
        'pk.scores.hostA': pk.scores.hostA, 'pk.scores.hostB': pk.scores.hostB,
      }, { $set: { 'pk.scores': scores, 'pk.topGifters': contributors, 'pk.revision': revision } }, { session });
      if (updated.matchedCount !== 2) throw new BadRequestException('PK state changed. Retry gift.');
      const top = (team: string) => contributors.filter(g => g.side === team)
        .sort(comparePkContributions).slice(0, 3);
      return { pkId, battleId: null, revision, broadcastIdA, broadcastIdB, side, scores,
        topGifters: { hostA: top('hostA'), hostB: top('hostB') } };
    }
    if (!Types.ObjectId.isValid(battleId) || !pk.startedAt) {
      throw new BadRequestException('Invalid PK state');
    }
    const now = new Date();
    const battle = await battles.findOne({ _id: battleId, status: 'active', settlementRequestedAt: null, endsAt: { $gt: now } })
      .select('+financialPkId').session(session);
    if (!battle || !battle.financialPkId) throw new BadRequestException('PK state changed. Retry gift.');
    const broadcastIdA = String(battle.broadcastA);
    const broadcastIdB = String(battle.broadcastB);
    const side = id === broadcastIdA ? 'hostA' : id === broadcastIdB ? 'hostB' : null;
    const broadcasterId = (broadcast.broadcaster as any)?._id?.toString() || broadcast.broadcaster?.toString();
    const other = side === 'hostA' ? broadcastIdB : broadcastIdA;
    if (!side || !Types.ObjectId.isValid(other) || other === id || String(pk.battleId) !== battleId ||
        broadcasterId !== String(side === 'hostA' ? battle.hostA : battle.hostB) ||
        String(pk.opponentBroadcastId) !== other || pk.pkRole !== side ||
        battle.revision !== pk.revision || battle.startedAt?.getTime() !== pk.startedAt.getTime() ||
        battle.endsAt?.getTime() !== pk.endsAt.getTime() ||
        battle.scores.hostA !== pk.scores.hostA || battle.scores.hostB !== pk.scores.hostB) {
      throw new BadRequestException('PK state changed. Retry gift.');
    }
    const pkId = battle.financialPkId;
    const scores = { hostA: battle.scores.hostA, hostB: battle.scores.hostB };
    scores[side] += amount;
    if (!Number.isSafeInteger(scores[side])) throw new BadRequestException('Invalid PK score');
    const contributors = (battle.topGifters ?? []).map(gifter => ({
      userId: gifter.userId,
      username: gifter.username,
      displayName: gifter.displayName,
      avatarUrl: gifter.avatarUrl,
      totalCoins: gifter.totalCoins,
      side: gifter.side,
    }));
    const existing = contributors.find(g => g.side === side && String(g.userId) === String(sender._id));
    if (existing) existing.totalCoins += amount;
    else contributors.push({ userId: sender._id, username: sender.username, displayName: sender.displayName || sender.username,
      avatarUrl: sender.avatarUrl || '', totalCoins: amount, side });
    const revision = battle.revision + 1;
    const scored = await battles.updateOne({
      _id: battle._id,
      status: 'active',
      settlementRequestedAt: null,
      revision: battle.revision,
      endsAt: { $gt: now },
      'scores.hostA': battle.scores.hostA,
      'scores.hostB': battle.scores.hostB,
    }, { $set: { scores, topGifters: contributors }, $inc: { revision: 1 } }, { session });
    if (scored.modifiedCount !== 1) throw new BadRequestException('PK state changed. Retry gift.');
    const updated = await model.updateMany({
      $or: [
        { _id: broadcastIdA, 'pk.opponentBroadcastId': broadcastIdB, 'pk.pkRole': 'hostA' },
        { _id: broadcastIdB, 'pk.opponentBroadcastId': broadcastIdA, 'pk.pkRole': 'hostB' },
      ],
      isLive: true, 'pk.status': 'active', 'pk.battleId': battle._id, 'pk.revision': battle.revision,
      'pk.startedAt': battle.startedAt, 'pk.endsAt': battle.endsAt,
      'pk.scores.hostA': battle.scores.hostA, 'pk.scores.hostB': battle.scores.hostB,
    }, { $set: { 'pk.scores': scores, 'pk.topGifters': contributors, 'pk.revision': revision } }, { session });
    if (updated.matchedCount !== 2) throw new BadRequestException('PK state changed. Retry gift.');
    const top = (team: string) => contributors.filter(g => g.side === team)
      .sort(comparePkContributions).slice(0, 3);
    return { pkId, battleId, revision, broadcastIdA, broadcastIdB, side, scores,
      topGifters: { hostA: top('hostA'), hostB: top('hostB') } };
  }

  async findAllForAdmin(
    page: number = 1,
    limit: number = 20,
    type?: string,
    status?: string,
    operation?: string,
  ): Promise<{ data: Transaction[]; total: number }> {
    const skip = (page - 1) * limit;
    const query: any = {};

    if (operation !== undefined) {
      if (typeof operation !== 'string' || !/^[a-f\d]{24}$/i.test(operation)) {
        throw new BadRequestException('أدخل رقم عملية صحيحاً');
      }
      const id = operation.toLowerCase();
      query.$or = [{ _id: id }, { operationId: id }, { reversalOf: id }, { referenceId: id }];
    }
    if ((type && typeof type !== 'string') || (status && typeof status !== 'string')) {
      throw new BadRequestException('Invalid filter');
    }
    if (type) query.type = type;
    if (status) query.status = status;

    const [data, total] = await Promise.all([
      this.transactionModel
        .find(query)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .populate('user', 'username displayName avatarUrl')
        .exec(),
      this.transactionModel.countDocuments(query).exec(),
    ]);

    return { data, total };
  }

  async findByUserId(userId: string): Promise<Transaction[]> {
    const transactions = await this.transactionModel
      .find({ user: userId, currency: { $ne: 'xp' } })
      .select('-adminId -operationFingerprint -coinSources -lotDebits')
      .sort({ createdAt: -1 })
      .exec();
    for (const transaction of transactions) {
      if (!['store_purchase', 'conversion', 'withdrawal'].includes(transaction.type)) transaction.requestId = undefined;
    }
    return transactions;
  }

}
