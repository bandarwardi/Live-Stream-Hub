import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { createHash } from 'crypto';
import { AdminRole } from '../admins/schemas/admin.schema';
import { Setting } from '../settings/schemas/setting.schema';
import { SettingsService } from '../settings/settings.service';
import { Transaction } from '../transactions/schemas/transaction.schema';
import { User } from '../users/schemas/user.schema';
import { Broadcast } from './schemas/broadcast.schema';
import { BroadcastPkBattle } from './schemas/pk-battle.schema';
import { PkRewardEntitlement } from './schemas/pk-reward-entitlement.schema';
import { PkAdminAudit, PkClientMetric, PkMetricAccess, PK_CLIENT_EVENTS, PkClientEvent } from './schemas/pk-admin-audit.schema';
import { BroadcastsService } from './broadcasts.service';
import { validateVideoPkRules, VideoPkRules } from './pk-rules';
import { PK_VIDEO_ROLLOUT_KEY, PkRolloutPolicy, readPkRollout, validatePkRollout } from './pk-rollout';

type Actor = { userId: string; role: string; isAdmin?: boolean };
type ActionInput = { actionId: string; reason: string };

@Injectable()
export class PkAdminService {
  private discrepancyCache?: { until: number; value: Promise<{ rows: any[]; checkedAt: Date; truncated: boolean }> };
  private lastReconciliationAt?: Date;
  constructor(
    @InjectModel(BroadcastPkBattle.name) private readonly battles: Model<BroadcastPkBattle>,
    @InjectModel(PkAdminAudit.name) private readonly audits: Model<PkAdminAudit>,
    @InjectModel(PkClientMetric.name) private readonly metrics: Model<PkClientMetric>,
    private readonly settings: SettingsService,
    private readonly broadcasts: BroadcastsService,
  ) {}

  private operator(actor: Actor, superOnly = false) {
    if (!actor?.isAdmin || !Types.ObjectId.isValid(actor.userId) ||
      !(superOnly ? [AdminRole.SUPER_ADMIN] : [AdminRole.SUPER_ADMIN, AdminRole.MODERATOR]).includes(actor.role as AdminRole)) {
      throw new ForbiddenException('Insufficient video PK permissions');
    }
  }

  private actionInput(input: ActionInput) {
    if (!input || typeof input.actionId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(input.actionId) ||
      typeof input.reason !== 'string' || input.reason.trim().length < 5 || input.reason.trim().length > 500) {
      throw new BadRequestException('An action ID and a reason of 5–500 characters are required');
    }
    return { actionId: input.actionId, reason: input.reason.trim() };
  }

  private id(value: string) {
    if (typeof value !== 'string' || !/^[a-f0-9]{24}$/i.test(value)) throw new BadRequestException('Invalid ID');
    return value.toLowerCase();
  }

  async actionStatus(actor: Actor, actionId: string) {
    if (!/^[a-zA-Z0-9_-]{8,100}$/.test(actionId)) throw new BadRequestException('Invalid action ID');
    if (!actor?.isAdmin || !Types.ObjectId.isValid(actor.userId)) throw new ForbiddenException();
    const audit = await this.audits.findOne({ actionId, actorId: actor.userId }).select('+leaseUntil');
    if (!audit) throw new NotFoundException('Action not found');
    this.operator(actor, audit.action === 'rules' || audit.action === 'rollout');
    return {
      actionId, reason: audit.reason, status: audit.status, outcome: audit.outcome,
      running: audit.status === 'pending' && !!audit.leaseUntil && audit.leaseUntil.getTime() > Date.now(),
    };
  }

