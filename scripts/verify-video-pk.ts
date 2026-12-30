// Run with PK_TEST_MONGOD set to a local mongod executable. This starts a disposable replica set.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ConfigService } from '@nestjs/config';
import mongoose, { Connection, Types } from 'mongoose';
import { BroadcastsService } from '../src/broadcasts/broadcasts.service';
import { PkAdminService } from '../src/broadcasts/pk-admin.service';
import { Broadcast, BroadcastSchema } from '../src/broadcasts/schemas/broadcast.schema';
import { BroadcastPkBattle, BroadcastPkBattleSchema } from '../src/broadcasts/schemas/pk-battle.schema';
import { PkAdminAudit, PkAdminAuditSchema, PkClientMetric, PkClientMetricSchema, PkMetricAccess, PkMetricAccessSchema } from '../src/broadcasts/schemas/pk-admin-audit.schema';
import { PkRewardEntitlement, PkRewardEntitlementSchema } from '../src/broadcasts/schemas/pk-reward-entitlement.schema';
import { Earning, EarningSchema, EarningsReview, EarningsReviewSchema } from '../src/earnings/earnings.schema';
import { EarningsService } from '../src/earnings/earnings.service';
import { Gift, GiftSchema } from '../src/gifts/schemas/gift.schema';
import { Level, LevelSchema } from '../src/levels/schemas/level.schema';
import { NotificationsService } from '../src/notifications/notifications.service';
import { Setting, SettingSchema } from '../src/settings/schemas/setting.schema';
import { SettingsService } from '../src/settings/settings.service';
import { Transaction, TransactionSchema } from '../src/transactions/schemas/transaction.schema';
import { TransactionsService } from '../src/transactions/transactions.service';
import { User, UserSchema } from '../src/users/schemas/user.schema';
import type { FirebaseService } from '../src/firebase/firebase.service';
import { UsersService } from '../src/users/users.service';
import { StorageService } from '../src/storage/storage.service';
import { VoiceRoom, VoiceRoomSchema } from '../src/voice-rooms/schemas/voice-room.schema';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
  return address.port;
}

