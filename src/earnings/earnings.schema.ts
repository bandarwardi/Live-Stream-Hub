import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { Coins } from './funding';

@Schema({ timestamps: true })
export class Earning {
  // The sender's ledger id is also the unique entitlement key.
  @Prop({ type: String, required: true }) _id: string;
  @Prop({ required: true }) user: string;
  @Prop({ required: true }) source: string;
  @Prop({ type: Object, required: true }) coinSources: Coins;
  @Prop({ required: true }) unitPrice: number;
  @Prop({ required: true }) gross: number;
  @Prop({ required: true, default: 1 }) diamondsPerCoin: number;
  @Prop({ required: true }) commissionBps: number;
  @Prop({ required: true }) commissionDiamonds: number;
  @Prop({ required: true }) eligible: number;
  @Prop({ required: true }) bonus: number;
  @Prop({ required: true }) remainingBonus: number;
  @Prop({ required: true }) remainingEligible: number;
  @Prop({ required: true, enum: ['bonus','pending','earned','frozen','paid','refunded'] }) status: string;
  @Prop({ type: Date }) dueAt?: Date;
  @Prop({ type: Date }) settledAt?: Date;
  @Prop({ type: String }) refundId?: string;
}
export const EarningSchema = SchemaFactory.createForClass(Earning);
EarningSchema.index({ status: 1, dueAt: 1 });
EarningSchema.index({ user: 1, createdAt: 1, _id: 1 });
EarningSchema.index({ user: 1, status: 1, settledAt: 1, _id: 1 });

@Schema({ timestamps: true })
export class EarningsReview {
  @Prop({ type: String, required: true }) _id: string;
  @Prop({ required: true }) user: string;
  @Prop({ required: true }) reason: string;
  @Prop({ type: Object }) details: Record<string, unknown>;
}
export const EarningsReviewSchema = SchemaFactory.createForClass(EarningsReview);