  private async action(actor: Actor, action: string, subjectId: string, input: ActionInput, changes: any,
    execute: (audit: PkAdminAudit) => Promise<string>, superOnly = false) {
    this.operator(actor, superOnly);
    const { actionId, reason } = this.actionInput(input);
    const fingerprint = createHash('sha256').update(JSON.stringify([actor.userId, action, subjectId, reason, changes])).digest('hex');
    let audit = await this.audits.findOne({ actionId }).select('+fingerprint +leaseUntil');
    if (!audit) {
      try {
        audit = await new this.audits({ actionId, fingerprint, actorId: actor.userId, actorRole: actor.role,
          action, subjectId, reason, changes }).save();
      } catch (error: any) {
        if (error?.code !== 11000) throw error;
        audit = await this.audits.findOne({ actionId }).select('+fingerprint +leaseUntil');
      }
    }
    if (!audit || audit.fingerprint !== fingerprint) throw new ConflictException('Action ID already used');
    if (audit.status === 'completed') return { actionId, status: audit.status, outcome: audit.outcome };
    const claimed = await this.audits.findOneAndUpdate({ _id: audit._id, status: { $ne: 'completed' },
      $or: [{ leaseUntil: null }, { leaseUntil: { $lte: new Date() } }] },
    { $set: { status: 'pending', leaseUntil: new Date(Date.now() + 120000) } }, { returnDocument: 'after' }).select('+leaseUntil');
    if (!claimed) throw new ConflictException('Action is already running');
    const lease = { _id: claimed._id, status: 'pending', leaseUntil: claimed.leaseUntil };
    try {
      const outcome = await execute(claimed);
      await this.audits.updateOne(lease, { $set: { status: 'completed', outcome, completedAt: new Date(), leaseUntil: null } });
      return { actionId, status: 'completed', outcome };
    } catch (error) {
      await this.audits.updateOne(lease,
        { $set: { status: 'failed', outcome: 'Action failed; retry with the same action ID', leaseUntil: null } });
      throw error;
    }
  }

  private async completeAuditedAction(audit: PkAdminAudit, outcome: string, session: ClientSession) {
    const result = await this.audits.updateOne(
      { _id: audit._id, status: 'pending', leaseUntil: audit.leaseUntil },
      { $set: { status: 'completed', outcome, completedAt: new Date(), leaseUntil: null } },
      { session },
    );
    if (!result.matchedCount) throw new ConflictException('Action was claimed by another request');
  }

  async getRules() {
    return this.battles.db.transaction(async session => {
      const durationSeconds = (await this.settings.findByKey('pk_duration_seconds', session).catch(error => {
        if (error instanceof NotFoundException) return { value: 600 }; throw error;
      })).value;
      const victoryBonusPercent = (await this.settings.findByKey('pk_victory_bonus_percent', session)).value;
      const mvpXpBonus = (await this.settings.findByKey('pk_mvp_xp_bonus', session)).value;
      const streakRewards = (await this.settings.findByKey('pk_streak_rewards', session)).value;
      const version = (await this.settings.findByKey('pk_video_rules_version', session)).value;
      return { version, durationSeconds, victoryBonusPercent, mvpXpBonus, streakRewards };
    }, { readConcern: { level: 'snapshot' } });
  }

