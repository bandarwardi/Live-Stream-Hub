import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

@Schema({ timestamps: true })
export class Transaction extends Document {
  createdAt: Date;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  user: string;

  @Prop({ required: true })
  amount: number; // positive for gain, negative for spend

  @Prop({
    required: true,
    enum: [
      'deposit',
      'withdrawal',
      'gift_sent',
      'gift_received',
      'store_purchase',
      'conversion',
      'admin_adjustment',
      'reward',
      'refund',
      'other',
    ],
  })
  type: string;

  @Prop({ default: null })
  referenceId: string; // E.g. Stripe charge ID, Gift ID, Broadcast ID

  @Prop({ type: String })
  adminId?: string;

  @Prop({ type: String })
  reversedBy?: string;

  @Prop({ type: String })
  reversalOf?: string;

  @Prop({ type: String })
  operationFingerprint?: string;

  @Prop({ type: String })
  operationId?: string;

  @Prop({ type: Date })
  notificationSentAt?: Date;

  @Prop({ type: String })
  requestId?: string;

  @Prop({ type: String })
  source?: string;

  @Prop({ type: String })
  giftId?: string;

  @Prop({ type: String })
  giftName?: string;

  @Prop({ type: String })
  senderId?: string;

  @Prop({ type: String })
  recipientId?: string;

  @Prop({ type: String })
  currency?: string;

  @Prop({ type: String })
  pkId?: string;

  @Prop({ type: String })
  pkBattleId?: string;

  @Prop({ type: String })
  messageId?: string;

  @Prop({ type: String })
  rewardKind?: string;

  @Prop({ type: Number })
  quantity?: number;

  @Prop({ type: Number })
  unitPrice?: number;

  @Prop({ type: Number })
  totalCoins?: number;

  @Prop({ type: Number })
  convertedDiamonds?: number;

  @Prop({ type: Number })
  rateDiamonds?: number;

  @Prop({ type: Number })
  rateCoins?: number;

  @Prop({ type: Number })
  policyVersion?: number;

  @Prop({ type: Number })
  diamondsGranted?: number;

  @Prop({ type: Object })
  coinSources?: import('../../earnings/funding').Coins;

  @Prop({ type: Object })
  diamondSources?: import('../../earnings/funding').Diamonds;

  @Prop({ type: Number })
  commissionDiamonds?: number;

  @Prop({ type: String })
  earningId?: string;

  @Prop({ type: [Object], default: undefined })
  lotDebits?: import('../../earnings/funding').LotDebit[];

  @Prop({ type: String })
  withdrawalId?: string;

  @Prop({ type: Number })
  balanceBefore?: number;

  @Prop({ type: Number })
  balanceAfter?: number;

  @Prop({ required: true, maxlength: 255 })
  description: string;

  @Prop({
    type: String,
    enum: ['pending', 'completed', 'failed', 'refunded'],
    default: 'completed',
  })
  status: string;
}

export const TransactionSchema = SchemaFactory.createForClass(Transaction);

TransactionSchema.index({ operationId: 1 }, { sparse: true });
TransactionSchema.index({ user: 1, requestId: 1, currency: 1 }, {
  unique: true, partialFilterExpression: { type: 'conversion' }, name: 'conversion_request_leg',
});
TransactionSchema.index({ type: 1, currency: 1, status: 1, notificationSentAt: 1, createdAt: 1 }, {
  partialFilterExpression: { type: 'conversion', currency: 'diamonds' }, name: 'pending_conversion_notices',
});

TransactionSchema.index({ reversalOf: 1 }, { unique: true, sparse: true });

// Stream each account's balance history in chronological order during reconciliation.
TransactionSchema.index({ user: 1, createdAt: 1, _id: 1 });

// Compound indexes for leaderboard aggregations and user transaction history
TransactionSchema.index({ type: 1, status: 1, createdAt: -1, user: 1 });
TransactionSchema.index({ user: 1, type: 1, status: 1, createdAt: -1 });
TransactionSchema.index({ pkBattleId: 1, type: 1, status: 1 });
