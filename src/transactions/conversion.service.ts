import { apply, convertible, fraction, funding, LotDebit, saveFunding, spendDiamonds } from '../earnings/funding';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, UnprocessableEntityException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { createHash } from 'crypto';
import { ClientSession, Model, Types } from 'mongoose';
import { User } from '../users/schemas/user.schema';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/schemas/notification.schema';
import { Transaction } from './schemas/transaction.schema';
import { ConversionPolicy, initialPolicy, validPolicy } from './schemas/conversion-policy.schema';
import { ConversionPolicyDto, ConvertDiamondsDto, QuoteDto } from './dto/convert-diamonds.dto';
import { TransactionsService } from './transactions.service';
import { Entry, validConversionPair } from './ledger-audit';

const active = { isDeleted: { $ne: true }, isBanned: { $ne: true } };

function accountId(id: string) {
  if (typeof id !== 'string' || !Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid account');
  return id.toLowerCase();
}

function operation(user: string, request: string) {
  if (typeof request !== 'string' || !/^[A-Za-z0-9_-]{12,128}$/.test(request)) throw new BadRequestException('Invalid request');
  return createHash('sha256').update('conversion:' + user + ':' + request).digest('hex').slice(0, 24);
}

@Injectable()
export class ConversionService {
  private readonly log = new Logger(ConversionService.name);

  constructor(
    @InjectModel(Transaction.name) private readonly ledger: Model<Transaction>,
    @InjectModel(ConversionPolicy.name) private readonly policies: Model<ConversionPolicy>,
    @InjectModel(User.name) private readonly users: Model<User>,
    private readonly transactions: TransactionsService,
    private readonly notifications: NotificationsService,
  ) {}

  async history() {
    const changes = await this.policies.find().sort({ version: -1 }).limit(30).lean();
    return { current: changes[0] ?? initialPolicy, changes };
  }

  async configure(actor: string, input: ConversionPolicyDto) {
    if (!input || !validPolicy(input)) throw new BadRequestException('راجع السعر والحدود ومضاعفات وحدة التحويل');
    const { version, enabled, rateCoins, rateDiamonds, minimum, maximum, dailyLimit } = input;
    const current = await this.policies.findOne().sort({ version: -1 }).lean();
    if (version !== (current?.version ?? 0)) throw new ConflictException('تغيرت الإعدادات، أعد تحميل الصفحة');
    try {
      return await this.policies.create({ version: version + 1, actorId: accountId(actor), enabled,
        rateCoins, rateDiamonds, minimum, maximum, dailyLimit });
    } catch (e) {
      if (e?.code === 11000) throw new ConflictException('حفظ مدير آخر تعديلاً، أعد تحميل الصفحة');
      throw e;
    }
  }

  async settings(id: string, session: ClientSession | null = null, now = new Date()) {
    const user = accountId(id);
    const owner = await this.users.findOne({ _id: user, ...active }).select('coins diamonds +funding').session(session).lean();
    if (!owner) throw new ForbiddenException('Account unavailable');
    const policy = await this.policies.findOne().sort({ version: -1 }).session(session).lean();
    const balances = { accountId: user, diamonds: owner.diamonds, coins: owner.coins };
    if (!policy || !policy.enabled || !validPolicy(policy) || policy.version < 1) {
      return { ...balances, enabled: false as const };
    }
    const { version, rateDiamonds, rateCoins, minimum, maximum, dailyLimit } = policy;
    const start = new Date(now);
    start.setUTCHours(0, 0, 0, 0);
    const resetAt = new Date(start.getTime() + 86400000);
    const [totals] = await this.ledger.aggregate<{ used: number }>([
      { $match: { user: owner._id, type: 'conversion', currency: 'diamonds', status: 'completed',
        createdAt: { $gte: start, $lt: resetAt } } },
      { $group: { _id: null, used: { $sum: { $abs: '$amount' } } } },
    ]).session(session);
    const used = totals?.used ?? 0;
    if (![used, owner.diamonds, owner.coins].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw new ConflictException('Wallet needs review');
    }
    const remaining = Math.max(0, dailyLimit - used);
    const units = Math.min(Math.floor(Math.min(convertible(funding(owner).diamonds), remaining, maximum) / rateDiamonds),
      Math.floor((Number.MAX_SAFE_INTEGER - owner.coins) / rateCoins));
    const available = units * rateDiamonds;
    return { ...balances, enabled: true as const, version, rateDiamonds, rateCoins, minimum, maximum,
      dailyLimit, remaining, resetAt, available: available >= minimum ? available : 0 };
  }

  async quote(id: string, input: QuoteDto, session: ClientSession | null = null, now = new Date()) {
    if (accountId(id) !== input?.accountId) throw new ForbiddenException('Account changed');
    const p = await this.settings(id, session, now);
    if (!p.enabled) throw new ConflictException('Conversions are paused');
    const { diamonds } = input;
    if (!Number.isSafeInteger(diamonds) || diamonds < p.minimum || diamonds > p.available || diamonds % p.rateDiamonds) {
      throw new BadRequestException('Check the balance, daily limit and conversion increment');
    }
    const coins = diamonds / p.rateDiamonds * p.rateCoins;
    if (!Number.isSafeInteger(coins) || !Number.isSafeInteger(p.coins + coins)) throw new BadRequestException('Amount too large');
    return { accountId: p.accountId, version: p.version, rateCoins: p.rateCoins, rateDiamonds: p.rateDiamonds,
      diamonds, coins, diamondsAfter: p.diamonds - diamonds, coinsAfter: p.coins + coins };
  }

  async receipt(id: string, requestId: string, session: ClientSession | null = null) {
    const user = accountId(id);
    const operationId = operation(user, requestId);
    const rows = await this.ledger.find({ user, type: 'conversion', $or: [{ operationId }, { requestId }] }).session(session).lean();
    if (!rows.length) return null;
    if (!validConversionPair(rows) || rows[0].requestId !== requestId || rows[0].operationId !== operationId) {
      throw new UnprocessableEntityException('Conversion requires review. Contact support.');
    }
    const debit = rows.find(t => t.currency === 'diamonds')!;
    const credit = rows.find(t => t.currency === 'coins')!;
    return { accountId: user, requestId, operationId, diamonds: -debit.amount, coins: credit.amount,
      version: debit.policyVersion, rateDiamonds: debit.rateDiamonds, rateCoins: debit.rateCoins,
      diamondsAfter: debit.balanceAfter, coinsAfter: credit.balanceAfter, createdAt: debit.createdAt };
  }

  async convert(id: string, input: ConvertDiamondsDto) {
    const user = accountId(id);
    if (user !== input?.accountId) throw new ForbiddenException('Account changed');
    const { requestId, version, diamonds, coins } = input;
    const operationId = operation(user, requestId);
    const replay = async (session: ClientSession | null) => {
      const saved = await this.receipt(user, requestId, session);
      if (saved && (saved.diamonds !== diamonds || saved.coins !== coins || saved.version !== version)) {
        throw new ConflictException('This request ID belongs to another conversion');
      }
      return saved;
    };
    try {
      const result = await this.ledger.db.transaction(async session => {
        const prior = await replay(session);
        if (prior) return { receipt: prior, replayed: true };
        const now = new Date();
        const quote = await this.quote(user, input, session, now);
        if (quote.version !== version || quote.coins !== coins) {
          throw new ConflictException('Conversion settings changed. Review the new quote.');
        }
        // Competing conversions write the same account. A write conflict retries
        // the entire transaction, including the UTC usage aggregation.
        const owner = await this.users.findOneAndUpdate({
          _id: user, ...active, diamonds: { $gte: diamonds }, coins: { $lte: Number.MAX_SAFE_INTEGER - coins },
        }, { $inc: { diamonds: -diamonds, coins } }, { session, returnDocument: 'before' }).select('+funding');
        if (!owner) throw new ConflictException('Balance changed. Review the conversion again.');
        const state = funding(owner);
        const lotDebits: LotDebit[] = [];
        const diamondSources = await spendDiamonds(this.ledger.db, session, user, state, diamonds, lotDebits);
        const convertedEarned = fraction(coins, diamondSources.earned ?? 0, diamonds);
        const coinSources = { convertedEarned, convertedBonus: coins - convertedEarned };
        apply(state.coins, coinSources);
        await saveFunding(this.ledger.db, session, owner, state, coins, -diamonds);
        const common = { user, lotDebits, coinSources, diamondSources, type: 'conversion', source: 'conversion', status: 'completed', requestId,
          operationId, referenceId: operationId, convertedDiamonds: diamonds, totalCoins: coins,
          rateCoins: quote.rateCoins, rateDiamonds: quote.rateDiamonds, policyVersion: version, createdAt: now,
          description: diamonds + ' diamonds → ' + coins + ' coins' };
        await new this.ledger({ ...common, _id: operationId, currency: 'diamonds', amount: -diamonds,
          balanceBefore: owner.diamonds, balanceAfter: quote.diamondsAfter }).save({ session });
        await new this.ledger({ ...common, currency: 'coins', amount: coins,
          balanceBefore: owner.coins, balanceAfter: quote.coinsAfter }).save({ session });
        return { receipt: { ...quote, operationId, requestId, createdAt: now }, replayed: false };
      }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
      if (!result.replayed) {
        try { this.transactions.onWalletChange?.([user]); }
        catch { this.log.warn('Wallet event failed for ' + operationId); }
        void this.notify(user, operationId, requestId, diamonds, coins).catch(() => this.log.warn('Notification pending for ' + operationId));
      }
      return result;
    } catch (error) {
      const prior = await replay(null);
      if (prior) return { receipt: prior, replayed: true };
      throw error;
    }
  }

  private async notify(user: string, op: string, requestId: string, diamonds: number, coins: number) {
    if (await this.users.exists({ _id: user, ...active })) {
      await this.notifications.createAndSendOnce({
        recipientId: user, type: NotificationType.DIAMONDS_CONVERTED, title: 'Conversion complete',
        message: diamonds + ' diamonds converted to ' + coins + ' coins.',
        data: { action: 'conversion_receipt', requestId, accountId: user, diamonds, coins },
      }, 'conversion:' + op);
    }
    await this.ledger.updateOne({ _id: op, type: 'conversion' }, { $set: { notificationSentAt: new Date() } });
  }

  @Cron('*/5 * * * *')
  async retryNotifications() {
    const pending = await this.ledger.find({ type: 'conversion', currency: 'diamonds', status: 'completed',
      notificationSentAt: { $exists: false } }).sort({ createdAt: 1 }).limit(100).lean();
    for (const row of pending) {
      try {
        const receipt = await this.receipt(String(row.user), row.requestId!);
        if (receipt) await this.notify(receipt.accountId, receipt.operationId, receipt.requestId, receipt.diamonds, receipt.coins);
      } catch { this.log.warn('Conversion notice pending for ' + row._id); }
    }
  }

  async report(filters: { userId?: string; operationId?: string; from?: string; to?: string; page?: string }) {
    const page = Number(filters.page ?? 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) throw new BadRequestException('Invalid page');
    const match: Record<string, unknown> = { type: 'conversion' };
    if (filters.userId) match.user = new Types.ObjectId(accountId(filters.userId));
    if (filters.operationId) match.operationId = accountId(filters.operationId);
    const date = (value: string) => {
      const d = new Date(value + 'T00:00:00Z');
      if (typeof value !== 'string' || !Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
        throw new BadRequestException('Invalid date');
      }
      return d;
    };
    if (filters.from || filters.to) match.createdAt = {
      ...(filters.from ? { $gte: date(filters.from) } : {}),
      ...(filters.to ? { $lt: new Date(date(filters.to).getTime() + 86400000) } : {}),
    };
    // Resolve both legs even if the filter matches only one user's side of a broken pair.
    const stream = this.ledger.aggregate([
      { $match: match },
      { $group: { _id: { $ifNull: ['$operationId', '$_id'] }, createdAt: { $max: '$createdAt' }, sample: { $first: '$$ROOT' } } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $lookup: { from: this.ledger.collection.name, localField: '_id', foreignField: 'operationId', as: 'legs' } },
    ]).allowDiskUse(true).cursor<{ sample: Entry; legs: Entry[] }>({ batchSize: 250 });
    const data: Array<Record<string, unknown>> = [];
    const users = new Set<string>();
    let total = 0, discrepancies = 0, diamonds = 0n, coins = 0n;
    for await (const { sample, legs } of stream) {
      const matched = validConversionPair(legs);
      if (matched) {
        diamonds += BigInt(sample.convertedDiamonds!);
        coins += BigInt(sample.totalCoins!);
        users.add(String(sample.user));
      } else discrepancies++;
      if (total++ >= (page - 1) * 25 && data.length < 25) {
        data.push({ userId: String(sample.user), operationId: sample.operationId ?? String(sample._id),
          createdAt: sample.createdAt, diamonds: sample.convertedDiamonds, coins: sample.totalCoins,
          rateDiamonds: sample.rateDiamonds, rateCoins: sample.rateCoins, matched });
      }
    }
    return { data, total, discrepancies, users: users.size, diamonds: diamonds.toString(), coins: coins.toString() };
  }
}
