import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

@Schema({ _id: false })
export class HeldEarningLot {
  @Prop({ required: true }) earningId: string;
  @Prop({ required: true, min: 1 }) amount: number;
}
export const HeldEarningLotSchema = SchemaFactory.createForClass(HeldEarningLot);

@Schema({ timestamps: true })
export class Withdrawal extends Document {
  createdAt: Date;
  updatedAt: Date;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  user: string;

  @Prop({ required: true, maxlength: 128 })
  requestId: string;

  @Prop({ required: true, select: false })
  fingerprint: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'PayoutMethod', required: true })
  payoutMethod: string;

  @Prop({ type: MongooseSchema.Types.Mixed, required: true, select: false })
  destinationSnapshot: Record<string, unknown>;

  @Prop({ type: MongooseSchema.Types.Mixed, required: true })
  destinationSummary: Record<string, unknown>;

  @Prop({ type: [HeldEarningLotSchema], default: [], select: false })
  heldLots: HeldEarningLot[];

  @Prop({ required: true, min: 1 })
  diamonds: number;

  @Prop({ required: true, enum: ['USD'] })
  currency: string;

  @Prop({ required: true, min: 1 })
  diamondsPerUsd: number;

  @Prop({ required: true, min: 0 })
  grossAmountMinor: number;

  @Prop({ required: true, min: 0, max: 10000 })
  feeBps: number;

  @Prop({ required: true, min: 0 })
  feeAmountMinor: number;

  @Prop({ required: true, min: 0 })
  netAmountMinor: number;

  @Prop({ required: true })
  policyVersion: string;

  @Prop({ required: true, enum: [
    'pending', 'under_review', 'approved', 'processing', 'paid', 'rejected',
    'cancelled', 'failed', 'reconciliation_required',
  ], default: 'pending' })
  status: string;

  @Prop({ type: Date }) cancelledAt?: Date;

  @Prop({ type: String }) reviewedBy?: string;
  @Prop({ type: Date }) reviewedAt?: Date;
  @Prop({ type: Date }) approvedAt?: Date;
  @Prop({ type: String }) approvedBy?: string;
  @Prop({ type: Date }) rejectedAt?: Date;
  @Prop({ type: String }) rejectedBy?: string;
  @Prop({ type: String, maxlength: 500 }) rejectionReason?: string;
  @Prop({ type: Date }) processingAt?: Date;
  @Prop({ type: String }) processingBy?: string;
  @Prop({ type: String, maxlength: 200 }) paymentReference?: string;
  @Prop({ type: String, maxlength: 1000 }) paymentProofReference?: string;
  @Prop({ type: Date }) paidAt?: Date;
  @Prop({ type: String }) paidBy?: string;
  @Prop({ type: Date }) failedAt?: Date;
  @Prop({ type: String }) failedBy?: string;
  @Prop({ type: String, maxlength: 500 }) failureReason?: string;
  @Prop({ type: Date }) reconciliationRequiredAt?: Date;
  @Prop({ type: String }) reconciliationRequiredBy?: string;
  @Prop({ type: String, maxlength: 500 }) reconciliationReason?: string;
}

export const WithdrawalSchema = SchemaFactory.createForClass(Withdrawal);
WithdrawalSchema.index({ user: 1, requestId: 1 }, { unique: true, name: 'withdrawal_user_request_id' });
WithdrawalSchema.index({ user: 1, createdAt: -1, _id: -1 });
WithdrawalSchema.index({ status: 1, createdAt: -1 });