async function verify(db: Connection) {
  const UserModel = db.model(User.name, UserSchema);
  const BroadcastModel = db.model(Broadcast.name, BroadcastSchema);
  const BattleModel = db.model(BroadcastPkBattle.name, BroadcastPkBattleSchema);
  const RewardModel = db.model(PkRewardEntitlement.name, PkRewardEntitlementSchema);
  const AuditModel = db.model(PkAdminAudit.name, PkAdminAuditSchema);
  const MetricModel = db.model(PkClientMetric.name, PkClientMetricSchema);
  const SettingModel = db.model(Setting.name, SettingSchema);
  const LedgerModel = db.model(Transaction.name, TransactionSchema);
  const GiftModel = db.model(Gift.name, GiftSchema);
  const EarningModel = db.model(Earning.name, EarningSchema);
  const ReviewModel = db.model(EarningsReview.name, EarningsReviewSchema);
  db.model(PkMetricAccess.name, PkMetricAccessSchema);
  db.model(Level.name, LevelSchema);
  db.model(VoiceRoom.name, VoiceRoomSchema);
  await Promise.all(Object.values(db.models).map(model => model.init()));

  const settings = new SettingsService(SettingModel);
  const broadcasts = new BroadcastsService(BroadcastModel, new ConfigService(), new UsersService(UserModel, {} as FirebaseService, {} as StorageService), settings);
  const admin = new PkAdminService(BattleModel, AuditModel, MetricModel, settings, broadcasts);
  const earnings = new EarningsService(UserModel, EarningModel, ReviewModel, settings, {} as NotificationsService);
  const transactions = new TransactionsService(earnings, LedgerModel);
  const [hostA, hostB, viewer] = await UserModel.create([
    { username: 'pk-host-a' }, { username: 'pk-host-b' }, { username: 'pk-viewer', coins: 100 },
  ]);
  const [liveA, liveB] = await BroadcastModel.create([
    { channelName: 'pk-test-a', broadcaster: String(hostA._id), title: 'First live', category: 'Chat', isLive: true, status: 'live' },
    { channelName: 'pk-test-b', broadcaster: String(hostB._id), title: 'Second live', category: 'Chat', isLive: true, status: 'live' },
  ]);
  const actor = { userId: new Types.ObjectId().toString(), isAdmin: true, role: 'SUPER_ADMIN' };
  const ids = [String(hostA._id), String(hostB._id)];
  const a = String(liveA._id), b = String(liveB._id);
  const rules = { durationSeconds: 600, victoryBonusPercent: 20, mvpXpBonus: 30, streakRewards: [] };
  const setPolicy = (expectedVersion: number, mode: 'disabled' | 'allowlist') =>
    admin.updateRollout(actor, { expectedVersion, actionId: 'rollout-' + expectedVersion, reason: 'Disposable replica set verification',
      policy: { version: expectedVersion, mode, userIds: mode === 'allowlist' ? ids : [] } });
  await assert.rejects(() => broadcasts.invitePk(a, b, ids[0], 'disabled-invite'));
  await setPolicy(0, 'allowlist');
  await admin.updateRules(actor, { expectedVersion: 0, actionId: 'rules-version-1', reason: 'Initialize PK rules', rules: { ...rules, version: 0 } });
  const cross = await Promise.allSettled([
    broadcasts.invitePk(a, b, ids[0], 'cross-invite-a'), broadcasts.invitePk(b, a, ids[1], 'cross-invite-b'),
  ]);
  assert.equal(cross.filter(result => result.status === 'fulfilled').length, 1, cross.map(result => result.status === 'rejected' ? String(result.reason) : 'fulfilled').join(' | '));
  const invited = await BattleModel.findOne({ status: 'invited' }).orFail();
  assert.equal(await BattleModel.countDocuments(), 1);
  const first = String(invited.broadcastA), second = String(invited.broadcastB);
  const inviter = String(invited.hostA), invitedHost = String(invited.hostB);
  const battleId = String(invited._id);
  await assert.rejects(() => broadcasts.acceptPk(second, String(viewer._id), battleId, 'viewer-accept'));
  const accepts = await Promise.allSettled([
    broadcasts.acceptPk(second, invitedHost, battleId, 'accept-device-a'),
    broadcasts.acceptPk(second, invitedHost, battleId, 'accept-device-b'),
  ]);
  assert.equal(accepts.filter(result => result.status === 'fulfilled').length, 1, accepts.map(result => result.status === 'rejected' ? String(result.reason) : 'fulfilled').join(' | '));
  for (const id of [first, second]) {
    const snapshot = await broadcasts.getPkStatus(id);
    assert.equal(String(snapshot.battle?._id), battleId);
    assert.equal(snapshot.battle?.status, 'active');
  }
  await admin.updateRules(actor, { expectedVersion: 1, actionId: 'rules-version-2', reason: 'Check active rule snapshot',
    rules: { ...rules, version: 1, durationSeconds: 300, victoryBonusPercent: 90 } });
  assert.equal((await BattleModel.findById(battleId).select('+rules').orFail()).rules?.version, 1);
  await setPolicy(1, 'disabled');
  console.log('PASS cross-invites, concurrent accept, snapshot recovery, versioned rules and rollout');

  const gift = await GiftModel.create({ name: 'Verification Gift', price: 10, imageUrl: 'fixture' });
  const send = (requestId: string) => transactions.transferGift({
    source: 'broadcast', joined: true, sourceId: first, senderId: String(viewer._id), giftId: String(gift._id),
    expectedPrice: 10, expectedRecipientId: inviter, expectedBattleId: battleId, requestId,
  });
  const duplicate = await Promise.all([send('scored-gift'), send('scored-gift')]);
  assert.equal(duplicate.filter(result => result.replayed).length, 1);
  assert.equal((await UserModel.findById(viewer._id).orFail()).coins, 90);
  const refundable = await send('refunded-gift');
  assert(refundable.receipt);
  const refund = { requestId: 'test-refund-replay', description: 'Verify reverse score and receipt' };
  await transactions.adminOperation(actor.userId, refund, String(refundable.receipt._id));
  assert.equal((await transactions.adminOperation(actor.userId, refund, String(refundable.receipt._id))).replayed, true);
  assert.equal((await UserModel.findById(viewer._id).orFail()).coins, 90);
  assert.equal((await EarningModel.findById(refundable.receipt._id).orFail()).status, 'refunded');
  assert.deepEqual((await admin.detail(battleId)).reconciliation?.difference, { hostA: 0, hostB: 0 });
  assert.equal((await BattleModel.findById(battleId).orFail()).scores.hostA, 10);
  console.log('PASS duplicate gift, full refund, balances and reconciliation');

  const finish = { actionId: 'admin-end-first', reason: 'Simulate failure after settlement request' };
  const original = db.transaction;
  db.transaction = (() => Promise.reject(new Error('Simulated interruption before settlement'))) as typeof db.transaction;
  try {
    await assert.rejects(() => admin.endBattle(battleId, actor, finish), /Simulated interruption/);
  } finally {
    db.transaction = original;
  }
  assert.equal((await admin.actionStatus(actor, finish.actionId)).status, 'failed');
  assert.equal((await BattleModel.findById(battleId).select('+settlementRequestedAt').orFail()).status, 'active');
  await assert.rejects(() => send('gift-during-settlement'));
  assert.equal((await UserModel.findById(viewer._id).orFail()).coins, 90);
  await UserModel.updateOne({ _id: viewer._id }, { $set: { isDeleted: true } });
  await admin.endBattle(battleId, actor, finish);
  assert.equal((await admin.endBattle(battleId, actor, finish)).outcome, 'Battle closed');
  assert.equal((await BattleModel.findById(battleId).orFail()).rewardStatus, 'pending');
  assert.equal(await RewardModel.countDocuments({ battleId, status: 'pending', kind: 'mvp_xp' }), 1);
  await UserModel.updateOne({ _id: viewer._id }, { $set: { isDeleted: false } });
  await admin.retryBattle(battleId, actor, { actionId: 'reward-retry-1', reason: 'Recover pending test reward' });
  await broadcasts.retryPkRewards();
  const round = await BattleModel.findById(battleId).select('+financialPkId').orFail();
  assert.equal(round.status, 'ended');
  assert.equal(round.rewardStatus, 'paid');
  assert.equal(round.endReason, 'admin_forced');
  assert.equal(round.result, 'hostA');
  const paid = await RewardModel.find({ battleId, status: 'paid' });
  assert.deepEqual(paid.map(row => row.kind).sort(), ['mvp_xp', 'victory_diamonds', 'win_streak']);
  assert.equal((await UserModel.findById(viewer._id).orFail()).xp, 40);
  assert.equal((await admin.overview()).reconciliation.status, 'available');
  assert.equal(await LedgerModel.countDocuments({ pkId: round.financialPkId, rewardKind: 'pk_victory' }), 1);
  assert.equal((await UserModel.findById(inviter).orFail()).diamonds, 12);
  await broadcasts.retryPkBattle(battleId);
  assert.equal(await LedgerModel.countDocuments({ pkId: round.financialPkId, rewardKind: 'pk_victory' }), 1);
  assert.equal((await BroadcastModel.findById(first).orFail()).status, 'live');
  assert.equal((await BroadcastModel.findById(second).orFail()).status, 'live');
  assert.equal((await broadcasts.getPkBattleHistory(battleId)).result, 'hostA');
  await setPolicy(2, 'allowlist');
  const next = await broadcasts.invitePk(first, second, inviter, 'next-pk-invite');
  const nextId = String(next.battle._id);
  await broadcasts.acceptPk(second, invitedHost, nextId, 'next-pk-accept');
  assert.equal((await BattleModel.findById(nextId).select('+rules').orFail()).rules?.version, 2);
  await admin.endBattle(battleId, actor, finish);
  assert.equal((await BattleModel.findById(nextId).orFail()).status, 'active');
  await assert.rejects(() => send('old-round-gift'));
  console.log('PASS settlement interruption, replay, reward ledger, next-round protection and original broadcasts');

  const viewerId = String(viewer._id);
  assert.deepEqual(await admin.recordMetric(viewerId, nextId, 'secondary_connected'), { recorded: false });
  await admin.noteMetricAccess(viewerId, first);
  assert.deepEqual(await admin.recordMetric(viewerId, nextId, 'secondary_connected'), { recorded: true });
  assert.deepEqual(await admin.recordMetric(viewerId, nextId, 'secondary_connected'), { recorded: false });
  await admin.endBattle(nextId, actor, { actionId: 'end-second-round', reason: 'Prepare countdown verification' });
  const pending = await broadcasts.invitePk(first, second, inviter, 'pending-rollout-invite');
  const pendingId = String(pending.battle._id);
  await setPolicy(3, 'disabled');
  await assert.rejects(() => broadcasts.acceptPk(second, invitedHost, pendingId, 'disabled-accept'), /currently unavailable/);
  await broadcasts.cancelPkInvite(first, inviter, pendingId, 'cancel-while-disabled');
  assert.equal((await BattleModel.findById(pendingId).orFail()).status, 'cancelled');
  await setPolicy(4, 'allowlist');
  await admin.updateRules(actor, { expectedVersion: 2, actionId: 'rules-version-3', reason: 'Verify natural timeout',
    rules: { ...rules, version: 2, durationSeconds: 1 } });
  const timed = await broadcasts.invitePk(first, second, inviter, 'timed-pk-invite');
  const timedId = String(timed.battle._id);
  await broadcasts.acceptPk(second, invitedHost, timedId, 'timed-pk-accept');
  await delay(1200);
  await assert.rejects(() => transactions.transferGift({
    source: 'broadcast', sourceId: first, joined: true, senderId: viewerId, giftId: String(gift._id),
    expectedRecipientId: inviter, expectedBattleId: timedId, expectedPrice: 10, requestId: 'gift-at-timeout',
  }), /PK state changed/);
  assert.equal((await UserModel.findById(viewerId).orFail()).coins, 90);
  await broadcasts.autoEndExpiredPkBattles();
  const timeoutResult = await broadcasts.getPkBattleHistory(timedId);
  assert.equal(timeoutResult.result, 'draw');
  assert.equal(timeoutResult.endReason, 'time_up');
  console.log('PASS measurement access and deduplication, rollout rollback, late gift and natural timeout');
}

