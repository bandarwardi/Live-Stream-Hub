import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema, Types } from 'mongoose';

@Schema({ timestamps: true })
export class InventoryItem extends Document {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true, index: true })
  user: Types.ObjectId | string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'StoreItem', default: null })
  storeItem?: Types.ObjectId | string | null;

  @Prop({ required: true })
  itemId: string;

  @Prop({ required: true, maxlength: 100 })
  name: string;

  @Prop({ required: true, enum: ['frame', 'entry_effect', 'chat_bubble'] })
  type: string;

  @Prop({ type: String, default: null })
  imageUrl?: string | null;

  @Prop({ type: String, default: null })
  animationUrl?: string | null;

  @Prop({ default: 0, min: 0 })
  durationDays: number;

  @Prop({ default: false })
  isPermanent: boolean;

  @Prop({ required: true })
  unlockedAt: Date;

  @Prop({ type: Date, default: null })
  expiresAt: Date | null;

  @Prop({ required: true, enum: ['purchase', 'gift', 'level_reward', 'pk_reward', 'admin_grant', 'legacy'] })
  source: string;

  @Prop({ required: true })
  grantId: string;

  @Prop({ type: String, default: null })
  transactionId?: string | null;

  @Prop({ type: String, enum: ['active', 'expired', 'revoked', 'superseded'], default: 'active', index: true })
  status: string;

  @Prop({ type: [Number], default: [] })
  notifiedExpirationDays: number[];
}

export const InventoryItemSchema = SchemaFactory.createForClass(InventoryItem);
InventoryItemSchema.index({ status: 1, expiresAt: 1 });
InventoryItemSchema.index({ user: 1, grantId: 1 }, { unique: true });
InventoryItemSchema.index({ user: 1, itemId: 1, status: 1, expiresAt: 1 });
