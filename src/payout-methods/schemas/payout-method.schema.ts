import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

@Schema({ timestamps: true })
export class PayoutMethod extends Document {
  createdAt: Date;
  updatedAt: Date;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true, index: true })
  owner: string;

  @Prop({ required: true, enum: ['bank', 'paypal', 'local_wallet'] })
  type: string;

  @Prop({ required: true, maxlength: 80 })
  label: string;

  @Prop({ required: true, select: false })
  encryptedDetails: string;

  @Prop({ required: true, select: false })
  iv: string;

  @Prop({ required: true, select: false })
  authTag: string;

  @Prop({ required: true, default: 1 })
  keyVersion: number;

  @Prop({ required: true, maxlength: 16 })
  maskedDestination: string;

  @Prop({ default: 'unverified', enum: ['unverified', 'pending', 'verified'] })
  verificationStatus: string;

  @Prop({ default: false })
  isDefault: boolean;

  @Prop({ default: false, select: false })
  isDeleted: boolean;
}

export const PayoutMethodSchema = SchemaFactory.createForClass(PayoutMethod);
PayoutMethodSchema.index({ owner: 1, isDefault: 1 }, {
  unique: true,
  partialFilterExpression: { isDefault: true, isDeleted: false },
  name: 'one_active_default_payout_method_per_user',
});
PayoutMethodSchema.index({ owner: 1, isDeleted: 1, createdAt: -1 });
