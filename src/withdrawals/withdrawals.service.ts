import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { createHash } from 'crypto';
import { User } from '../users/schemas/user.schema';
import { Transaction } from '../transactions/schemas/transaction.schema';
import { funding, HeldLot, releaseEarnedDiamonds, reserveEarnedDiamonds, saveFunding } from '../earnings/funding';
import { SettingsService } from '../settings/settings.service';
import { PayoutMethodsService } from '../payout-methods/payout-methods.service';
import { CreateWithdrawalDto, WithdrawalQuoteDto } from './dto/withdrawal.dto';
import { Withdrawal } from './schemas/withdrawal.schema';
import { NotificationsService } from '../notifications/notifications.service';

type Policy = {
  enabled: boolean;
  currency: 'USD';
  diamondsPerUsd: number;
  minimumDiamonds: number;
  maximumUsdCents: number;
  dailyLimitUsdCents: number;
  monthlyLimitUsdCents: number;
  feeBps: number;
  settlementDays: number;
  maxOpenRequests: number;
  requireVerifiedAccount: boolean;
  version: string;
};

const activeStatuses = ['pending', 'under_review', 'approved', 'processing', 'reconciliation_required'] as const;
const quotaStatuses = [...activeStatuses, 'paid'] as const;

@Injectable()
export class WithdrawalsService {
  constructor(
    @InjectModel(Withdrawal.name) private readonly withdrawals: Model<Withdrawal>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Transaction.name) private readonly ledger: Model<Transaction>,
    private readonly settingsService: SettingsService,
    private readonly payoutMethods: PayoutMethodsService,
    private readonly notifications: NotificationsService,
  ) {}

  async settings(userId: string) {
    this.validateUserId(userId);
    const [policy, owner] = await Promise.all([
      this.readPolicy(),
      this.users.findOne({ _id: userId, isDeleted: { $ne: true }, isBanned: { $ne: true } })
        .select('coins diamonds +funding +payoutIdentityVerified').lean(),
    ]);
    if (!owner) throw new NotFoundException('Account unavailable');
    const state = funding(owner);
    return { enabled: policy.enabled, currency: policy.currency, diamondsPerUsd: policy.diamondsPerUsd,
      minimumDiamonds: policy.minimumDiamonds, maximumUsdCents: policy.maximumUsdCents,
      dailyLimitUsdCents: policy.dailyLimitUsdCents, monthlyLimitUsdCents: policy.monthlyLimitUsdCents,
      feeBps: policy.feeBps, settlementDays: policy.settlementDays, maxOpenRequests: policy.maxOpenRequests,
      requireVerifiedAccount: policy.requireVerifiedAccount,
      accountVerified: owner.payoutIdentityVerified === true, availableDiamonds: state.diamonds.earned ?? 0 };
  }

  async quote(userId: string, input: WithdrawalQuoteDto, session: ClientSession | null = null) {
    this.validateUserId(userId);
    if (!Number.isSafeInteger(input?.diamonds) || input.diamonds <= 0) throw new BadRequestException('Invalid withdrawal amount');
    const { policy: _policy, ...result } = await this.buildQuote(userId, input.diamonds, session);
    return result;
  }

  async create(userId: string, input: CreateWithdrawalDto) {
    this.validateUserId(userId);
    if (!input || !/^[A-Za-z0-9_-]{12,128}$/.test(input.requestId ?? '') ||
        !Types.ObjectId.isValid(input.payoutMethodId) || !/^[a-f0-9]{64}$/.test(input.policyVersion ?? '') ||
        !Number.isSafeInteger(input.diamonds) || input.diamonds <= 0) {
      throw new BadRequestException('Invalid withdrawal request');
    }
    const fingerprint = this.fingerprint(userId, input);
    const replay = async (session: ClientSession | null) => {
      const previous = await this.withdrawals.findOne({ user: userId, requestId: input.requestId })
        .select('+fingerprint').session(session).exec();
      if (!previous) return null;
      if (previous.fingerprint !== fingerprint) throw new ConflictException('This request ID belongs to another withdrawal');
      return { withdrawal: this.present(previous), replayed: true };
    };

    try {
      const result = await this.withdrawals.db.transaction(async session => {
        const previous = await replay(session);
        if (previous) return previous;
        const quote = await this.buildQuote(userId, input.diamonds, session);
        if (quote.policyVersion !== input.policyVersion) throw new ConflictException('Withdrawal policy changed. Review the quote again.');
        if (!quote.canSubmit) this.throwQuoteFailure(quote.reasons);

        const owner = await this.users.findOne({ _id: userId, isDeleted: { $ne: true }, isBanned: { $ne: true } })
          .select('coins diamonds +funding +payoutIdentityVerified').session(session);
        if (!owner) throw new ForbiddenException('Account unavailable');
        if (quote.policy.requireVerifiedAccount && owner.payoutIdentityVerified !== true) {
          throw new ForbiddenException('Financial identity verification is required before withdrawal');
        }
        const state = funding(owner);
        const heldLots = await reserveEarnedDiamonds(this.withdrawals.db, session, userId, state, input.diamonds);
        await saveFunding(this.withdrawals.db, session, owner, state);

        const destination = await this.payoutMethods.snapshotForWithdrawal(userId, input.payoutMethodId, session);
        const withdrawal = await new this.withdrawals({
          user: userId, requestId: input.requestId, fingerprint, payoutMethod: input.payoutMethodId,
          destinationSnapshot: destination.destinationSnapshot, destinationSummary: {
            type: destination.type, label: destination.label, maskedDestination: destination.maskedDestination,
            verificationStatus: destination.verificationStatus,
          }, heldLots, diamonds: quote.diamonds, currency: quote.currency,
          diamondsPerUsd: quote.diamondsPerUsd, grossAmountMinor: quote.grossAmountMinor,
          feeBps: quote.feeBps, feeAmountMinor: quote.feeAmountMinor, netAmountMinor: quote.netAmountMinor,
          policyVersion: quote.policyVersion, status: 'pending',
        }).save({ session });
        await new this.ledger({
          user: userId, amount: -input.diamonds, currency: 'diamonds', type: 'withdrawal',
          status: 'pending', source: 'cash_withdrawal', requestId: input.requestId,
          operationId: String(withdrawal._id), referenceId: String(withdrawal._id),
          withdrawalId: String(withdrawal._id), balanceBefore: owner.diamonds,
          balanceAfter: owner.diamonds, description: `Withdrawal request ${input.requestId}`,
        }).save({ session });
        return { withdrawal: this.present(withdrawal), replayed: false };
      }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
      if (result.withdrawal) {
        const withdrawalId = result.withdrawal.id;
        const status = result.withdrawal.status;
        await this.notifications.notifyWithdrawalStatus(userId, withdrawalId, status);
        this.notifications.emitFinancialStateChanged({
          userId, kind: 'withdrawal', withdrawalId, status,
          refreshWallet: ['pending', 'paid', 'rejected', 'cancelled', 'failed'].includes(status),
        });
      }
      return result;
    } catch (error) {
      if ((error as any)?.code === 11000) {
        const previous = await replay(null);
        if (previous) return previous;
        throw new ConflictException('A withdrawal with this request ID already exists');
      }
      const previous = await replay(null);
      if (previous) return previous;
      throw error;
    }
  }

  async list(userId: string, page = 1, limit = 20) {
    this.validateUserId(userId);
    this.validatePage(page, limit);
    const [items, total] = await Promise.all([
      this.withdrawals.find({ user: userId }).sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit).limit(limit).exec(),
      this.withdrawals.countDocuments({ user: userId }),
    ]);
    return { data: items.map(row => this.present(row)), page, limit, total };
  }

  async get(userId: string, id: string) {
    this.validateUserId(userId);
    this.validateWithdrawalId(id);
    const row = await this.withdrawals.findOne({ _id: id, user: userId }).exec();
    if (!row) throw new NotFoundException('Withdrawal not found');
    return this.present(row);
  }

  async getByRequestId(userId: string, requestId: string) {
    this.validateUserId(userId);
    if (!/^[A-Za-z0-9_-]{12,128}$/.test(requestId ?? '')) throw new BadRequestException('Invalid withdrawal request ID');
    const row = await this.withdrawals.findOne({ user: userId, requestId }).exec();
    return { withdrawal: row ? this.present(row) : null };
  }

  async cancel(userId: string, id: string) {
    this.validateUserId(userId);
    this.validateWithdrawalId(id);
    const result = await this.withdrawals.db.transaction(async session => {
      const withdrawal = await this.withdrawals.findOne({ _id: id, user: userId }).select('+heldLots').session(session);
      if (!withdrawal) throw new NotFoundException('Withdrawal not found');
      if (withdrawal.status === 'cancelled') return this.present(withdrawal);
      if (withdrawal.status !== 'pending') throw new ConflictException('This withdrawal can no longer be cancelled');

      const owner = await this.users.findOne({ _id: userId, isDeleted: { $ne: true } })
        .select('coins diamonds +funding').session(session);
      if (!owner) throw new ConflictException('Withdrawal account needs review');
      const state = funding(owner);
      const released = await releaseEarnedDiamonds(this.withdrawals.db, session, userId, state,
        (withdrawal.heldLots ?? []) as HeldLot[]);
      if (released !== withdrawal.diamonds) throw new ConflictException('Withdrawal hold amount does not match');
      await saveFunding(this.withdrawals.db, session, owner, state);
      withdrawal.status = 'cancelled';
      withdrawal.cancelledAt = new Date();
      await withdrawal.save({ session });
      const ledgerResult = await this.ledger.updateOne({ withdrawalId: id, status: 'pending' },
        { $set: { status: 'failed' } }, { session });
      if (ledgerResult.modifiedCount !== 1) throw new ConflictException('Withdrawal ledger entry needs review');
      return this.present(withdrawal);
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
    if (result.status === 'cancelled') {
      await this.notifications.notifyWithdrawalStatus(userId, result.id, 'cancelled');
      this.notifications.emitFinancialStateChanged({
        userId, kind: 'withdrawal', withdrawalId: result.id, status: 'cancelled', refreshWallet: true,
      });
    }
    return result;
  }

  private async buildQuote(userId: string, diamonds: number, session: ClientSession | null) {
    const policy = await this.readPolicy(session);
    const owner = await this.users.findOne({ _id: userId, isDeleted: { $ne: true }, isBanned: { $ne: true } })
      .select('coins diamonds +funding +payoutIdentityVerified').session(session).lean();
    if (!owner) throw new NotFoundException('Account unavailable');
    const state = funding(owner);
    const availableDiamonds = state.diamonds.earned ?? 0;
    const grossNumerator = BigInt(diamonds) * 100n;
    const rate = BigInt(policy.diamondsPerUsd);
    const divisible = grossNumerator % rate === 0n;
    const grossAmountMinor = divisible ? Number(grossNumerator / rate) : 0;
    if (!Number.isSafeInteger(grossAmountMinor)) throw new BadRequestException('Withdrawal amount is too large');
    const feeAmountMinor = Number(BigInt(grossAmountMinor) * BigInt(policy.feeBps) / 10000n);
    const netAmountMinor = grossAmountMinor - feeAmountMinor;
    const usage = await this.usage(userId, session);
    const reasons: string[] = [];
    if (!policy.enabled) reasons.push('withdrawals_disabled');
    if (policy.requireVerifiedAccount && owner.payoutIdentityVerified !== true) reasons.push('financial_identity_unverified');
    if (diamonds < policy.minimumDiamonds) reasons.push('below_minimum');
    if (!divisible) reasons.push('amount_not_representable');
    if (grossAmountMinor > policy.maximumUsdCents) reasons.push('above_request_limit');
    if (diamonds > availableDiamonds) reasons.push('insufficient_eligible_balance');
    if (usage.openRequests >= policy.maxOpenRequests) reasons.push('open_request_limit');
    if (usage.dailyUsdCents + grossAmountMinor > policy.dailyLimitUsdCents) reasons.push('daily_limit');
    if (usage.monthlyUsdCents + grossAmountMinor > policy.monthlyLimitUsdCents) reasons.push('monthly_limit');
    return { enabled: policy.enabled, canSubmit: reasons.length === 0, reasons, currency: policy.currency,
      diamonds, availableDiamonds, diamondsPerUsd: policy.diamondsPerUsd,
      grossAmountMinor, feeBps: policy.feeBps, feeAmountMinor, netAmountMinor,
      grossAmount: this.money(grossAmountMinor), feeAmount: this.money(feeAmountMinor), netAmount: this.money(netAmountMinor),
      dailyUsdCentsUsed: usage.dailyUsdCents, monthlyUsdCentsUsed: usage.monthlyUsdCents,
      dailyUsdCentsRemaining: Math.max(0, policy.dailyLimitUsdCents - usage.dailyUsdCents),
      monthlyUsdCentsRemaining: Math.max(0, policy.monthlyLimitUsdCents - usage.monthlyUsdCents),
      openRequests: usage.openRequests, policyVersion: policy.version, policy };
  }

  private async readPolicy(session: ClientSession | null = null): Promise<Policy> {
    const defaults = { enabled: false, currency: 'USD', diamondsPerUsd: 1000, minimumDiamonds: 5000,
      maximumUsdCents: 50000, dailyLimitUsdCents: 100000, monthlyLimitUsdCents: 500000,
      feeBps: 0, settlementDays: 7, maxOpenRequests: 1, requireVerifiedAccount: true };
    let raw: any = defaults;
    try { raw = (await this.settingsService.findByKey('withdrawal_policy', session ?? undefined)).value; }
    catch (error) { if (!(error instanceof NotFoundException)) throw error; }
    const policy = { ...defaults, ...raw };
    const integerFields = ['diamondsPerUsd', 'minimumDiamonds', 'maximumUsdCents', 'dailyLimitUsdCents',
      'monthlyLimitUsdCents', 'feeBps', 'settlementDays', 'maxOpenRequests'] as const;
    if (policy.currency !== 'USD' || typeof policy.enabled !== 'boolean' || typeof policy.requireVerifiedAccount !== 'boolean' ||
        integerFields.some(key => !Number.isSafeInteger(policy[key]) || policy[key] < 0) ||
        policy.diamondsPerUsd < 100 || policy.minimumDiamonds < 1 || policy.maximumUsdCents < 1 ||
        policy.dailyLimitUsdCents < policy.maximumUsdCents || policy.monthlyLimitUsdCents < policy.dailyLimitUsdCents ||
        policy.feeBps >= 10000 || policy.settlementDays > 365 || policy.maxOpenRequests < 1 ||
        policy.diamondsPerUsd % 100 !== 0) {
      throw new ConflictException('Withdrawal policy is invalid and needs administrator review');
    }
    const version = createHash('sha256').update(JSON.stringify(Object.fromEntries(
      [...Object.keys(defaults)].map(key => [key, policy[key]]),
    ))).digest('hex');
    return { ...policy, version } as Policy;
  }

  private async usage(userId: string, session: ClientSession | null) {
    const now = new Date();
    const dayStart = new Date(now); dayStart.setUTCHours(0, 0, 0, 0);
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [daily, monthly, openRequests] = await Promise.all([
      this.withdrawals.aggregate([{ $match: { user: new Types.ObjectId(userId), status: { $in: quotaStatuses }, createdAt: { $gte: dayStart } } },
        { $group: { _id: null, amount: { $sum: '$grossAmountMinor' } } }]).session(session).exec(),
      this.withdrawals.aggregate([{ $match: { user: new Types.ObjectId(userId), status: { $in: quotaStatuses }, createdAt: { $gte: monthStart } } },
        { $group: { _id: null, amount: { $sum: '$grossAmountMinor' } } }]).session(session).exec(),
      this.withdrawals.countDocuments({ user: userId, status: { $in: activeStatuses } }).session(session),
    ]);
    return { dailyUsdCents: daily[0]?.amount ?? 0, monthlyUsdCents: monthly[0]?.amount ?? 0, openRequests };
  }

  private fingerprint(userId: string, input: CreateWithdrawalDto) {
    return createHash('sha256').update(JSON.stringify([userId, input.requestId, input.payoutMethodId,
      input.diamonds, input.policyVersion])).digest('hex');
  }

  private throwQuoteFailure(reasons: string[]): never {
    if (reasons.includes('withdrawals_disabled')) throw new ConflictException('Cash withdrawals are currently disabled');
    if (reasons.includes('financial_identity_unverified')) throw new ForbiddenException('Financial identity verification is required');
    throw new ConflictException({ message: 'Withdrawal is not eligible under the current balance or limits', reasons });
  }

  private money(minor: number) { return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`; }

  private present(row: Withdrawal) {
    const timeline = [
      { status: 'pending', at: row.createdAt },
      ...(row.reviewedAt ? [{ status: 'under_review', at: row.reviewedAt }] : []),
      ...(row.approvedAt ? [{ status: 'approved', at: row.approvedAt }] : []),
      ...(row.processingAt ? [{ status: 'processing', at: row.processingAt }] : []),
      ...(row.paidAt ? [{ status: 'paid', at: row.paidAt }] : []),
      ...(row.rejectedAt ? [{ status: 'rejected', at: row.rejectedAt }] : []),
      ...(row.cancelledAt ? [{ status: 'cancelled', at: row.cancelledAt }] : []),
      ...(row.failedAt ? [{ status: 'failed', at: row.failedAt }] : []),
      ...(row.reconciliationRequiredAt ? [{ status: 'reconciliation_required', at: row.reconciliationRequiredAt }] : []),
    ];
    return { id: String(row._id), requestId: row.requestId, payoutMethodId: String(row.payoutMethod),
      destination: row.destinationSummary,
      diamonds: row.diamonds, currency: row.currency, diamondsPerUsd: row.diamondsPerUsd,
      grossAmountMinor: row.grossAmountMinor, feeBps: row.feeBps, feeAmountMinor: row.feeAmountMinor,
      netAmountMinor: row.netAmountMinor, status: row.status, policyVersion: row.policyVersion,
      createdAt: row.createdAt, updatedAt: row.updatedAt, cancelledAt: row.cancelledAt,
      reviewedAt: row.reviewedAt, approvedAt: row.approvedAt, processingAt: row.processingAt,
      paidAt: row.paidAt, rejectedAt: row.rejectedAt, failedAt: row.failedAt,
      reconciliationRequiredAt: row.reconciliationRequiredAt, timeline,
      reason: row.rejectionReason ?? row.failureReason ?? row.reconciliationReason,
      paymentReference: row.paymentReference,
      canCancel: row.status === 'pending' };
  }

  private validateUserId(id: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid user ID');
  }
  private validateWithdrawalId(id: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid withdrawal ID');
  }
  private validatePage(page: number, limit: number) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000 || ![10, 20, 50].includes(limit)) {
      throw new BadRequestException('Invalid pagination');
    }
  }
}
