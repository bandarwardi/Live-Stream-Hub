import {
  Injectable,
  ConflictException,
  ForbiddenException,
  BadRequestException,
  NotFoundException,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { Broadcast } from './schemas/broadcast.schema';
import { BroadcastPkBattle } from './schemas/pk-battle.schema';
import { PkRewardEntitlement } from './schemas/pk-reward-entitlement.schema';
import { CreateBroadcastDto } from './dto/create-broadcast.dto';
import { RtcTokenBuilder, RtcRole } from 'agora-token';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { v4 as uuidv4 } from 'uuid';
import { UsersService } from '../users/users.service';
import { Rewards } from '../transactions/rewards';
import { User } from '../users/schemas/user.schema';
import { SettingsService } from '../settings/settings.service';
import { PK_VIDEO_ROLLOUT_KEY, permitsPkHost, readPkRollout } from './pk-rollout';

@Injectable()
export class BroadcastsService implements OnModuleInit {
  private readonly logger = new Logger(BroadcastsService.name);

  public onZombieCleanup?: (broadcastIds: string[]) => void;
  public onBroadcastEnded?: (
    broadcastId: string,
    reason: string,
    broadcasterId?: string,
  ) => void;
  public onPkEnded?: (endResult: any, creditedUsers: string[]) => void;
  public onPkRewardsPaid?: (battle: { battleId?: string; broadcastIdA?: string; broadcastIdB?: string }, creditedUsers: string[]) => void;
  public onPkInvitationClosed?: (closed: any) => void;

  constructor(
    @InjectModel(Broadcast.name) private broadcastModel: Model<Broadcast>,
    private configService: ConfigService,
    private usersService: UsersService,
    private settingsService: SettingsService,
  ) {}

  private get pkBattleModel(): Model<BroadcastPkBattle> {
    return this.broadcastModel.db.model<BroadcastPkBattle>(BroadcastPkBattle.name);
  }

  async onModuleInit() {
    const threeMinutesAgo = new Date(Date.now() - 3 * 60 * 1000);
    await this.broadcastModel.updateMany(
      {
        $or: [
          { status: 'preparing', createdAt: { $lt: threeMinutesAgo } },
          { status: 'disconnected', disconnectedAt: { $lt: threeMinutesAgo } },
        ],
      },
      { $set: { status: 'ended', isLive: false, endedAt: new Date() }, $unset: { activeLockKey: 1 } },
    );
    await this.broadcastModel.updateMany(
      { status: 'ended', activeLockKey: { $exists: true } },
      { $unset: { activeLockKey: 1 } },
    );

    await this.expirePendingPkInvitations();
  }

  async create(userId: string, dto: CreateBroadcastDto, thumbnailUrl?: string) {
    const existingLive = await this.broadcastModel.findOne({
      broadcaster: userId,
      status: { $in: ['preparing', 'live', 'disconnected'] },
    });

    if (existingLive) {
      throw new ConflictException('You already have an active broadcast');
    }

    const channelName = uuidv4();
    const broadcast = new this.broadcastModel({
      ...dto,
      countryCode: dto.countryCode ?? (await this.usersService.findById(userId))?.countryCode,
      broadcaster: userId,
      activeLockKey: userId,
      thumbnailUrl: thumbnailUrl || null,
      channelName,
      isLive: false,
      status: 'preparing',
      lastHeartbeat: new Date(),
    });

    try {
      return await broadcast.save();
    } catch (error: any) {
      if (error?.code === 11000 && error?.keyPattern?.activeLockKey) {
        throw new ConflictException('You already have an active broadcast');
      }
      throw error;
    }
  }

  async startBroadcast(broadcastId: string, userId: string) {
    if (!Types.ObjectId.isValid(broadcastId)) throw new BadRequestException('Invalid broadcast ID');
    const room = await this.broadcastModel.findById(broadcastId);
    if (!room) throw new NotFoundException('Broadcast not found');
    if (room.broadcaster.toString() !== userId) throw new ForbiddenException('Only the broadcaster can start this broadcast');
    if (room.status === 'live' && room.isLive) return room;
    if (room.status !== 'preparing' && room.status !== 'disconnected') {
      throw new ConflictException('This broadcast cannot be started');
    }

    const started = await this.broadcastModel.findOneAndUpdate(
      { _id: broadcastId, broadcaster: userId, status: { $in: ['preparing', 'disconnected'] } },
      { $set: { status: 'live', isLive: true, lastHeartbeat: new Date(), disconnectedAt: null } },
      { new: true, runValidators: true },
    );
    if (!started) {
      const current = await this.broadcastModel.findById(broadcastId);
      if (current?.broadcaster.toString() === userId && current.status === 'live' && current.isLive) return current;
      throw new ConflictException('This broadcast is no longer ready to start');
    }
    return started;
  }

  async heartbeat(broadcastId: string, userId: string) {
    if (!Types.ObjectId.isValid(broadcastId)) throw new BadRequestException('Invalid broadcast ID');
    const broadcast = await this.broadcastModel.findById(broadcastId);
    if (!broadcast) {
      throw new ConflictException('Broadcast not found');
    }

    if (broadcast.broadcaster.toString() !== userId) {
      throw new ForbiddenException('Only the broadcaster can send a heartbeat');
    }

    if (!broadcast.isLive || broadcast.status !== 'live') {
      throw new ConflictException('Broadcast is not live');
    }

    broadcast.lastHeartbeat = new Date();
    await broadcast.save();
  }

  async updateViewerCount(broadcastId: string, viewerCount: number) {
    if (!Types.ObjectId.isValid(broadcastId) || !Number.isFinite(viewerCount) || viewerCount < 0) return;
    await this.broadcastModel.updateOne(
      { _id: broadcastId, isLive: true, status: 'live' },
      { $set: { viewerCount: Math.floor(viewerCount) }, $max: { peakViewerCount: Math.floor(viewerCount) } },
    );
  }

  async endBroadcast(broadcastId: string, userId?: string, disconnectedAt?: Date, adminId?: string) {
    if (!Types.ObjectId.isValid(broadcastId)) throw new BadRequestException('Invalid broadcast ID');
    const broadcast = await this.broadcastModel.findById(broadcastId);
    if (!broadcast) {
      throw new ConflictException('Broadcast not found');
    }

    if (userId && broadcast.broadcaster.toString() !== userId) {
      throw new ForbiddenException(
        'Only the broadcaster can end the broadcast',
      );
    }
    if (disconnectedAt && (broadcast.status !== 'disconnected' || broadcast.disconnectedAt?.getTime() !== disconnectedAt.getTime())) {
      return null;
    }
    if (broadcast.status === 'ended') return broadcast;

    const saved = await this.broadcastModel.findOneAndUpdate(
      disconnectedAt
        ? { _id: broadcastId, isLive: true, status: 'disconnected', disconnectedAt }
        : { _id: broadcastId, status: { $ne: 'ended' } },
      { $set: { isLive: false, status: 'ended', endedAt: new Date() }, $unset: { activeLockKey: 1 } },
      { new: true },
    );
    if (!saved) return disconnectedAt ? null : this.broadcastModel.findById(broadcastId);

    // Close the broadcast first so another round cannot start on it while PK settles.
    if (saved.pk?.status === 'active' && saved.pk?.opponentBroadcastId) {
      const oppId = saved.pk.opponentBroadcastId.toString();
      const broadcastIdA = saved.pk.pkRole === 'hostA' ? broadcastId : oppId;
      const broadcastIdB = saved.pk.pkRole === 'hostA' ? oppId : broadcastId;
      try {
        await this.endPk(broadcastIdA, broadcastIdB, 'broadcast_ended', saved.pk.startedAt,
          saved.pk.battleId?.toString(), userId ?? adminId, undefined, adminId ? 'admin' : userId ? 'user' : 'system');
      } catch (pkErr) {
        this.logger.error(`Error ending PK during broadcast end: ${pkErr.message}`);
      }
    }

    const broadcasterId =
      (broadcast.broadcaster as any)?._id?.toString() ||
      broadcast.broadcaster?.toString();
    const reason = userId ? 'broadcaster_ended' : 'admin_forced';

    if (this.onBroadcastEnded) {
      try {
        this.onBroadcastEnded(broadcastId, reason, broadcasterId);
      } catch (err) {
        this.logger.error(`Error in onBroadcastEnded callback: ${err.message}`);
      }
    }

    return saved;
  }

  async forceEndPk(broadcastId: string, adminId?: string) {
    if (!Types.ObjectId.isValid(broadcastId)) {
      throw new BadRequestException('Invalid broadcast ID');
    }

    const broadcast = await this.broadcastModel.findById(broadcastId);
    if (!broadcast) {
      throw new NotFoundException('Broadcast not found');
    }

    if (broadcast.pk?.status !== 'active' || !broadcast.pk?.opponentBroadcastId) {
      throw new BadRequestException('Broadcast is not in an active PK battle');
    }

    const oppId = broadcast.pk.opponentBroadcastId.toString();
    const bId = broadcast._id.toString();
    const broadcastIdA = broadcast.pk.pkRole === 'hostA' ? bId : oppId;
    const broadcastIdB = broadcast.pk.pkRole === 'hostA' ? oppId : bId;

    return this.endPk(broadcastIdA, broadcastIdB, 'admin_forced', broadcast.pk.startedAt, broadcast.pk.battleId?.toString(), adminId, undefined, 'admin');
  }

  async markDisconnected(broadcastId: string) {
    if (!Types.ObjectId.isValid(broadcastId)) throw new BadRequestException('Invalid broadcast ID');
    return this.broadcastModel.findOneAndUpdate(
      { _id: broadcastId, isLive: true, status: 'live' },
      { $set: { status: 'disconnected', disconnectedAt: new Date() } },
      { new: true },
    );
  }

  async updateStatus(
    broadcastId: string,
    status: 'live' | 'disconnected' | 'ended',
  ) {
    if (!Types.ObjectId.isValid(broadcastId)) throw new BadRequestException('Invalid broadcast ID');
    if (status === 'live') {
      return this.broadcastModel.findOneAndUpdate(
        { _id: broadcastId, isLive: true, status: 'disconnected' },
        { $set: { status: 'live', disconnectedAt: null, lastHeartbeat: new Date() } },
        { new: true },
      );
    }
    return this.broadcastModel.findOneAndUpdate({ _id: broadcastId, status: { $ne: 'ended' } }, { $set: { status } }, { new: true });
  }

  async findActiveBroadcastForUser(userId: string) {
    return this.broadcastModel.findOne({
      broadcaster: userId,
      status: { $in: ['live', 'disconnected'] },
    });
  }

  generateAgoraToken(
    channelName: string,
    uid: number,
    role: 'publisher' | 'subscriber',
  ) {
    const appId = this.configService.get<string>('AGORA_APP_ID');
    const appCertificate = this.configService.get<string>(
      'AGORA_APP_CERTIFICATE',
    );

    if (!appId || !appCertificate) {
      throw new Error('Agora credentials are not configured');
    }

    const expireSeconds = 3600; // 1 hour from now

    const tokenRole =
      role === 'publisher' ? RtcRole.PUBLISHER : RtcRole.SUBSCRIBER;

    return RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      channelName,
      uid,
      tokenRole,
      expireSeconds,
      expireSeconds,
    );
  }

  getAgoraAppId(): string {
    return this.configService.get<string>('AGORA_APP_ID') || '';
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async cleanupZombieBroadcasts() {
    const graceCutoff = new Date(Date.now() - 3 * 60 * 1000);

    const zombies = await this.broadcastModel.find({
      $or: [
        { status: 'preparing', createdAt: { $lt: graceCutoff } },
        { status: 'live', isLive: true, lastHeartbeat: { $lt: graceCutoff } },
        { status: 'disconnected', isLive: true, disconnectedAt: { $lt: graceCutoff } },
      ],
    });

    if (zombies.length > 0) {
      this.logger.log(`Cleaning up ${zombies.length} zombie broadcasts`);

      // Cleanly end PK battle for any zombie in active PK
      for (const zombie of zombies) {
        if (zombie.pk?.status === 'active' && zombie.pk?.opponentBroadcastId) {
          const opponentId = zombie.pk.opponentBroadcastId.toString();
          const zId = zombie._id.toString();
          const broadcastIdA = zombie.pk.pkRole === 'hostA' ? zId : opponentId;
          const broadcastIdB = zombie.pk.pkRole === 'hostA' ? opponentId : zId;
          try {
            await this.endPk(broadcastIdA, broadcastIdB, 'broadcast_ended', zombie.pk.startedAt, zombie.pk.battleId?.toString());
          } catch (pkErr) {
            this.logger.error(`Error ending PK for zombie broadcast: ${pkErr.message}`);
          }
        }
      }

      const cleanupAt = new Date();
      const bulkOps: any[] = zombies.map((zombie) => {
        const stateGuard = zombie.status === 'preparing'
          ? { status: 'preparing', createdAt: { $lt: graceCutoff } }
          : zombie.status === 'disconnected'
            ? { status: 'disconnected', isLive: true, disconnectedAt: { $lt: graceCutoff } }
            : { status: 'live', isLive: true, lastHeartbeat: { $lt: graceCutoff } };
        return {
        updateOne: {
          filter: { _id: zombie._id, ...stateGuard },
          update: {
            $set: {
              isLive: false,
              status: 'ended',
              endedAt: cleanupAt,
            },
            $unset: { activeLockKey: 1 },
          },
        },
        };
      });

      await this.broadcastModel.bulkWrite(bulkOps);

      if (this.onZombieCleanup) {
        const ended = await this.broadcastModel.find({
          _id: { $in: zombies.map((z) => z._id) },
          status: 'ended',
          endedAt: cleanupAt,
        }).select('_id').exec();
        if (ended.length) this.onZombieCleanup(ended.map((z) => z._id.toString()));
      }
    }
  }

  @Cron('*/5 * * * * *')
  async autoEndExpiredPkBattles() {
    await this.expirePendingPkInvitations();
    // A persisted request survives a failed transaction or a process restart.
    const pending = await this.pkBattleModel.find({ status: 'active', settlementRequestedAt: { $ne: null } })
      .select('+settlementRequestedAt +settlementReason +endRequestId');
    for (const round of pending) {
      try {
        await this.endPk(String(round.broadcastA), String(round.broadcastB), round.settlementReason || 'time_up',
          round.startedAt, String(round._id), round.endedBy ? String(round.endedBy) : undefined, round.endRequestId ?? undefined);
      } catch (err) {
        this.logger.error(`Could not recover PK settlement ${round._id}: ${err.message}`);
      }
    }
    const now = new Date();
    const expiredBroadcasts = await this.broadcastModel.find({
      'pk.status': 'active',
      $or: [{ 'pk.endsAt': { $lte: now } }, { isLive: false }],
    }).sort({ isLive: 1 });

    if (!expiredBroadcasts || expiredBroadcasts.length === 0) return;

    const processedPairs = new Set<string>();

    for (const b of expiredBroadcasts) {
      const bId = b._id.toString();
      const oppId = b.pk?.opponentBroadcastId?.toString();
      if (!oppId) continue;

      const pairKey = [bId, oppId].sort().join('_');
      if (processedPairs.has(pairKey)) continue;
      processedPairs.add(pairKey);

      try {
        const broadcastIdA = b.pk?.pkRole === 'hostA' ? bId : oppId;
        const broadcastIdB = b.pk?.pkRole === 'hostA' ? oppId : bId;
        await this.endPk(broadcastIdA, broadcastIdB, b.isLive ? 'time_up' : 'broadcast_ended', b.pk?.startedAt, b.pk?.battleId?.toString());
      } catch (err) {
        this.logger.error(`Error in autoEndExpiredPkBattles for pair ${pairKey}: ${err.message}`);
      }
    }
  }

  async retryPkBattle(id: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid PK battle ID');
    const round = await this.pkBattleModel.findById(id)
      .select('+settlementRequestedAt +settlementReason +endRequestId');
    if (!round) throw new NotFoundException('PK battle not found');
    if (round.status === 'active') {
      if (!round.settlementRequestedAt && (!round.endsAt || round.endsAt.getTime() > Date.now())) {
        throw new ConflictException('Battle is still active');
      }
      const result = await this.endPk(String(round.broadcastA), String(round.broadcastB), round.settlementReason || 'time_up',
        round.startedAt, id, round.endedBy ? String(round.endedBy) : undefined, round.endRequestId ?? undefined,
        round.endedByType ?? 'system');
      if (!result && (await this.pkBattleModel.findById(id).select('status'))?.status !== 'ended') {
        throw new ConflictException('Battle state requires review');
      }
      return;
    }
    if (round.status !== 'ended') throw new ConflictException('Battle has no settlement to retry');
    if (round.rewardStatus !== 'pending') return;
    const rewards = this.broadcastModel.db.model<PkRewardEntitlement>(PkRewardEntitlement.name);
    await rewards.updateMany({ roundKey: id, status: 'pending' }, { $set: { nextAttemptAt: null } });
    await this.payPkRewards(id);
  }

  @Cron('*/15 * * * * *')
  async retryPkRewards() {
    const model = this.broadcastModel.db.model<PkRewardEntitlement>(PkRewardEntitlement.name);
    const due = { $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: new Date() } }] };
    const pending = await model.find({ status: 'pending', ...due }).select('roundKey').sort({ createdAt: 1 }).limit(100);
    const unfinished = await this.pkBattleModel.find({ status: 'ended', rewardStatus: 'pending' }).select('_id').limit(100);
    const rounds = new Set([...pending.map(item => item.roundKey), ...unfinished.map(item => String(item._id))]);
    for (const roundKey of rounds) {
      try {
        await this.payPkRewards(roundKey);
      } catch (err) {
        this.logger.error(`Could not retry PK rewards ${roundKey}: ${err.message}`);
      }
    }
  }

  private async payPkRewards(roundKey: string) {
    const db = this.broadcastModel.db;
    const model = db.model<PkRewardEntitlement>(PkRewardEntitlement.name);
    const pending = await model.find({ roundKey, status: 'pending',
      $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: new Date() } }],
    }).select('_id battleId attempts');
    const creditedUsers = new Set<string>();
    for (const item of pending) {
      try {
        const credited = await db.transaction(async session => {
          const entitlement = await model.findOne({ _id: item._id, status: 'pending' })
            .select('+financialPkId').session(session);
          if (!entitlement) return [] as string[];
          const userId = String(entitlement.beneficiary);
          const rewards = new Rewards(db, session, String(entitlement._id), entitlement.financialPkId);
          switch (entitlement.kind) {
            case 'victory_diamonds':
            case 'streak_diamonds':
              await rewards.credit(userId, 'diamonds', entitlement.amount!, entitlement.kind === 'victory_diamonds' ? 'pk_victory' : 'pk_streak');
              break;
            case 'streak_xp':
            case 'mvp_xp':
              await rewards.xp(userId, entitlement.amount!, entitlement.kind === 'streak_xp' ? 'pk_streak_reward' : 'pk_mvp_bonus');
              break;
            case 'streak_badge': {
              const users = db.model<User>(User.name);
              const user = await users.findById(userId).session(session);
              if (!user || user.isDeleted || !entitlement.badge) throw new BadRequestException('Reward account unavailable');
              await users.updateOne({ _id: userId, 'inventory.itemId': { $ne: entitlement.badge } }, {
                $push: { inventory: { itemId: entitlement.badge, name: entitlement.label || entitlement.badge, type: 'badge',
                  source: 'pk_streak', unlockedAt: new Date() } },
              }, { session });
              rewards.creditedUsers.add(userId);
              break;
            }
            default:
              throw new BadRequestException('Invalid pending PK reward');
          }
          await model.updateOne({ _id: entitlement._id, status: 'pending' }, {
            $set: { status: 'paid', paidAt: new Date() },
          }, { session });
          return [...rewards.creditedUsers];
        });
        credited.forEach(id => creditedUsers.add(id));
      } catch (err) {
        const failureCode = err instanceof ConflictException ? 'wallet_conflict' : 'reward_error';
        this.logger.error(`Could not pay PK entitlement ${item._id}: ${failureCode}`);
        const delay = Math.min(3600, 30 * Math.pow(2, Math.min(item.attempts ?? 0, 7)));
        await model.updateOne({ _id: item._id, status: 'pending' }, {
          $inc: { attempts: 1 },
          $set: { nextAttemptAt: new Date(Date.now() + delay * 1000), lastError: failureCode },
        });
      }
    }
    const battleId = pending.find(item => item.battleId)?.battleId || (Types.ObjectId.isValid(roundKey) ? roundKey : null);
    if (battleId && !(await model.exists({ roundKey, status: 'pending' }))) {
      const battle = await this.pkBattleModel.findOneAndUpdate({ _id: battleId, status: 'ended', rewardStatus: 'pending' },
        { $set: { rewardStatus: 'paid' } }, { returnDocument: 'after' });
      if (battle) this.onPkRewardsPaid?.({ battleId: String(battle._id), broadcastIdA: String(battle.broadcastA),
        broadcastIdB: String(battle.broadcastB) }, [...creditedUsers]);
      else if (creditedUsers.size) this.onPkRewardsPaid?.({}, [...creditedUsers]);
    } else if (creditedUsers.size) {
      this.onPkRewardsPaid?.({}, [...creditedUsers]);
    }
  }

  private async loadPkRules(session: ClientSession) {
    let durationSeconds = 600;
    try {
      durationSeconds = (await this.settingsService.findByKey('pk_duration_seconds', session)).value;
    } catch (error) {
      // Keep the established default when the optional duration setting is absent.
      if (!(error instanceof NotFoundException)) throw error;
    }
    const victorySetting = await this.settingsService.findByKey('pk_victory_bonus_percent', session);
    const mvpSetting = await this.settingsService.findByKey('pk_mvp_xp_bonus', session);
    const streakSetting = await this.settingsService.findByKey('pk_streak_rewards', session);
    const version = (await this.settingsService.findByKey('pk_video_rules_version', session)).value;
    const victoryBonusPercent = victorySetting.value;
    const mvpXpBonus = mvpSetting.value;
    const streakRewards = streakSetting.value;
    const validDuration = Number.isSafeInteger(durationSeconds) && durationSeconds > 0 && durationSeconds <= 86_400;
    const validVictoryBonus = Number.isFinite(victoryBonusPercent) && victoryBonusPercent >= 0 && victoryBonusPercent <= 100;
    const validMvp = Number.isSafeInteger(mvpXpBonus) && mvpXpBonus >= 0;
    const validStreakRewards = Array.isArray(streakRewards) && streakRewards.every(reward =>
      Number.isSafeInteger(reward?.streak) && reward.streak > 0 &&
      Number.isSafeInteger(reward?.diamonds) && reward.diamonds >= 0 &&
      Number.isSafeInteger(reward?.xp) && reward.xp >= 0 &&
      (reward?.badge == null || typeof reward.badge === 'string') &&
      (reward?.label == null || typeof reward.label === 'string'));
    const uniqueStreaks = validStreakRewards && new Set(streakRewards.map(reward => reward.streak)).size === streakRewards.length;
    if (!validDuration || !validVictoryBonus || !validMvp || !validStreakRewards || !uniqueStreaks) {
      throw new BadRequestException('Invalid PK rule settings');
    }
    return {
      version,
      durationSeconds,
      victoryBonusPercent,
      mvpXpBonus,
      streakRewards: streakRewards.map(reward => ({ ...reward })),
    };
  }

  private async expirePendingPkInvitations() {
    const now = new Date();
    const expired = await this.pkBattleModel.find({ status: 'invited', inviteExpiresAt: { $lte: now } }).select('_id revision');
    for (const candidate of expired) {
      try {
        const closed = await this.broadcastModel.db.transaction(async session => {
          const battle = await this.pkBattleModel.findOneAndUpdate({
            _id: candidate._id,
            status: 'invited',
            revision: candidate.revision,
            inviteExpiresAt: { $lte: now },
          }, {
            $set: { status: 'expired', endReason: 'invite_expired', endedAt: now, inviteExpiresAt: null },
            $inc: { revision: 1 },
          }, { session, returnDocument: 'after' });
          if (!battle) return null;
          const cleared = await this.broadcastModel.updateMany({
            _id: { $in: [battle.broadcastA, battle.broadcastB] },
            'pk.status': 'invited',
            'pk.battleId': battle._id,
            'pk.revision': battle.revision - 1,
          }, { $set: {
            'pk.status': 'idle', 'pk.pkRole': null, 'pk.battleId': null,
            'pk.opponentBroadcastId': null, 'pk.opponentUserId': null,
            'pk.inviteExpiresAt': null, 'pk.startedAt': null, 'pk.endsAt': null,
            'pk.scores': { hostA: 0, hostB: 0 }, 'pk.winnerId': null, 'pk.result': null,
            'pk.endedAt': now, 'pk.endReason': 'invite_expired', 'pk.revision': battle.revision,
          } }, { session });
          if (cleared.matchedCount !== 2) throw new ConflictException('Expired PK invitation changed');
          return battle;
        });
        if (closed && this.onPkInvitationClosed) {
          this.onPkInvitationClosed({
            status: 'expired',
            broadcastA: closed.broadcastA.toString(),
            broadcastB: closed.broadcastB.toString(),
            hostA: closed.hostA.toString(),
            hostB: closed.hostB.toString(),
            battleId: closed._id.toString(),
            revision: closed.revision,
            serverTime: closed.endedAt,
          });
        }
      } catch (error: any) {
        this.logger.warn(`Could not expire PK invitation ${candidate._id}: ${error.message}`);
      }
    }

    // Invitations that predate round records are released safely without inventing history.
    const legacy = await this.broadcastModel.find({
      'pk.status': 'invited',
      'pk.inviteExpiresAt': { $lte: now },
      $or: [{ 'pk.battleId': null }, { 'pk.battleId': { $exists: false } }],
    }).select('_id broadcaster pk');
    for (const pending of legacy) {
      const opponentId = pending.pk?.opponentBroadcastId?.toString();
      if (!opponentId || !Types.ObjectId.isValid(opponentId)) continue;
      try {
        const opponent = await this.broadcastModel.findById(opponentId).select('_id broadcaster').lean();
        if (!opponent) continue;
        const reset = await this.broadcastModel.db.transaction(async session => {
          const resetInvitation = {
            $set: {
            'pk.status': 'idle', 'pk.pkRole': null, 'pk.battleId': null,
            'pk.opponentBroadcastId': null, 'pk.opponentUserId': null,
            'pk.inviteExpiresAt': null, 'pk.startedAt': null, 'pk.endsAt': null,
            'pk.scores': { hostA: 0, hostB: 0 }, 'pk.winnerId': null, 'pk.result': null,
            'pk.endReason': 'invite_expired', 'pk.endedAt': now,
            },
            $inc: { 'pk.revision': 1 },
          };
          const own = await this.broadcastModel.updateOne({
            _id: pending._id,
            'pk.status': 'invited',
            'pk.opponentBroadcastId': opponentId,
            'pk.inviteExpiresAt': pending.pk.inviteExpiresAt,
            $or: [{ 'pk.battleId': null }, { 'pk.battleId': { $exists: false } }],
          }, resetInvitation, { session });
          if (!own.matchedCount) return false;
          const other = await this.broadcastModel.updateOne({
            _id: opponentId,
            'pk.status': 'invited',
            'pk.opponentBroadcastId': pending._id,
            'pk.inviteExpiresAt': pending.pk.inviteExpiresAt,
            $or: [{ 'pk.battleId': null }, { 'pk.battleId': { $exists: false } }],
          }, resetInvitation, { session });
          if (!other.matchedCount) throw new ConflictException('Legacy PK invitation changed');
          return true;
        });
        if (reset && this.onPkInvitationClosed) {
          const ownHostId = String(pending.broadcaster);
          const otherHostId = String(opponent.broadcaster);
          const isHostA = pending.pk?.pkRole === 'hostA';
          this.onPkInvitationClosed({
            status: 'expired',
            broadcastA: isHostA ? pending._id.toString() : opponentId,
            broadcastB: isHostA ? opponentId : pending._id.toString(),
            hostA: isHostA ? ownHostId : otherHostId,
            hostB: isHostA ? otherHostId : ownHostId,
            battleId: null,
            revision: (pending.pk?.revision ?? 0) + 1,
            serverTime: now,
          });
        }
      } catch (error: any) {
        this.logger.warn(`Could not release legacy PK invitation ${pending._id}: ${error.message}`);
      }
    }
  }

  async findAll(
    status?: string,
    category?: string,
    broadcasterId?: string,
    cursor?: string,
    limit: number = 20,
    countryCode?: string,
  ) {
    const query: any = {};
    if (countryCode) query.countryCode = countryCode;

    if (!status || status === 'live') {
      query.isLive = true;
      query.status = 'live';
    } else if (status === 'ended') {
      query.isLive = false;
    }

    if (category && category !== 'All') {
      query.category = category;
    }

    if (broadcasterId) {
      query.broadcaster = broadcasterId;
    }

    limit = Number.isFinite(limit) ? Math.min(100, Math.max(1, limit)) : 20;
    const countFilter = { ...query };
    if (cursor) {
      if (!Types.ObjectId.isValid(cursor)) throw new BadRequestException('Invalid broadcast cursor');
      const anchor = await this.broadcastModel.findById(cursor).select('startedAt').lean();
      if (!anchor) throw new BadRequestException('Refresh the live broadcast list');
      query.$or = [
        { startedAt: { $lt: anchor.startedAt } },
        { startedAt: anchor.startedAt, _id: { $lt: cursor } },
      ];
    }

    const [items, total] = await Promise.all([
      this.broadcastModel.find(query)
        .sort({ startedAt: -1, _id: -1 })
        .limit(limit + 1)
        .populate('broadcaster', 'username displayName avatarUrl')
        .exec(),
      this.broadcastModel.countDocuments(countFilter).exec(),
    ]);

    const hasMore = items.length > limit;
    if (hasMore) {
      items.pop();
    }

    return {
      data: items,
      total,
      nextCursor: hasMore ? items[items.length - 1]._id.toString() : null,
      hasMore,
    };
  }

  async findById(id: string) {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Invalid broadcast ID');
    }
    return this.broadcastModel
      .findById(id)
      .populate('broadcaster', 'username displayName avatarUrl bio')
      .populate('pk.opponentUserId', 'username displayName avatarUrl bio')
      .populate('pk.opponentBroadcastId', 'title channelName thumbnailUrl isLive')
      .exec();
  }

  async search(q: string, cursor?: string, limit: number = 20) {
    const query: any = {};
    if (q) {
      query.$text = { $search: q };
    }

    if (cursor) {
      query._id = { $lt: cursor };
    }

    const items = await this.broadcastModel
      .find(query)
      .sort({ startedAt: -1, _id: -1 })
      .limit(limit + 1)
      .populate('broadcaster', 'username displayName avatarUrl')
      .exec();

    const hasMore = items.length > limit;
    if (hasMore) {
      items.pop();
    }

    return {
      data: items,
      nextCursor: hasMore ? items[items.length - 1]._id.toString() : null,
      hasMore,
    };
  }

  async findAllForAdmin(
    page: number = 1,
    limit: number = 20,
    search?: string,
  ): Promise<{ data: Broadcast[]; total: number }> {
    const skip = (page - 1) * limit;
    const query: any = {};

    if (search) {
      query.$text = { $search: search };
    }

    const [data, total] = await Promise.all([
      this.broadcastModel
        .find(query)
        .sort({ startedAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .populate('broadcaster', 'username displayName avatarUrl')
        .exec(),
      this.broadcastModel.countDocuments(query).exec(),
    ]);

    return { data, total };
  }

  // ==========================================
  //               PK BATTLE METHODS
  // ==========================================

  private validatePkRequestId(requestId?: string) {
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9:_-]{8,128}$/.test(requestId))) {
      throw new BadRequestException('Invalid PK request ID');
    }
  }

  private async assertPkHostsEligible(hostAId: string, hostBId: string) {
    const [hostA, hostB] = await Promise.all([
      this.usersService.findById(hostAId),
      this.usersService.findById(hostBId),
    ]);
    if (!hostA || !hostB || hostA.isDeleted || hostB.isDeleted || hostA.isBanned || hostB.isBanned) {
      throw new ConflictException('A PK host is no longer eligible');
    }
    if (await this.usersService.hasBlockRelationship(hostAId, hostBId)) {
      throw new ForbiddenException('PK is unavailable between these broadcasters');
    }
  }

  private async pkRollout(session?: ClientSession) {
    const setting = await this.settingsService.findByKey(PK_VIDEO_ROLLOUT_KEY, session);
    return readPkRollout(setting.value);
  }

  private async assertPkRollout(hostAId: string, hostBId: string, session: ClientSession) {
    const policy = await this.pkRollout(session);
    if (!permitsPkHost(policy, hostAId) || !permitsPkHost(policy, hostBId)) {
      throw new ForbiddenException('Video PK is currently unavailable for these broadcasters');
    }
  }

  async getPkCandidates(broadcastId: string, userId: string, search = '', cursor?: string, limit = 20) {
    if (!Types.ObjectId.isValid(broadcastId) || !Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Invalid broadcast or user ID');
    }
    await this.expirePendingPkInvitations();
    const source = await this.broadcastModel.findById(broadcastId).select('broadcaster isLive status').lean();
    if (!source || !source.isLive || source.status !== 'live') {
      throw new NotFoundException('Your broadcast is not active');
    }
    if (String(source.broadcaster) !== userId) {
      throw new ForbiddenException('Only the broadcaster can list PK candidates');
    }
    if (cursor && !Types.ObjectId.isValid(cursor)) throw new BadRequestException('Invalid candidate cursor');

    const users = this.broadcastModel.db.model<User>(User.name);
    const owner = await users.findById(userId).select('_id blockedUserIds isDeleted isBanned').lean();
    if (!owner || owner.isDeleted || owner.isBanned) throw new ForbiddenException('This broadcaster cannot start a PK');
    const rollout = await this.pkRollout();
    if (!permitsPkHost(rollout, userId)) return { data: [], nextCursor: null, hasMore: false, available: false };

    const safeLimit = Number.isSafeInteger(Number(limit)) ? Math.min(50, Math.max(1, Number(limit))) : 20;
    const term = search.trim().slice(0, 80);
    const escapedTerm = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match: any = {
      _id: { $ne: new Types.ObjectId(broadcastId), ...(cursor ? { $lt: new Types.ObjectId(cursor) } : {}) },
      isLive: true,
      status: 'live',
      'pk.status': { $nin: ['active', 'invited'] },
      broadcaster: { $nin: [new Types.ObjectId(userId), ...(owner.blockedUserIds ?? [])],
        ...(rollout.mode === 'allowlist' ? { $in: rollout.userIds.map(id => new Types.ObjectId(id)) } : {}) },
    };
    const pipeline: any[] = [
      { $match: match },
      { $lookup: { from: users.collection.name, localField: 'broadcaster', foreignField: '_id', as: 'pkHost' } },
      { $unwind: '$pkHost' },
      { $match: {
        'pkHost.isDeleted': { $ne: true },
        'pkHost.isBanned': { $ne: true },
        'pkHost.blockedUserIds': { $nin: [new Types.ObjectId(userId)] },
        ...(escapedTerm ? { $or: [
          { title: { $regex: escapedTerm, $options: 'i' } },
          { category: { $regex: escapedTerm, $options: 'i' } },
          { 'pkHost.username': { $regex: escapedTerm, $options: 'i' } },
          { 'pkHost.displayName': { $regex: escapedTerm, $options: 'i' } },
        ] } : {}),
      } },
      { $sort: { _id: -1 } },
      { $limit: safeLimit + 1 },
      { $set: { broadcaster: { _id: '$pkHost._id', username: '$pkHost.username',
        displayName: '$pkHost.displayName', avatarUrl: '$pkHost.avatarUrl' } } },
      { $unset: 'pkHost' },
    ];
    const rows = await this.broadcastModel.aggregate(pipeline).exec();
    const hasMore = rows.length > safeLimit;
    if (hasMore) rows.pop();
    return {
      data: rows,
      nextCursor: hasMore ? String(rows[rows.length - 1]._id) : null,
      hasMore,
      available: true,
    };
  }

  async invitePk(broadcastIdA: string, broadcastIdB: string, userAId: string, requestId?: string) {
    this.validatePkRequestId(requestId);
    if (!Types.ObjectId.isValid(broadcastIdA) || !Types.ObjectId.isValid(broadcastIdB)) {
      throw new BadRequestException('Invalid broadcast ID');
    }
    await this.expirePendingPkInvitations();
    if (broadcastIdA === broadcastIdB) {
      throw new BadRequestException('Cannot challenge your own broadcast');
    }

    if (requestId) {
      const existing = await this.pkBattleModel.findOne({ hostA: userAId, inviteRequestId: requestId })
        .select('+inviteRequestId').exec();
      if (existing) {
        if (String(existing.broadcastA) !== broadcastIdA || String(existing.broadcastB) !== broadcastIdB) {
          throw new ConflictException('PK request ID was already used for a different invitation');
        }
        const [broadcastA, broadcastB] = await Promise.all([
          this.broadcastModel.findById(existing.broadcastA).populate('broadcaster', 'username displayName avatarUrl'),
          this.broadcastModel.findById(existing.broadcastB).populate('broadcaster', 'username displayName avatarUrl'),
        ]);
        if (broadcastA && broadcastB) return { broadcastA, broadcastB, battle: existing, idempotent: true };
      }
    }

    const [broadcastA, broadcastB] = await Promise.all([
      this.broadcastModel.findById(broadcastIdA).populate('broadcaster', 'username displayName avatarUrl'),
      this.broadcastModel.findById(broadcastIdB).populate('broadcaster', 'username displayName avatarUrl'),
    ]);

    if (!broadcastA || !broadcastA.isLive || broadcastA.status !== 'live') {
      throw new NotFoundException('Your broadcast is not active');
    }
    if (!broadcastB || !broadcastB.isLive || broadcastB.status !== 'live') {
      throw new NotFoundException('Opponent broadcast is not active');
    }

    const broadcasterAId = (broadcastA.broadcaster as any)._id?.toString() || broadcastA.broadcaster?.toString();
    if (broadcasterAId !== userAId) {
      throw new ForbiddenException('Only the broadcaster can initiate a PK battle');
    }

    const broadcasterBId = (broadcastB.broadcaster as any)._id?.toString() || broadcastB.broadcaster?.toString();
    if (broadcasterAId === broadcasterBId) throw new BadRequestException('Cannot battle yourself');
    await this.assertPkHostsEligible(broadcasterAId, broadcasterBId);
    const battleId = new Types.ObjectId();
    const invitedAt = new Date();
    const expiresAt = new Date(invitedAt.getTime() + 30 * 1000);
    const invitation = (role: 'hostA' | 'hostB', opponentBroadcastId: any, opponentUserId: string) => ({
      status: 'invited' as const,
      pkRole: role,
      battleId,
      revision: 1,
      opponentBroadcastId,
      opponentUserId,
      startedAt: null,
      endsAt: null,
      durationSeconds: 0,
      scores: { hostA: 0, hostB: 0 },
      winnerId: null,
      result: null,
      inviteExpiresAt: expiresAt,
      endedAt: null,
      endReason: null,
      topGifters: [],
    });

    try {
      await this.broadcastModel.db.transaction(async session => {
        await this.assertPkRollout(broadcasterAId, broadcasterBId, session);
        const claimAvailable = (id: string, pk: any) => this.broadcastModel.updateOne({
          _id: id,
          isLive: true,
          status: 'live',
          'pk.status': { $nin: ['active', 'invited'] },
        }, { $set: { pk } }, { session, runValidators: true });
        const claimedA = await claimAvailable(broadcastIdA, invitation('hostA', broadcastB._id, broadcasterBId));
        if (!claimedA.matchedCount) throw new ConflictException('Broadcast already in a battle or invitation');
        const claimedB = await claimAvailable(broadcastIdB, invitation('hostB', broadcastA._id, broadcasterAId));
        if (!claimedB.matchedCount) throw new ConflictException('Broadcast already in a battle or invitation');

        await new this.pkBattleModel({
          _id: battleId,
          broadcastA: broadcastA._id,
          broadcastB: broadcastB._id,
          hostA: broadcasterAId,
          hostB: broadcasterBId,
          status: 'invited',
          invitedAt,
          inviteExpiresAt: expiresAt,
          durationSeconds: 0,
          scores: { hostA: 0, hostB: 0 },
          revision: 1,
          topGifters: [],
          inviteRequestId: requestId ?? undefined,
        }).save({ session });
      });
    } catch (error) {
      if (requestId) {
        const existing = await this.pkBattleModel.findOne({ hostA: userAId, inviteRequestId: requestId })
          .select('+inviteRequestId').exec();
        if (existing) {
          if (String(existing.broadcastA) !== broadcastIdA || String(existing.broadcastB) !== broadcastIdB) throw error;
          const [existingA, existingB] = await Promise.all([
            this.broadcastModel.findById(existing.broadcastA).populate('broadcaster', 'username displayName avatarUrl'),
            this.broadcastModel.findById(existing.broadcastB).populate('broadcaster', 'username displayName avatarUrl'),
          ]);
          if (existingA && existingB) return { broadcastA: existingA, broadcastB: existingB, battle: existing, idempotent: true };
        }
      }
      throw error;
    }

    const [updatedA, updatedB, battle] = await Promise.all([
      this.broadcastModel.findById(broadcastIdA).populate('broadcaster', 'username displayName avatarUrl'),
      this.broadcastModel.findById(broadcastIdB).populate('broadcaster', 'username displayName avatarUrl'),
      this.pkBattleModel.findById(battleId),
    ]);
    if (!updatedA || !updatedB || !battle) throw new ConflictException('PK invitation could not be loaded');
    return { broadcastA: updatedA, broadcastB: updatedB, battle };
  }

  async acceptPk(broadcastIdB: string, userBId: string, expectedBattleId?: string, requestId?: string) {
    this.validatePkRequestId(requestId);
    if (!Types.ObjectId.isValid(broadcastIdB)) {
      throw new BadRequestException('Invalid broadcast ID');
    }

    const broadcastB = await this.broadcastModel.findById(broadcastIdB).populate('broadcaster', 'username displayName avatarUrl');
    if (!broadcastB || !broadcastB.isLive) {
      throw new NotFoundException('Broadcast is not active');
    }

    const broadcasterBId = (broadcastB.broadcaster as any)._id?.toString() || broadcastB.broadcaster?.toString();
    if (broadcasterBId !== userBId) {
      throw new ForbiddenException('Only the broadcaster can accept a PK battle');
    }

    const activeBattleId = broadcastB.pk?.battleId?.toString();
    if (requestId && activeBattleId && broadcastB.pk?.status === 'active') {
      const accepted = await this.pkBattleModel.findOne({
        _id: activeBattleId,
        status: 'active',
        hostB: userBId,
        acceptRequestId: requestId,
      }).select('+acceptRequestId').exec();
      if (accepted) {
        const [activeA, activeB] = await Promise.all([
          this.broadcastModel.findById(accepted.broadcastA).populate('broadcaster', 'username displayName avatarUrl'),
          this.broadcastModel.findById(accepted.broadcastB).populate('broadcaster', 'username displayName avatarUrl'),
        ]);
        if (activeA && activeB) return {
          broadcastA: activeA,
          broadcastB: activeB,
          startedAt: accepted.startedAt,
          endsAt: accepted.endsAt,
          durationSeconds: accepted.durationSeconds,
          battle: accepted,
          idempotent: true,
        };
      }
    }

    if (broadcastB.pk?.status !== 'invited') {
      throw new ConflictException('No pending invitation to accept or already accepted');
    }

    const storedBattleId = broadcastB.pk.battleId?.toString();
    if ((storedBattleId && (!expectedBattleId || expectedBattleId !== storedBattleId)) ||
        (!storedBattleId && expectedBattleId)) {
      throw new ConflictException('PK invitation changed; refresh before responding');
    }
    const legacyInvite = !storedBattleId;
    const battleId = storedBattleId ?? new Types.ObjectId().toString();
    const battle = legacyInvite
      ? null
      : await this.pkBattleModel.findOne({ _id: battleId, status: 'invited' });
    if (!legacyInvite && (!battle || String(battle?.broadcastB) !== broadcastIdB || String(battle?.hostB) !== userBId)) {
      throw new ConflictException('PK invitation changed or expired');
    }

    const broadcastIdA = broadcastB.pk?.opponentBroadcastId?.toString();
    if (!broadcastIdA || !Types.ObjectId.isValid(broadcastIdA)) {
      throw new BadRequestException('No pending PK invitation found');
    }

    // Enforce invite expiry (BUG 5 Fix)
    const inviteExpiresAt = battle?.inviteExpiresAt ?? broadcastB.pk.inviteExpiresAt;
    const startedAt = new Date();
    if (!inviteExpiresAt || inviteExpiresAt.getTime() <= startedAt.getTime()) {
      throw new ConflictException('PK invitation has expired');
    }

    const broadcastA = await this.broadcastModel.findById(broadcastIdA).populate('broadcaster', 'username displayName avatarUrl');
    if (!broadcastA || !broadcastA.isLive) {
      throw new NotFoundException('Challenger broadcast is no longer active');
    }

    const broadcasterAId = (broadcastA.broadcaster as any)._id?.toString() || broadcastA.broadcaster?.toString();
    const matchesLegacyInvite = broadcastA.pk?.status === 'invited' && !broadcastA.pk.battleId &&
      broadcastA.pk.pkRole === 'hostA' && broadcastB.pk.pkRole === 'hostB' &&
      String(broadcastA.pk.opponentBroadcastId) === broadcastIdB &&
      String(broadcastB.pk.opponentBroadcastId) === broadcastIdA &&
      broadcastA.pk.inviteExpiresAt?.getTime() === inviteExpiresAt.getTime() &&
      broadcastB.pk.inviteExpiresAt?.getTime() === inviteExpiresAt.getTime();
    const matchesRecordedInvite = !!battle && String(battle.broadcastA) === broadcastIdA &&
      String(battle.hostA) === broadcasterAId && String(broadcastA.pk?.battleId) === battleId &&
      String(broadcastB.pk?.battleId) === battleId && broadcastA.pk?.revision === battle.revision &&
      broadcastB.pk?.revision === battle.revision;
    if (legacyInvite ? !matchesLegacyInvite : !matchesRecordedInvite) {
      throw new ConflictException('PK invitation changed or expired');
    }
    await this.assertPkHostsEligible(broadcasterAId, broadcasterBId);

    try {
      return await this.broadcastModel.db.transaction(async session => {
      await this.assertPkRollout(broadcasterAId, broadcasterBId, session);
      const rules = await this.loadPkRules(session);
      const endsAt = new Date(startedAt.getTime() + rules.durationSeconds * 1000);
      const financialPkId = [broadcastIdA, broadcastIdB, startedAt.getTime()].join(':');
      let activated: BroadcastPkBattle;
      let revision: number;
      if (legacyInvite) {
        revision = 2;
        activated = await new this.pkBattleModel({
          _id: battleId,
          broadcastA: broadcastA._id,
          broadcastB: broadcastB._id,
          hostA: broadcasterAId,
          hostB: broadcasterBId,
          status: 'active',
          invitedAt: new Date(inviteExpiresAt.getTime() - 30_000),
          inviteExpiresAt: null,
          startedAt,
          endsAt,
          durationSeconds: rules.durationSeconds,
          scores: { hostA: 0, hostB: 0 },
          revision,
          topGifters: [],
          financialPkId,
          rules,
          acceptRequestId: requestId ?? undefined,
        }).save({ session });
      } else {
        const activatedRound = await this.pkBattleModel.findOneAndUpdate({
          _id: battleId,
          status: 'invited',
          revision: battle!.revision,
          inviteExpiresAt: { $gt: startedAt },
        }, {
          $set: {
            status: 'active',
            startedAt,
            endsAt,
            durationSeconds: rules.durationSeconds,
            inviteExpiresAt: null,
            financialPkId,
            rules,
            ...(requestId ? { acceptRequestId: requestId } : {}),
          },
          $inc: { revision: 1 },
        }, { session, returnDocument: 'after', runValidators: true });
        if (!activatedRound) throw new ConflictException('PK invitation changed or expired');
        activated = activatedRound;
        revision = activatedRound.revision;
      }
      const activate = async (id: string, opponent: string, role: 'hostA' | 'hostB') => {
        const inviteFilter: any = {
          _id: id,
          isLive: true,
          status: 'live',
          'pk.status': 'invited',
          'pk.pkRole': role,
          'pk.opponentBroadcastId': opponent,
          'pk.inviteExpiresAt': { $eq: inviteExpiresAt, $gt: startedAt },
        };
        if (legacyInvite) inviteFilter['pk.battleId'] = null;
        else {
          inviteFilter['pk.battleId'] = battleId;
          inviteFilter['pk.revision'] = battle!.revision;
        }
        const live = await this.broadcastModel.findOneAndUpdate(inviteFilter, { $set: {
          'pk.status': 'active', 'pk.startedAt': startedAt, 'pk.endsAt': endsAt,
          'pk.durationSeconds': rules.durationSeconds, 'pk.inviteExpiresAt': null,
          'pk.scores': { hostA: 0, hostB: 0 }, 'pk.topGifters': [],
          'pk.revision': revision, 'pk.endedAt': null, 'pk.endReason': null,
        } }, { session, returnDocument: 'after', runValidators: true }).populate('broadcaster', 'username displayName avatarUrl');
        if (!live) throw new ConflictException('PK invitation changed or expired');
        return live;
      };
      const updatedA = await activate(broadcastIdA, broadcastIdB, 'hostA');
      const updatedB = await activate(broadcastIdB, broadcastIdA, 'hostB');
      return { broadcastA: updatedA, broadcastB: updatedB, startedAt, endsAt, durationSeconds: rules.durationSeconds, battle: activated, idempotent: false };
      }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
    } catch (error) {
      if (requestId) {
        const accepted = await this.pkBattleModel.findOne({
          _id: battleId,
          hostB: userBId,
          status: 'active',
          acceptRequestId: requestId,
        }).select('+acceptRequestId').exec();
        if (accepted) {
          const [activeA, activeB] = await Promise.all([
            this.broadcastModel.findById(accepted.broadcastA).populate('broadcaster', 'username displayName avatarUrl'),
            this.broadcastModel.findById(accepted.broadcastB).populate('broadcaster', 'username displayName avatarUrl'),
          ]);
          if (activeA && activeB) return {
            broadcastA: activeA,
            broadcastB: activeB,
            startedAt: accepted.startedAt,
            endsAt: accepted.endsAt,
            durationSeconds: accepted.durationSeconds,
            battle: accepted,
            idempotent: true,
          };
        }
      }
      throw error;
    }
  }

  async declinePk(broadcastIdB: string, userBId: string, expectedBattleId?: string, requestId?: string) {
    this.validatePkRequestId(requestId);
    if (!Types.ObjectId.isValid(broadcastIdB)) {
      throw new BadRequestException('Invalid broadcast ID');
    }

    const broadcastB = await this.broadcastModel.findById(broadcastIdB);
    if (!broadcastB) return null;

    // Authorization: only the broadcaster can decline (BUG 6)
    const broadcasterBId =
      (broadcastB.broadcaster as any)?._id?.toString() ||
      broadcastB.broadcaster?.toString();

    if (broadcasterBId !== userBId) {
      throw new ForbiddenException('Only the broadcaster can decline a PK battle');
    }

    if (requestId && expectedBattleId) {
      const prior = await this.pkBattleModel.findOne({
        _id: expectedBattleId,
        hostB: userBId,
        status: 'declined',
        declineRequestId: requestId,
      }).select('+declineRequestId').exec();
      if (prior) return {
        broadcastIdB,
        opponentBroadcastId: prior.broadcastA.toString(),
        opponentBroadcasterId: prior.hostA.toString(),
        invitedBroadcasterId: prior.hostB.toString(),
        battleId: prior._id.toString(),
        revision: prior.revision,
        serverTime: prior.endedAt,
        status: 'declined',
        idempotent: true,
      };
    }

    // Status guard: only the current pending invitation can be declined.
    if (broadcastB.pk?.status !== 'invited') {
      throw new BadRequestException('No pending invitation to decline');
    }

    const opponentBroadcastId = broadcastB.pk?.opponentBroadcastId?.toString();
    const opponentBroadcasterId = broadcastB.pk?.opponentUserId?.toString();
    const battleId = broadcastB.pk?.battleId?.toString();
    if (!opponentBroadcastId) throw new ConflictException('PK invitation changed');
    if ((battleId && expectedBattleId !== battleId) || (!battleId && expectedBattleId)) {
      throw new ConflictException('PK invitation changed; refresh before responding');
    }

    if (!battleId) {
      const serverTime = new Date();
      if (!broadcastB.pk?.inviteExpiresAt || broadcastB.pk.inviteExpiresAt.getTime() <= serverTime.getTime()) {
        throw new ConflictException('PK invitation changed or expired');
      }
      const legacyRevision = (broadcastB.pk.revision ?? 0) + 1;
      await this.broadcastModel.db.transaction(async session => {
        const cleared = await this.broadcastModel.updateMany({
          'pk.status': 'invited',
          'pk.inviteExpiresAt': broadcastB.pk.inviteExpiresAt,
          $and: [
            { $or: [
              { _id: broadcastIdB, 'pk.opponentBroadcastId': opponentBroadcastId },
              { _id: opponentBroadcastId, 'pk.opponentBroadcastId': broadcastIdB },
            ] },
            { $or: [{ 'pk.battleId': null }, { 'pk.battleId': { $exists: false } }] },
          ],
        }, { $set: {
          'pk.status': 'idle', 'pk.pkRole': null, 'pk.opponentBroadcastId': null,
          'pk.opponentUserId': null, 'pk.inviteExpiresAt': null, 'pk.startedAt': null,
          'pk.endsAt': null, 'pk.scores': { hostA: 0, hostB: 0 },
          'pk.winnerId': null, 'pk.result': null, 'pk.endReason': 'declined', 'pk.endedAt': serverTime,
          'pk.revision': legacyRevision,
        } }, { session });
        if (cleared.matchedCount !== 2) throw new ConflictException('PK invitation changed');
      });
      const opponent = await this.broadcastModel.findById(opponentBroadcastId).select('broadcaster').lean();
      return { broadcastIdB, opponentBroadcastId, opponentBroadcasterId,
        invitedBroadcasterId: broadcasterBId, inviterBroadcasterId: String(opponent?.broadcaster ?? ''),
        battleId: null, revision: legacyRevision, serverTime, status: 'declined', idempotent: false };
    }

    let result: BroadcastPkBattle;
    try {
      result = await this.broadcastModel.db.transaction(async session => {
      const battle = await this.pkBattleModel.findOneAndUpdate({
        _id: battleId,
        status: 'invited',
        revision: broadcastB.pk.revision,
        inviteExpiresAt: { $gt: new Date() },
      }, {
        $set: { status: 'declined', endReason: 'declined', endedAt: new Date(), inviteExpiresAt: null,
          ...(requestId ? { declineRequestId: requestId } : {}) },
        $inc: { revision: 1 },
      }, { session, returnDocument: 'after' });
      if (!battle) throw new ConflictException('PK invitation changed or expired');
      const cleared = await this.broadcastModel.updateMany({
        'pk.status': 'invited',
        'pk.battleId': battleId,
        'pk.revision': battle.revision - 1,
          'pk.inviteExpiresAt': battle.inviteExpiresAt,
        $or: [
          { _id: broadcastIdB, 'pk.pkRole': 'hostB', 'pk.opponentBroadcastId': opponentBroadcastId },
          { _id: opponentBroadcastId, 'pk.pkRole': 'hostA', 'pk.opponentBroadcastId': broadcastIdB },
        ],
      }, { $set: {
        'pk.status': 'idle', 'pk.pkRole': null, 'pk.battleId': null,
        'pk.opponentBroadcastId': null, 'pk.opponentUserId': null,
        'pk.inviteExpiresAt': null, 'pk.startedAt': null, 'pk.endsAt': null,
        'pk.scores': { hostA: 0, hostB: 0 }, 'pk.winnerId': null, 'pk.result': null,
        'pk.endedAt': battle.endedAt, 'pk.endReason': 'declined', 'pk.revision': battle.revision,
      } }, { session });
      if (cleared.matchedCount !== 2) throw new ConflictException('PK invitation changed');
        return battle;
      });
    } catch (error) {
      if (requestId && battleId) {
        const prior = await this.pkBattleModel.findOne({
          _id: battleId,
          hostB: userBId,
          status: 'declined',
          declineRequestId: requestId,
        }).select('+declineRequestId').exec();
        if (prior) return {
          broadcastIdB,
          opponentBroadcastId: prior.broadcastA.toString(),
          opponentBroadcasterId: prior.hostA.toString(),
          invitedBroadcasterId: prior.hostB.toString(),
          inviterBroadcasterId: prior.hostA.toString(),
          battleId: prior._id.toString(),
          revision: prior.revision,
          serverTime: prior.endedAt,
          status: 'declined',
          idempotent: true,
        };
      }
      throw error;
    }
    return {
      broadcastIdB,
      opponentBroadcastId,
      opponentBroadcasterId,
      invitedBroadcasterId: result.hostB.toString(),
      inviterBroadcasterId: result.hostA.toString(),
      battleId,
      revision: result.revision,
      serverTime: result.endedAt,
      status: 'declined',
      idempotent: false,
    };
  }

  async cancelPkInvite(broadcastIdA: string, userAId: string, expectedBattleId?: string, requestId?: string) {
    this.validatePkRequestId(requestId);
    if (!Types.ObjectId.isValid(broadcastIdA)) throw new BadRequestException('Invalid broadcast ID');
    const broadcastA = await this.broadcastModel.findById(broadcastIdA).populate('broadcaster', 'username displayName avatarUrl');
    if (!broadcastA) throw new NotFoundException('Broadcast not found');
    const broadcasterAId = (broadcastA.broadcaster as any)?._id?.toString() || broadcastA.broadcaster?.toString();
    if (broadcasterAId !== userAId) throw new ForbiddenException('Only the challenger can cancel this invitation');
    if (broadcastA.pk?.status !== 'invited' || broadcastA.pk.pkRole !== 'hostA') {
      if (requestId && expectedBattleId) {
        const prior = await this.pkBattleModel.findOne({
          _id: expectedBattleId,
          hostA: userAId,
          status: 'cancelled',
          cancelRequestId: requestId,
        }).select('+cancelRequestId').exec();
        if (prior) return {
          status: 'cancelled', broadcastA: prior.broadcastA.toString(), broadcastB: prior.broadcastB.toString(),
          hostA: prior.hostA.toString(), hostB: prior.hostB.toString(), battleId: prior._id.toString(),
          revision: prior.revision, serverTime: prior.endedAt, idempotent: true,
        };
      }
      throw new ConflictException('No outgoing PK invitation to cancel');
    }
    const broadcastIdB = broadcastA.pk.opponentBroadcastId?.toString();
    if (!broadcastIdB || !Types.ObjectId.isValid(broadcastIdB)) throw new ConflictException('PK invitation changed');
    const battleId = broadcastA.pk.battleId?.toString();
    if ((battleId && expectedBattleId !== battleId) || (!battleId && expectedBattleId)) {
      throw new ConflictException('PK invitation changed; refresh before cancelling');
    }
    const broadcastB = await this.broadcastModel.findById(broadcastIdB).populate('broadcaster', 'username displayName avatarUrl');
    if (!broadcastB || broadcastB.pk?.status !== 'invited' || String(broadcastB.pk.opponentBroadcastId) !== broadcastIdA) {
      throw new ConflictException('PK invitation changed');
    }
    const hostBId = (broadcastB.broadcaster as any)?._id?.toString() || broadcastB.broadcaster?.toString();
    const serverTime = new Date();
    const expiresAt = broadcastA.pk.inviteExpiresAt;
    if (!expiresAt || expiresAt.getTime() <= serverTime.getTime()) {
      await this.expirePendingPkInvitations();
      throw new ConflictException('PK invitation has expired');
    }

    if (!battleId) {
      const revision = Math.max(broadcastA.pk.revision ?? 0, broadcastB.pk.revision ?? 0) + 1;
      await this.broadcastModel.db.transaction(async session => {
        const cleared = await this.broadcastModel.updateMany({
          'pk.status': 'invited',
          'pk.inviteExpiresAt': expiresAt,
          $and: [
            { $or: [
              { _id: broadcastIdA, 'pk.pkRole': 'hostA', 'pk.opponentBroadcastId': broadcastIdB },
              { _id: broadcastIdB, 'pk.pkRole': 'hostB', 'pk.opponentBroadcastId': broadcastIdA },
            ] },
            { $or: [{ 'pk.battleId': null }, { 'pk.battleId': { $exists: false } }] },
          ],
        }, { $set: {
          'pk.status': 'idle', 'pk.pkRole': null, 'pk.battleId': null,
          'pk.opponentBroadcastId': null, 'pk.opponentUserId': null,
          'pk.inviteExpiresAt': null, 'pk.startedAt': null, 'pk.endsAt': null,
          'pk.scores': { hostA: 0, hostB: 0 }, 'pk.winnerId': null, 'pk.result': null,
          'pk.endedAt': serverTime, 'pk.endReason': 'cancelled', 'pk.revision': revision,
        } }, { session });
        if (cleared.matchedCount !== 2) throw new ConflictException('PK invitation changed');
      });
      return {
        status: 'cancelled', broadcastA: broadcastIdA, broadcastB: broadcastIdB,
        hostA: broadcasterAId, hostB: hostBId, battleId: null, revision, serverTime, idempotent: false,
      };
    }

    let cancelled: BroadcastPkBattle;
    try {
      cancelled = await this.broadcastModel.db.transaction(async session => {
      const closed = await this.pkBattleModel.findOneAndUpdate({
        _id: battleId,
        hostA: userAId,
        status: 'invited',
        revision: broadcastA.pk.revision,
        inviteExpiresAt: { $gt: serverTime },
      }, {
        $set: { status: 'cancelled', endReason: 'cancelled', endedAt: serverTime, inviteExpiresAt: null,
          ...(requestId ? { cancelRequestId: requestId } : {}) },
        $inc: { revision: 1 },
      }, { session, returnDocument: 'after' });
      if (!closed) throw new ConflictException('PK invitation changed or expired');
      const cleared = await this.broadcastModel.updateMany({
        _id: { $in: [broadcastIdA, broadcastIdB] },
        'pk.status': 'invited',
        'pk.battleId': closed._id,
        'pk.revision': closed.revision - 1,
      }, { $set: {
        'pk.status': 'idle', 'pk.pkRole': null, 'pk.battleId': null,
        'pk.opponentBroadcastId': null, 'pk.opponentUserId': null,
        'pk.inviteExpiresAt': null, 'pk.startedAt': null, 'pk.endsAt': null,
        'pk.scores': { hostA: 0, hostB: 0 }, 'pk.winnerId': null, 'pk.result': null,
        'pk.endedAt': closed.endedAt, 'pk.endReason': 'cancelled', 'pk.revision': closed.revision,
      } }, { session });
      if (cleared.matchedCount !== 2) throw new ConflictException('PK invitation changed');
        return closed;
      });
    } catch (error) {
      if (requestId) {
        const prior = await this.pkBattleModel.findOne({
          _id: battleId,
          hostA: userAId,
          status: 'cancelled',
          cancelRequestId: requestId,
        }).select('+cancelRequestId').exec();
        if (prior) return {
          status: 'cancelled', broadcastA: prior.broadcastA.toString(), broadcastB: prior.broadcastB.toString(),
          hostA: prior.hostA.toString(), hostB: prior.hostB.toString(), battleId: prior._id.toString(),
          revision: prior.revision, serverTime: prior.endedAt, idempotent: true,
        };
      }
      throw error;
    }
    return {
      status: 'cancelled', broadcastA: broadcastIdA, broadcastB: broadcastIdB,
      hostA: broadcasterAId, hostB: hostBId, battleId: cancelled._id.toString(),
      revision: cancelled.revision, serverTime: cancelled.endedAt, idempotent: false,
    };
  }

  async endPk(
    broadcastIdA: string,
    broadcastIdB: string,
    reason: string = 'time_up',
    expectedStart?: Date | null,
    expectedBattleId?: string,
    endedBy?: string,
    requestId?: string,
    initiatorType?: 'user' | 'admin' | 'system',
  ) {
    this.validatePkRequestId(requestId);
    if (!Types.ObjectId.isValid(broadcastIdA) || !Types.ObjectId.isValid(broadcastIdB)) {
      throw new BadRequestException('Invalid broadcast ID');
    }

    if (requestId && endedBy && Types.ObjectId.isValid(endedBy)) {
      const prior = await this.pkBattleModel.findOne({ endedBy, endRequestId: requestId, status: 'ended' })
        .select('+endRequestId');
      if (prior) return { battleId: String(prior._id), revision: prior.revision, idempotent: true };
    }

    // The first request freezes scoring. Gifts and refunds also write this round,
    // so MongoDB orders them against this update before settlement reads scores.
    const intentFilter: any = {
      broadcastA: broadcastIdA, broadcastB: broadcastIdB, status: 'active',
    };
    if (expectedBattleId) {
      if (!Types.ObjectId.isValid(expectedBattleId)) throw new BadRequestException('Invalid PK battle ID');
      intentFilter._id = expectedBattleId;
    }
    if (expectedStart) intentFilter.startedAt = expectedStart;
    const existing = await this.pkBattleModel.findOne(intentFilter).select('+settlementRequestedAt +settlementReason +endRequestId');
    if (existing) {
      if (!existing.settlementRequestedAt) {
        const requestFilter: any = { ...intentFilter, _id: existing._id, settlementRequestedAt: null };
        if (reason === 'time_up') requestFilter.endsAt = { $lte: new Date() };
        const requested = await this.pkBattleModel.findOneAndUpdate(requestFilter, { $set: {
          settlementRequestedAt: new Date(), settlementReason: reason,
          endedBy: endedBy && Types.ObjectId.isValid(endedBy) ? endedBy : null,
          endedByType: initiatorType ?? (reason === 'admin_forced' ? 'admin' : endedBy ? 'user' : 'system'),
          endRequestId: requestId ?? null, rewardStatus: 'pending',
        } }, { returnDocument: 'after' }).select('+settlementRequestedAt +settlementReason +endRequestId');
        if (!requested) {
          const concurrent = await this.pkBattleModel.findOne(intentFilter).select('+settlementRequestedAt +settlementReason +endRequestId');
          if (!concurrent?.settlementRequestedAt) return null;
          reason = concurrent.settlementReason || reason;
          endedBy = concurrent.endedBy ? String(concurrent.endedBy) : undefined;
          requestId = concurrent.endRequestId ?? undefined;
        } else {
          reason = requested.settlementReason || reason;
          endedBy = requested.endedBy ? String(requested.endedBy) : undefined;
          requestId = requested.endRequestId ?? undefined;
        }
      } else {
        reason = existing.settlementReason || reason;
        endedBy = existing.endedBy ? String(existing.endedBy) : undefined;
        requestId = existing.endRequestId ?? undefined;
      }
    } else if (expectedBattleId) {
      return null;
    }

    const db = this.broadcastModel.db;
    const settled = await db.transaction(async session => {
      const load = (id: string) => this.broadcastModel.findById(id).session(session)
        .populate('broadcaster', 'username displayName avatarUrl');
      const broadcastA = await load(broadcastIdA);
      const broadcastB = await load(broadcastIdB);
      if (!broadcastA || !broadcastB) return null;
      const a = broadcastA.pk;
      const b = broadcastB.pk;
      const battleId = a?.battleId?.toString();
      const storedRound = battleId
        ? await this.pkBattleModel.findById(battleId).select('+financialPkId +endRequestId +settlementRequestedAt').session(session)
        : null;
      if (requestId && storedRound?.status === 'ended' && storedRound.endRequestId === requestId &&
          String(storedRound.endedBy ?? '') === String(endedBy ?? '')) {
        return {
          battleId: storedRound._id.toString(),
          revision: storedRound.revision,
          serverTime: storedRound.endedAt,
          broadcastIdA,
          broadcastIdB,
          scores: storedRound.scores,
          winnerId: storedRound.winnerId?.toString() ?? null,
          result: storedRound.result,
          reason: storedRound.endReason,
          endReason: storedRound.endReason,
          endedAt: storedRound.endedAt,
          hostAUser: broadcastA.broadcaster,
          hostBUser: broadcastB.broadcaster,
          bonusDiamonds: 0,
          streakMilestone: null,
          winnerNewStreak: null,
          topGifters: storedRound.topGifters ?? [],
          rewardStatus: storedRound.rewardStatus,
          rewardRoundKey: null,
          creditedUsers: [],
          idempotent: true,
        };
      }
      const round = storedRound?.status === 'active' ? storedRound : null;
      if ((round && !round.settlementRequestedAt) || a?.status !== 'active' || b?.status !== 'active' ||
          a.pkRole !== 'hostA' || b.pkRole !== 'hostB' ||
          String(a.opponentBroadcastId) !== broadcastIdB || String(b.opponentBroadcastId) !== broadcastIdA ||
          (battleId && (String(b.battleId) !== battleId || String(round?.broadcastA) !== broadcastIdA ||
            String(round?.broadcastB) !== broadcastIdB || round?.revision !== a.revision || round?.revision !== b.revision)) ||
          (!battleId && b.battleId) || (expectedBattleId && battleId !== expectedBattleId) ||
          !a.startedAt || a.startedAt.getTime() !== b.startedAt?.getTime() ||
          (expectedStart && a.startedAt.getTime() !== expectedStart.getTime()) ||
          (reason === 'time_up' && (!a.endsAt || a.endsAt.getTime() > Date.now()))) return null;
      const roundScores = round?.scores ?? a.scores;
      const roundGifters = round?.topGifters ?? a.topGifters;
      if (a.scores.hostA !== b.scores.hostA || a.scores.hostB !== b.scores.hostB ||
          (round && (round.scores.hostA !== a.scores.hostA || round.scores.hostB !== a.scores.hostB))) {
        throw new ConflictException('PK scores disagree. Settlement paused.');
      }
      const pkId = round?.financialPkId || [broadcastIdA, broadcastIdB, a.startedAt.getTime()].join(':');
      const users = db.model<User>(User.name);
      const entitlements = db.model<PkRewardEntitlement>(PkRewardEntitlement.name);
      let entitlementCount = 0;
      const recordReward = async (beneficiary: string, kind: PkRewardEntitlement['kind'], amount?: number, badge?: string) => {
        const paid = kind === 'win_streak';
        await new entitlements({
          roundKey: round ? String(round._id) : pkId, battleId: round?._id ?? null,
          financialPkId: pkId, beneficiary, kind, amount: amount ?? null, badge: badge ?? null,
          label: kind === 'streak_badge' ? streakRewards.find(m => m.badge === badge)?.label ?? null : null,
          status: paid ? 'paid' : 'pending', paidAt: paid ? new Date() : null,
        }).save({ session });
        if (!paid) entitlementCount++;
      };
      const { hostA: scoreA, hostB: scoreB } = roundScores;
      if (![scoreA, scoreB].every(score => Number.isSafeInteger(score) && score >= 0)) {
        throw new ConflictException('Invalid PK scores');
      }

      const userA = broadcastA.broadcaster as any;
      const userB = broadcastB.broadcaster as any;
      if (!userA?._id || !userB?._id) throw new BadRequestException('PK host unavailable');
      const userAId = userA._id.toString();
      const userBId = userB._id.toString();

      let winnerId: string | null = null;
      let loserId: string | null = null;
      let winnerScore = 0;
      let result: 'hostA' | 'hostB' | 'draw' = 'draw';

      if (scoreA > scoreB) {
        winnerId = userAId;
        loserId = userBId;
        winnerScore = scoreA;
        result = 'hostA';
      } else if (scoreB > scoreA) {
        winnerId = userBId;
        loserId = userAId;
        winnerScore = scoreB;
        result = 'hostB';
      }

      // New rounds use the rules snapshot from their start. Legacy active rounds
      // keep their original settlement path until they have ended.
      const rules = round?.rules ?? await this.loadPkRules(session);
      const { victoryBonusPercent, mvpXpBonus, streakRewards } = rules;
      if (!Number.isFinite(victoryBonusPercent) || victoryBonusPercent < 0 ||
          !Number.isSafeInteger(mvpXpBonus) || mvpXpBonus < 0 || !Array.isArray(streakRewards)) {
        throw new BadRequestException('Invalid PK reward settings');
      }

      let bonusDiamonds = 0;
      let streakMilestone: any = null;
      let winnerNewStreak = 0;

      if (winnerId && loserId) {
        const winner = await users.findByIdAndUpdate(winnerId, {
          $inc: { pkWins: 1, pkWinStreak: 1 }, $set: { pkLastBattleAt: new Date() },
        }, { session, returnDocument: 'after' });
        if (!winner) throw new BadRequestException('Winner unavailable');
        winnerNewStreak = winner.pkWinStreak;
        await recordReward(winnerId, 'win_streak', winnerNewStreak);
        await users.updateOne({ _id: winnerId }, { $max: { pkBestStreak: winnerNewStreak } }, { session });
        await users.updateOne({ _id: loserId }, {
          $inc: { pkLosses: 1 }, $set: { pkWinStreak: 0, pkLastBattleAt: new Date() },
        }, { session });
        if (victoryBonusPercent > 0) {
          bonusDiamonds = Math.floor(winnerScore * victoryBonusPercent / 100);
          if (bonusDiamonds > 0) {
            await recordReward(winnerId, 'victory_diamonds', bonusDiamonds);
          }
        }
        const milestone = streakRewards.find(m => m.streak === winnerNewStreak);
        if (milestone) {
          streakMilestone = milestone;
          if (milestone.diamonds > 0) {
            await recordReward(winnerId, 'streak_diamonds', milestone.diamonds);
          }
          if (milestone.xp > 0) {
            await recordReward(winnerId, 'streak_xp', milestone.xp);
          }
          if (milestone.badge) {
            await recordReward(winnerId, 'streak_badge', undefined, milestone.badge);
          }
        }
      } else {
        await users.updateMany({ _id: { $in: [userAId, userBId] } }, {
          $inc: { pkDraws: 1 }, $set: { pkWinStreak: 0, pkLastBattleAt: new Date() },
        }, { session });
      }

      const giftersToProcess = (roundGifters ?? []).slice().sort((a, b) =>
        b.totalCoins - a.totalCoins || (String(a.userId) < String(b.userId) ? -1 : String(a.userId) > String(b.userId) ? 1 : 0));
      const formattedTopGifters: any[] = [];
      if (Array.isArray(giftersToProcess)) {
        for (const g of giftersToProcess) {
          if (g && (g.userId || g.username)) {
            formattedTopGifters.push({
              userId: g.userId,
              username: g.username || '',
              displayName: g.displayName || g.username || 'Fan',
              avatarUrl: g.avatarUrl || '',
              totalCoins: g.totalCoins || 0,
              side: g.side,
            });
          }
        }
      }

      // Retain the top three contributors per side in the published result.
      const topGifters = (['hostA', 'hostB'] as const).flatMap(side =>
        formattedTopGifters.filter(g => g.side === side).slice(0, 3));
      if (mvpXpBonus > 0) {
        const mvpRewards = new Map<string, number>();
        for (const side of ['hostA', 'hostB']) {
          const top = topGifters.find(g => g.side === side);
          if (top?.userId && Types.ObjectId.isValid(top.userId)) {
            const id = String(top.userId);
            mvpRewards.set(id, (mvpRewards.get(id) ?? 0) + mvpXpBonus);
          }
        }
        for (const [id, amount] of mvpRewards) {
          await recordReward(id, 'mvp_xp', amount);
        }
      }

      const settledAt = new Date();
      const endedAt = reason === 'time_up' && round?.endsAt ? round.endsAt : round?.settlementRequestedAt ?? settledAt;
      const rewardStatus = entitlementCount ? 'pending' : winnerId ? 'paid' : 'not_applicable';
      const nextRevision = round ? round.revision + 1 : (a.revision ?? 0) + 1;
      if (round) {
        const closedRound = await this.pkBattleModel.updateOne({
          _id: round._id,
          status: 'active',
          settlementRequestedAt: { $ne: null },
          revision: round.revision,
          'scores.hostA': scoreA,
          'scores.hostB': scoreB,
        }, { $set: {
          status: 'ended',
          winnerId,
          result,
          endedAt,
          settledAt,
          endReason: reason,
          endedBy: endedBy && Types.ObjectId.isValid(endedBy) ? endedBy : null,
          topGifters,
          rewardStatus,
          ...(requestId ? { endRequestId: requestId } : {}),
        }, $inc: { revision: 1 } }, { session });
        if (closedRound.modifiedCount !== 1) throw new ConflictException('PK settlement changed');
      }

      const endUpdate = {
        'pk.status': 'ended',
        'pk.winnerId': winnerId,
        'pk.result': result,
        'pk.endsAt': endedAt,
        'pk.endedAt': endedAt,
        'pk.endReason': reason,
        'pk.revision': nextRevision,
        'pk.topGifters': topGifters,
      };

      const closeFilter: any = {
        _id: { $in: [broadcastIdA, broadcastIdB] },
        'pk.status': 'active',
        'pk.startedAt': a.startedAt,
      };
      if (round) {
        closeFilter['pk.battleId'] = round._id;
        closeFilter['pk.revision'] = round.revision;
      }
      const closed = await this.broadcastModel.updateMany(closeFilter, { $set: endUpdate }, { session });
      if (closed.modifiedCount !== 2) throw new ConflictException('PK settlement changed');
      return {
        battleId: round?._id?.toString() ?? null,
        revision: nextRevision,
        serverTime: settledAt,
        broadcastIdA,
        broadcastIdB,
        scores: { hostA: scoreA, hostB: scoreB },
        winnerId: winnerId ? winnerId.toString() : null,
        result,
        reason,
        endReason: reason,
        endedAt,
        endedBy: endedBy ?? null,
        endedByType: round?.endedByType ?? initiatorType ?? (endedBy ? 'user' : 'system'),
        hostAUser: userA,
        hostBUser: userB,
        bonusDiamonds,
        streakMilestone,
        winnerNewStreak,
        topGifters,
        rewardStatus,
        rewardRoundKey: round ? String(round._id) : pkId,
        creditedUsers: [],
        idempotent: false,
      };

    }).catch(async error => {
      if (expectedBattleId) {
        await this.pkBattleModel.updateOne({ _id: expectedBattleId, status: 'active', settlementRequestedAt: { $ne: null } },
          { $set: { settlementFailureCode: error instanceof ConflictException ? 'state_conflict' : 'settlement_error' } })
          .catch(() => {});
      }
      throw error;
    });
    if (!settled) return null;
    const { creditedUsers, rewardRoundKey, ...endResult } = settled;
    if (!endResult.idempotent && this.onPkEnded) {
      try {
        this.onPkEnded(endResult, creditedUsers);
      } catch (cbErr) {
        this.logger.error(`Error in onPkEnded callback: ${cbErr.message}`);
      }
    }

    if (!endResult.idempotent && endResult.rewardStatus === 'pending' && rewardRoundKey) {
      try {
        await this.payPkRewards(rewardRoundKey);
      } catch (err) {
        this.logger.error(`Could not start PK reward payment: ${err.message}`);
      }
    }

    return endResult;
  }

  async getActivePkBroadcasts() {
    return this.broadcastModel
      .find({
        isLive: true,
        'pk.status': 'active',
      })
      .populate('broadcaster', 'username displayName avatarUrl')
      .populate('pk.opponentUserId', 'username displayName avatarUrl')
      .populate('pk.opponentBroadcastId', 'title channelName thumbnailUrl isLive')
      .exec();
  }

  async getPkHistory(page = 1, limit = 20) {
    const safePage = Number.isSafeInteger(page) && page > 0 ? page : 1;
    const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 50) : 20;
    const filter: any = { status: { $in: ['ended', 'declined', 'expired', 'cancelled'] } };
    const [data, total] = await Promise.all([
      this.pkBattleModel.find(filter)
        .select('broadcastA broadcastB hostA hostB status invitedAt startedAt endsAt endedAt settledAt durationSeconds scores winnerId result endReason endedBy endedByType revision topGifters rewardStatus')
        .sort({ endedAt: -1, _id: -1 })
        .skip((safePage - 1) * safeLimit)
        .limit(safeLimit)
        .populate('hostA', 'username displayName avatarUrl')
        .populate('hostB', 'username displayName avatarUrl')
        .populate('broadcastA', 'title channelName thumbnailUrl')
        .populate('broadcastB', 'title channelName thumbnailUrl')
        .exec(),
      this.pkBattleModel.countDocuments(filter).exec(),
    ]);
    return { data, total, page: safePage, limit: safeLimit, hasMore: safePage * safeLimit < total };
  }

  async getPkBattleHistory(battleId: string) {
    if (!Types.ObjectId.isValid(battleId)) throw new BadRequestException('Invalid PK battle ID');
    const battle = await this.pkBattleModel.findOne({
      _id: battleId,
      status: { $in: ['ended', 'declined', 'expired', 'cancelled'] },
    })
      .select('broadcastA broadcastB hostA hostB status invitedAt startedAt endsAt endedAt settledAt durationSeconds scores winnerId result endReason endedBy endedByType revision topGifters rewardStatus')
      .populate('hostA', 'username displayName avatarUrl')
      .populate('hostB', 'username displayName avatarUrl')
      .populate('broadcastA', 'title channelName thumbnailUrl')
      .populate('broadcastB', 'title channelName thumbnailUrl')
      .exec();
    if (!battle) throw new NotFoundException('PK battle history not found');
    return battle;
  }

  async getPkStatus(broadcastId: string) {
    if (!Types.ObjectId.isValid(broadcastId)) {
      throw new BadRequestException('Invalid broadcast ID');
    }
    const broadcast = await this.broadcastModel
      .findById(broadcastId)
      .populate('broadcaster', 'username displayName avatarUrl')
      .populate('pk.opponentUserId', 'username displayName avatarUrl')
      .populate('pk.opponentBroadcastId', 'title channelName thumbnailUrl isLive')
      .exec();

    if (!broadcast) throw new NotFoundException('Broadcast not found');
    const battleId = broadcast.pk?.battleId?.toString();
    const round = battleId
      ? await this.pkBattleModel.findById(battleId)
        .select('-financialPkId -rules')
        .populate('hostA', 'username displayName avatarUrl')
        .populate('hostB', 'username displayName avatarUrl')
        .exec()
      : null;
    if (round) {
      const hostConnections = await this.broadcastModel.find({ _id: { $in: [round.broadcastA, round.broadcastB] } })
        .select('_id status disconnectedAt').lean();
      const currentIsHostA = String(round.broadcastA) === broadcastId;
      const currentPk: any = { ...broadcast.pk };
      Object.assign(currentPk, {
        status: ['invited', 'active', 'ended'].includes(round.status) ? round.status : 'idle',
        battleId: round._id,
        revision: round.revision,
        pkRole: currentIsHostA ? 'hostA' : 'hostB',
        opponentBroadcastId: currentIsHostA ? round.broadcastB : round.broadcastA,
        opponentUserId: currentIsHostA ? round.hostB : round.hostA,
        startedAt: round.startedAt,
        endsAt: round.endsAt,
        endedAt: round.endedAt,
        endReason: round.endReason,
        durationSeconds: round.durationSeconds,
        scores: round.scores,
        winnerId: round.winnerId,
        result: round.result,
        inviteExpiresAt: round.inviteExpiresAt,
        topGifters: round.topGifters,
      });
      return {
        broadcastId: broadcast._id,
        broadcast: {
          _id: broadcast._id,
          title: broadcast.title,
          category: broadcast.category,
          channelName: broadcast.channelName,
          thumbnailUrl: broadcast.thumbnailUrl,
          isLive: broadcast.isLive,
          broadcaster: broadcast.broadcaster,
        },
        pk: currentPk,
        battle: round,
        hostConnections: hostConnections.map(host => ({ broadcastId: String(host._id), status: host.status,
          reconnectDeadline: host.status === 'disconnected' && host.disconnectedAt
            ? new Date(host.disconnectedAt.getTime() + 180000) : null })),
        serverTime: new Date(),
      };
    }
    return {
      broadcastId: broadcast._id,
      broadcast: {
        _id: broadcast._id,
        title: broadcast.title,
        category: broadcast.category,
        channelName: broadcast.channelName,
        thumbnailUrl: broadcast.thumbnailUrl,
        isLive: broadcast.isLive,
        broadcaster: broadcast.broadcaster,
      },
      pk: broadcast.pk,
      battle: null,
      serverTime: new Date(),
    };
  }
}