async function main() {
  const executable = process.env.PK_TEST_MONGOD;
  if (!executable) throw new Error('Set PK_TEST_MONGOD to a local MongoDB executable.');
  process.env.GIFT_COMMISSION_BPS = '0';
  const port = await freePort();
  const parent = resolve(tmpdir());
  const directory = await mkdtemp(join(parent, 'video-pk-test-'));
  const uri = 'mongodb://127.0.0.1:' + port;
  const processHandle = spawn(executable, ['--bind_ip', '127.0.0.1', '--port', String(port), '--replSet', 'pkLocal',
    '--dbpath', directory, '--logpath', join(directory, 'mongo.log')], { windowsHide: true, stdio: 'ignore' });
  const closed = once(processHandle, 'close').catch(() => undefined);
  let db: Connection | undefined;
  try {
    for (let attempt = 0; ; attempt++) {
      const bootstrap = mongoose.createConnection(uri + '/admin?directConnection=true', { serverSelectionTimeoutMS: 500 });
      try {
        await bootstrap.asPromise();
        await bootstrap.db!.command({ replSetInitiate: { _id: 'pkLocal', members: [{ _id: 0, host: '127.0.0.1:' + port }] } });
        break;
      } catch (error) {
        if (attempt >= 15 || processHandle.exitCode !== null) throw error;
      } finally {
        await bootstrap.close();
      }
      await delay(300);
    }
    db = await mongoose.createConnection(uri + '/video_pk_test?replicaSet=pkLocal', { serverSelectionTimeoutMS: 15000 }).asPromise();
    await verify(db);
  } finally {
    await db?.close();
    processHandle.kill();
    await closed;
    assert.equal(dirname(directory), parent);
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
