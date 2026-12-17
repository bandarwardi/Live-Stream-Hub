import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { ClientSession, Model, Types } from 'mongoose';
import { User } from '../users/schemas/user.schema';
import { SettingsService } from '../settings/settings.service';
import { Earning, EarningsReview } from './earnings.schema';
import { apply, Coins, convertible, fraction, funding, RefundReview, saveFunding } from './funding';
import { NotificationsService } from '../notifications/notifications.service';

@Injectable()
export class EarningsService {
  private readonly log = new Logger(EarningsService.name);

  constructor(
    @InjectModel(User.name) private users: Model<User>,
    @InjectModel(Earning.name) private earnings: Model<Earning>,
    @InjectModel(EarningsReview.name) private reviews: Model<EarningsReview>,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
  ) {}

  async record(session: ClientSession, id: string, user: string, source: string,
    unitPrice: number, gross: number, coinSources: Coins) {
    // Snapshot the 1:1 gross gift rate. Cash exchange is disabled and independent.
    const commissionBps = Number(process.env.GIFT_COMMISSION_BPS ?? 0);
    let settlementDays: unknown;
    try {
      const withdrawalPolicy = (await this.settings.findByKey('withdrawal_policy', session)).value;
      settlementDays = withdrawalPolicy?.settlementDays;
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
    }
    const days = Number(settlementDays ?? process.env.EARNINGS_SETTLEMENT_DAYS ?? 7);
    if (!Number.isInteger(commissionBps) || commissionBps < 0 || commissionBps >= 10000 ||
        !Number.isInteger(days) || days < 0 || days > 3650) throw new ConflictException('Invalid earnings policy');
    const commissionDiamonds = fraction(gross, commissionBps, 10000);
    const net = gross - commissionDiamonds;
    const allowed = source === 'broadcast' || source === 'voice' ||
      (source === 'dm' && process.env.DM_EARNINGS_ENABLED === 'true');
    const verified = (coinSources.paid ?? 0) + (coinSources.convertedEarned ?? 0);
    const eligible = allowed ? fraction(net, verified, gross) : 0;
    const bonus = net - eligible;
    await new this.earnings({
      _id: id, user, source, unitPrice, coinSources, gross, commissionDiamonds, commissionBps,
      eligible, bonus, remainingEligible: eligible, remainingBonus: bonus,
      status: eligible ? 'pending' : 'bonus', dueAt: eligible ? new Date(Date.now() + days * 86400000) : undefined,
    }).save({ session });
    return { net, commissionDiamonds, diamondSources: { pending: eligible, giftBonus: bonus } };
  }

  async summary(user: string) {
    if (!Types.ObjectId.isValid(user)) throw new BadRequestException('Invalid user ID');
    const owner = await this.users.findById(user).select('coins diamonds +funding').lean();
    if (!owner) throw new NotFoundException('Account unavailable');
    const { diamonds: d, totalWithdrawn } = funding(owner);
    const earned = d.earned ?? 0;
    let withdrawalsEnabled = false;
    try {
      const policy = (await this.settings.findByKey('withdrawal_policy')).value;
      withdrawalsEnabled = policy?.enabled === true;
    } catch { /* Keep withdrawals unavailable until a valid policy is configured. */ }
    return { total: owner.diamonds, earned, bonus: convertible(d) - earned, pending: d.pending ?? 0,
      availableForWithdrawal: earned, frozen: d.frozen ?? 0, legacy: d.legacy ?? 0,
      totalWithdrawn, withdrawalsEnabled };
  }