  async updateRules(actor: Actor, input: ActionInput & { expectedVersion: number; rules: VideoPkRules }) {
    this.operator(actor, true);
    if (!Number.isSafeInteger(input?.expectedVersion) || input.expectedVersion < 0 || input.expectedVersion >= Number.MAX_SAFE_INTEGER) {
      throw new BadRequestException('Invalid rules version');
    }
    const rules = validateVideoPkRules({ ...input.rules, version: input.expectedVersion + 1 });
    return this.action(actor, 'rules', 'video-pk-rules', input, { expectedVersion: input.expectedVersion, rules }, async audit => {
      await this.battles.db.transaction(async session => {
        const settings = this.battles.db.model<Setting>(Setting.name);
        const current = await settings.findOne({ key: 'pk_video_rules_version' }).session(session);
        if ((current?.value ?? 0) !== input.expectedVersion) throw new ConflictException('PK rules changed. Reload before saving.');
        const values = { pk_duration_seconds: rules.durationSeconds, pk_victory_bonus_percent: rules.victoryBonusPercent,
          pk_mvp_xp_bonus: rules.mvpXpBonus, pk_streak_rewards: rules.streakRewards, pk_video_rules_version: rules.version };
        for (const [key, value] of Object.entries(values)) {
          await settings.updateOne({ key }, { $set: { value }, $setOnInsert: { key, description: 'Video PK rules' } }, { session, upsert: true });
        }
        await this.completeAuditedAction(audit, 'Rules saved', session);
      }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
      return 'Rules saved';
    }, true);
  }

  async getRollout() {
    return readPkRollout((await this.settings.findByKey(PK_VIDEO_ROLLOUT_KEY)).value);
  }

  async rolloutAudit() {
    return this.audits.find({ action: 'rollout', subjectId: PK_VIDEO_ROLLOUT_KEY })
      .select('-fingerprint -leaseUntil -changes').sort({ createdAt: -1, _id: -1 }).limit(20).lean();
  }

  async updateRollout(actor: Actor, input: ActionInput & { expectedVersion: number; policy: PkRolloutPolicy }) {
    this.operator(actor, true);
    if (!Number.isSafeInteger(input?.expectedVersion) || input.expectedVersion < 0 || input.expectedVersion >= Number.MAX_SAFE_INTEGER) {
      throw new BadRequestException('Invalid rollout version');
    }
    const policy = validatePkRollout({ ...input.policy, version: input.expectedVersion + 1 });
    return this.action(actor, 'rollout', PK_VIDEO_ROLLOUT_KEY, input, { expectedVersion: input.expectedVersion, policy }, async audit => {
      await this.battles.db.transaction(async session => {
        const settings = this.battles.db.model<Setting>(Setting.name);
        const current = await settings.findOne({ key: PK_VIDEO_ROLLOUT_KEY }).session(session);
        if (readPkRollout(current?.value).version !== input.expectedVersion) {
          throw new ConflictException('Rollout changed. Reload before saving.');
        }
        if (policy.mode === 'allowlist') {
          const users = this.battles.db.model<User>(User.name);
          const count = await users.countDocuments({ _id: { $in: policy.userIds },
            isDeleted: { $ne: true }, isBanned: { $ne: true } }).session(session);
          if (count !== policy.userIds.length) throw new BadRequestException('Allowlist contains unavailable accounts');
        }
        await settings.updateOne({ key: PK_VIDEO_ROLLOUT_KEY }, {
          $set: { value: policy }, $setOnInsert: { key: PK_VIDEO_ROLLOUT_KEY, description: 'Video PK rollout policy' },
        }, { session, upsert: true });
        await this.completeAuditedAction(audit, 'Rollout saved', session);
      }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
      return 'Rollout saved';
    }, true);
  }

  async endBattle(id: string, actor: Actor, input: ActionInput) {
    id = this.id(id);
    return this.action(actor, 'end', id, input, null, async audit => {
      const battle = await this.battles.findById(id).select('+endRequestId');
      if (!battle) throw new NotFoundException('PK battle not found');
      if (battle.status === 'ended' && battle.endRequestId === audit.actionId && String(battle.endedBy) === actor.userId) {
        return 'Battle closed';
      }
      if (battle.status !== 'active') return 'Battle already closed';
      const result = await this.broadcasts.endPk(String(battle.broadcastA), String(battle.broadcastB), 'admin_forced',
        battle.startedAt, id, actor.userId, audit.actionId, 'admin');
      if (!result) {
        const current = await this.battles.findById(id).select('status');
        if (current?.status !== 'ended') throw new ConflictException('Battle state changed; review before retrying');
      }
      const applied = await this.battles.exists({ _id: id, status: 'ended', endRequestId: audit.actionId, endedBy: actor.userId });
      return applied ? 'Battle closed' : 'Battle already closed';
    });
  }

  async endBattleForBroadcast(broadcastId: string, battleId: string, actor: Actor, input: ActionInput) {
    this.operator(actor);
    this.id(broadcastId);
    battleId = this.id(battleId);
    if (!(await this.battles.exists({ _id: battleId, $or: [{ broadcastA: broadcastId }, { broadcastB: broadcastId }] }))) {
      throw new NotFoundException('PK battle not found for this broadcast');
    }
    return this.endBattle(battleId, actor, input);
  }

  async endBroadcast(id: string, actor: Actor, input: ActionInput) {
    id = this.id(id);
    return this.action(actor, 'end_broadcast', id, input, null, async () => {
      await this.broadcasts.endBroadcast(id, undefined, undefined, actor.userId);
      return 'Broadcast closed';
    });
  }

  async retryBattle(id: string, actor: Actor, input: ActionInput) {
    id = this.id(id);
    return this.action(actor, 'retry', id, input, null, async audit => {
      const battle = await this.battles.findById(id).select('status');
      if (!battle) throw new NotFoundException('PK battle not found');
      if (battle.status === 'active') {
        await this.broadcasts.retryPkBattle(id);
        return 'Settlement retry processed';
      }
      if (battle.status !== 'ended') throw new ConflictException('Battle has no settlement to retry');

      return this.battles.db.transaction(async session => {
        const current = await this.battles.findById(id).select('status rewardStatus').session(session);
        if (current?.status !== 'ended') throw new ConflictException('Battle state changed');
        const rewards = this.battles.db.model<PkRewardEntitlement>(PkRewardEntitlement.name);
        const scheduled = await rewards.updateMany({ roundKey: id, status: 'pending' },
          { $set: { nextAttemptAt: null } }, { session });
        const outcome = scheduled.matchedCount ? 'Reward retry scheduled' : 'No pending reward to retry';
        await this.completeAuditedAction(audit, outcome, session);
        return outcome;
      });
    });
  }

  async list(status?: string, q?: string, page = 1, rewardStatus?: string) {
    const allowed = ['invited', 'active', 'ended', 'declined', 'expired', 'cancelled'];
    if (status && !allowed.includes(status)) throw new BadRequestException('Invalid status');
    const filter: any = {};
    if (status) filter.status = status;
    if (rewardStatus) {
      if (!['pending', 'paid', 'not_applicable'].includes(rewardStatus)) throw new BadRequestException('Invalid reward status');
      filter.rewardStatus = rewardStatus;
    }
    if (q?.trim()) {
      const id = this.id(q.trim());
      filter.$or = ['_id', 'broadcastA', 'broadcastB', 'hostA', 'hostB'].map(key => ({ [key]: id }));
    }
    const p = Number.isSafeInteger(page) && page > 0 ? page : 1;
    const [data, total] = await Promise.all([
      this.battles.find(filter).select('broadcastA broadcastB hostA hostB status invitedAt startedAt endsAt endedAt settledAt scores result winnerId endReason endedBy endedByType rewardStatus revision')
        .sort({ createdAt: -1, _id: -1 }).skip((p - 1) * 20).limit(20)
        .populate('hostA', 'username displayName').populate('hostB', 'username displayName').lean(),
      this.battles.countDocuments(filter),
    ]);
    return { data, total, page: p, hasMore: p * 20 < total };
  }

  async detail(id: string) {
    id = this.id(id);
    return this.battles.db.transaction(async session => {
      const battle = await this.battles.findById(id).select('+financialPkId -endRequestId -inviteRequestId -acceptRequestId -declineRequestId -cancelRequestId +settlementRequestedAt +settlementReason')
        .populate('hostA', 'username displayName').populate('hostB', 'username displayName').session(session).lean();
      if (!battle) throw new NotFoundException('PK battle not found');
      const ledger = this.battles.db.model<Transaction>(Transaction.name);
      const { financialPkId, ...publicBattle } = battle;
      const legacyGifts = financialPkId ? await ledger.countDocuments({
        pkId: financialPkId, pkBattleId: null, source: 'broadcast', type: 'gift_sent', status: 'completed',
      }).session(session) : 0;
      const sums = await ledger.aggregate([
        { $match: { pkBattleId: id, source: 'broadcast', type: 'gift_sent', status: 'completed' } },
        { $group: { _id: '$referenceId', coins: { $sum: '$totalCoins' } } },
      ]).session(session);
      const expected = { hostA: sums.find(s => s._id === String(battle.broadcastA))?.coins ?? 0,
        hostB: sums.find(s => s._id === String(battle.broadcastB))?.coins ?? 0 };
      const audit = await this.audits.find({ subjectId: { $in: [id, String(battle.broadcastA), String(battle.broadcastB)] } })
        .select('-fingerprint -leaseUntil').sort({ createdAt: -1 }).limit(50).session(session).lean();
      const rewards = this.battles.db.model<PkRewardEntitlement>(PkRewardEntitlement.name);
      const rewardRows = await rewards.find({ roundKey: id })
        .select('kind status paidAt attempts nextAttemptAt +lastError').session(session).lean();
      const rewardDelays = rewardRows.map(r => ({ kind: r.kind, status: r.status, paidAt: r.paidAt, attempts: r.attempts, nextAttemptAt: r.nextAttemptAt,
        failureCode: ['wallet_conflict', 'reward_error'].includes(r.lastError ?? '') ? r.lastError : null }));
      return { battle: publicBattle, reconciliation: battle.startedAt ? { expected, legacyGifts, checkedAt: new Date(), difference: {
        hostA: battle.scores.hostA - expected.hostA, hostB: battle.scores.hostB - expected.hostB,
      }, unexpectedReferences: sums.filter(s => ![String(battle.broadcastA), String(battle.broadcastB)].includes(s._id)).length } : null, audit, rewards: rewardDelays };
    }, { readConcern: { level: 'snapshot' } });
  }

  private findDiscrepancies() {
    if (this.discrepancyCache && this.discrepancyCache.until > Date.now()) return this.discrepancyCache.value;
    const ledger = this.battles.db.model<Transaction>(Transaction.name);
    const value = this.battles.aggregate([
      { $match: { startedAt: { $ne: null } } },
      { $lookup: { from: ledger.collection.name, let: { battle: { $toString: '$_id' }, financial: '$financialPkId' }, pipeline: [
        { $match: { source: 'broadcast', type: 'gift_sent', status: 'completed', $expr: { $or: [
          { $eq: ['$pkBattleId', '$battle'] },
          { $and: [{ $ne: [{ $ifNull: ['$financial', null] }, null] },
            { $eq: ['$pkId', '$financial'] }, { $eq: [{ $ifNull: ['$pkBattleId', null] }, null] }] },
        ] } } },
        { $group: { _id: { broadcast: '$referenceId', legacy: { $eq: [{ $ifNull: ['$pkBattleId', null] }, null] } },
          coins: { $sum: '$totalCoins' }, gifts: { $sum: 1 } } },
      ], as: 'ledger' } },
      { $set: { expectedA: { $sum: { $map: { input: { $filter: { input: '$ledger', as: 'l',
        cond: { $and: [{ $eq: ['$l._id.broadcast', { $toString: '$broadcastA' }] }, { $not: ['$l._id.legacy'] }] } } }, as: 'l', in: '$$l.coins' } } },
        expectedB: { $sum: { $map: { input: { $filter: { input: '$ledger', as: 'l',
        cond: { $and: [{ $eq: ['$l._id.broadcast', { $toString: '$broadcastB' }] }, { $not: ['$l._id.legacy'] }] } } }, as: 'l', in: '$$l.coins' } } } } },
      { $set: { incompleteAttribution: { $anyElementTrue: [{ $map: { input: '$ledger', as: 'l',
        in: { $or: ['$l._id.legacy', { $not: [{ $in: ['$l._id.broadcast', [
          { $toString: '$broadcastA' }, { $toString: '$broadcastB' },
        ]] }] }] } } }] } } },
      { $match: { $expr: { $or: ['$incompleteAttribution',
        { $ne: ['$scores.hostA', '$expectedA'] }, { $ne: ['$scores.hostB', '$expectedB'] }] } } },
      { $project: { scores: 1, expectedA: 1, expectedB: 1, status: 1, incompleteAttribution: 1 } },
      { $sort: { _id: 1 } }, { $limit: 101 },
    ], { readConcern: { level: 'snapshot' }, maxTimeMS: 15000 }).exec().then(rows => {
      const checkedAt = new Date();
      this.lastReconciliationAt = checkedAt;
      return { rows: rows.slice(0, 100), checkedAt, truncated: rows.length > 100 };
    }).catch(error => {
      this.discrepancyCache = undefined;
      throw error;
    });
    this.discrepancyCache = { until: Date.now() + 300000, value };
    return value;
  }

  async overview() {
    const since = new Date(Date.now() - 86400000);
    const broadcasts = this.battles.db.model<Broadcast>(Broadcast.name);
    const rewards = this.battles.db.model<PkRewardEntitlement>(PkRewardEntitlement.name);
    const [invited, started, overdue, pendingSettlements, pendingRewards, locks, metrics, reconciliation, overdueRounds, settlementRounds, rewardRounds, lastMetric] = await Promise.all([
      this.battles.countDocuments({ invitedAt: { $gte: since } }),
      this.battles.countDocuments({ invitedAt: { $gte: since }, startedAt: { $ne: null } }),
      this.battles.countDocuments({ status: 'active', endsAt: { $lt: new Date(Date.now() - 60000) } }),
      this.battles.countDocuments({ status: 'active', settlementRequestedAt: { $ne: null } }),
      rewards.countDocuments({ status: 'pending' }),
      broadcasts.aggregate([{ $match: { 'pk.status': 'active', 'pk.battleId': { $ne: null } } },
        { $lookup: { from: this.battles.collection.name, localField: 'pk.battleId', foreignField: '_id', as: 'round' } },
        { $match: { 'round.status': { $ne: 'active' } } }, { $project: { _id: 1, 'pk.battleId': 1 } }, { $limit: 100 }]),
      this.metrics.aggregate([{ $match: { recordedAt: { $gte: since } } }, { $group: { _id: '$event', count: { $sum: 1 } } }]),
      this.findDiscrepancies().catch(() => null),
      this.battles.find({ status: 'active', endsAt: { $lt: new Date(Date.now() - 60000) } })
        .select('_id endsAt').sort({ endsAt: 1 }).limit(100).lean(),
      this.battles.find({ status: 'active', settlementRequestedAt: { $ne: null } })
        .select('_id settlementFailureCode +settlementRequestedAt').sort({ settlementRequestedAt: 1 }).limit(100).lean(),
      rewards.aggregate([{ $match: { status: 'pending', battleId: { $ne: null } } },
        { $group: { _id: '$battleId', count: { $sum: 1 } } }, { $sort: { _id: 1 } }, { $limit: 100 }]),
      this.metrics.findOne().sort({ recordedAt: -1 }).select('recordedAt').lean(),
    ]);
    return { since, invited, started, inviteSuccessRate: invited ? started / invited : null, overdue, pendingSettlements,
      pendingRewards, staleLocks: locks, clientEvents: metrics, lastClientEventAt: lastMetric?.recordedAt ?? null,
      discrepancies: reconciliation?.rows ?? [], reconciliation: {
        status: reconciliation ? 'available' : 'unavailable',
        lastSuccessfulAt: reconciliation?.checkedAt ?? this.lastReconciliationAt ?? null,
        truncated: reconciliation?.truncated ?? null,
      }, overdueRounds, settlementRounds, rewardRounds };
  }

  async noteMetricAccess(userId: string, broadcastId: string) {
    const access = this.battles.db.model<PkMetricAccess>(PkMetricAccess.name);
    await access.updateOne({ userId, broadcastId }, {
      $max: { expiresAt: new Date(Date.now() + 2 * 3600000) },
    }, { upsert: true });
  }

  async recordMetric(userId: string, battleId: string, event: PkClientEvent) {
    battleId = this.id(battleId);
    if (!Types.ObjectId.isValid(userId) || !(PK_CLIENT_EVENTS as readonly string[]).includes(event)) throw new BadRequestException('Invalid event');
    const battle = await this.battles.findOne({ _id: battleId, status: 'active' }).select('hostA hostB broadcastA broadcastB').lean();
    if (!battle) return { recorded: false };
    if (![String(battle.hostA), String(battle.hostB)].includes(userId)) {
      const access = this.battles.db.model<PkMetricAccess>(PkMetricAccess.name);
      const allowed = await access.exists({
        userId, broadcastId: { $in: [String(battle.broadcastA), String(battle.broadcastB)] },
        expiresAt: { $gt: new Date() },
      });
      if (!allowed) return { recorded: false };
    }
    const bucketKey = createHash('sha256').update([battleId, userId, event, Math.floor(Date.now() / 60000)].join(':')).digest('hex');
    const result = await this.metrics.updateOne({ bucketKey }, { $setOnInsert: { bucketKey, battleId, event, recordedAt: new Date() } }, { upsert: true });
    return { recorded: result.upsertedCount === 1 };
  }
}