  async history(user: string, page = 1, limit = 20, source?: string, status?: string, from?: string, to?: string) {
    if (!Types.ObjectId.isValid(user)) throw new BadRequestException('Invalid user ID');
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000 || ![10, 20, 50].includes(limit)) {
      throw new BadRequestException('Invalid pagination');
    }
    const filter: Record<string, any> = { user };
    if (source) {
      if (!['broadcast', 'voice', 'dm'].includes(source)) throw new BadRequestException('Invalid earnings source');
      filter.source = source;
    }
    if (status) {
      if (!['bonus', 'pending', 'earned', 'frozen', 'paid', 'refunded'].includes(status)) {
        throw new BadRequestException('Invalid earnings status');
      }
      filter.status = status;
    }
    const start = from ? this.utcDate(from) : undefined;
    const dateFilter: Record<string, Date> = {};
    if (start) dateFilter.$gte = start;
    if (to) {
      const end = this.utcDate(to);
      if (start && start > end) throw new BadRequestException('Invalid earnings date range');
      end.setUTCDate(end.getUTCDate() + 1);
      dateFilter.$lt = end;
    }
    if (Object.keys(dateFilter).length) filter.createdAt = dateFilter;
    const [data, total] = await Promise.all([
      this.earnings.find(filter).select('source unitPrice gross commissionBps commissionDiamonds eligible bonus remainingEligible remainingBonus status dueAt settledAt refundId createdAt')
        .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.earnings.countDocuments(filter),
    ]);
    return { data, page, limit, total };
  }

  async statistics(user: string) {
    if (!Types.ObjectId.isValid(user)) throw new BadRequestException('Invalid user ID');
    const now = new Date();
    const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const weekStart = new Date(todayStart); weekStart.setUTCDate(weekStart.getUTCDate() - 6);
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const trendStart = new Date(todayStart); trendStart.setUTCDate(trendStart.getUTCDate() - 29);
    const [rows, trendRows] = await Promise.all([this.earnings.aggregate([
      { $match: { user } },
      { $group: { _id: { source: '$source', status: '$status' }, count: { $sum: 1 },
        gross: { $sum: '$gross' }, commissionDiamonds: { $sum: '$commissionDiamonds' },
        eligible: { $sum: '$eligible' }, remainingEligible: { $sum: '$remainingEligible' },
        bonus: { $sum: '$bonus' }, remainingBonus: { $sum: '$remainingBonus' } } },
      { $sort: { '_id.source': 1, '_id.status': 1 } },
    ]).exec(), this.earnings.aggregate([
      { $match: { user, status: { $ne: 'refunded' }, createdAt: { $gte: trendStart, $lte: now } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } },
        diamonds: { $sum: { $add: ['$eligible', '$bonus'] } }, count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]).exec()]);
    const totals = { today: 0, week: 0, month: 0 };
    for (const row of trendRows) {
      const date = this.utcDate(row._id);
      if (date >= todayStart) totals.today += row.diamonds;
      if (date >= weekStart) totals.week += row.diamonds;
      if (date >= monthStart) totals.month += row.diamonds;
    }
    const byDate = new Map(trendRows.map(row => [row._id, row]));
    const trend = Array.from({ length: 7 }, (_, index) => {
      const date = new Date(weekStart); date.setUTCDate(weekStart.getUTCDate() + index);
      const key = date.toISOString().slice(0, 10);
      return { date: key, diamonds: byDate.get(key)?.diamonds ?? 0 };
    });
    return { data: rows, periods: totals, trend };
  }

  @Cron('*/5 * * * *', { waitForCompletion: true })
  async settle() {
    const now = new Date();
    const due = { status: 'pending', dueAt: { $lte: now } };
    const cursor = this.earnings.find(due).sort({ dueAt: 1 }).select('_id').lean().cursor();
    const settledByUser = new Map<string, number>();
    for await (const { _id } of cursor) {
      try {
        const settled = await this.users.db.transaction(async session => {
          const lot = await this.earnings.findOneAndUpdate({ _id, ...due },
            { $set: { status: 'earned', settledAt: now } }, { session, returnDocument: 'before' });
          if (!lot) return null;
          const owner = await this.users.findOne({ _id: lot.user, isDeleted: { $ne: true }, isBanned: { $ne: true } })
            .select('coins diamonds +funding').session(session);
          if (!owner?.funding || lot.remainingEligible !== lot.eligible || lot.eligible <= 0) {
            throw new ConflictException('Earning needs review');
          }
          const state = funding(owner);
          apply(state.diamonds, { pending: lot.eligible }, -1);
          apply(state.diamonds, { earned: lot.eligible });
          await saveFunding(this.users.db, session, owner, state);
          return { userId: String(lot.user), diamonds: lot.eligible };
        });
        if (settled) {
          const total = (settledByUser.get(settled.userId) ?? 0) + settled.diamonds;
          if (Number.isSafeInteger(total)) settledByUser.set(settled.userId, total);
        }
      } catch (error) {
        this.log.error('Settlement deferred for ' + _id, error);
      }
    }
    const batchKey = new Date(Math.floor(now.getTime() / 300000) * 300000).toISOString();
    for (const [userId, diamonds] of settledByUser) {
      this.notifications.emitFinancialStateChanged({ userId, kind: 'earnings', refreshWallet: true });
      await this.notifications.notifyEarningsAvailable(userId, diamonds, batchKey);
    }
  }

  async migrate(limit = 100) {
    const rows = await this.users.find({ funding: { $exists: false }, $or: [{ coins: { $gt: 0 } }, { diamonds: { $gt: 0 } }] })
      .sort({ _id: 1 }).limit(limit).select('_id').lean();
    let migrated = 0;
    for (const row of rows) {
      const changed = await this.users.db.transaction(async session => {
        const owner = await this.users.findOne({ _id: row._id, funding: { $exists: false } })
          .select('coins diamonds +funding').session(session);
        if (!owner) return false;
        await saveFunding(this.users.db, session, owner, funding(owner));
        return true;
      });
      if (changed) migrated++;
    }
    return { migrated, batchFull: rows.length === limit };
  }

  async flagRefund(error: RefundReview, adminId: string, requestId: string) {
    await this.reviews.updateOne({ _id: 'refund:' + error.giftId },
      { $setOnInsert: { user: error.recipient, reason: error.message, details: { adminId, requestId, giftId: error.giftId } } },
      { upsert: true });
  }

  list(page: number) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) throw new BadRequestException('Invalid page');
    return this.reviews.find().sort({ _id: 1 }).skip((page - 1) * 50).limit(50).lean();
  }

  private utcDate(value: string) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new BadRequestException('Dates must use YYYY-MM-DD');
    }
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
      throw new BadRequestException('Invalid earnings date');
    }
    return date;
  }
}
