import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

@Schema({ timestamps: true })
export class PkRewardEntitlement extends Document {
  @Prop({ type: String, required: true, immutable: true })
  roundKey: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'BroadcastPkBattle', default: null, immutable: true })
  battleId?: string | null;

  @Prop({ type: String, required: true, immutable: true, select: false })
  financialPkId: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true, immutable: true })
  beneficiary: string;

  @Prop({ type: String, enum: ['win_streak', 'victory_diamonds', 'streak_diamonds', 'streak_xp', 'streak_badge', 'mvp_xp'], required: true, immutable: true })
  kind: 'win_streak' | 'victory_diamonds' | 'streak_diamonds' | 'streak_xp' | 'streak_badge' | 'mvp_xp';

  @Prop({ type: Number, default: null, min: 0 })
  amount?: number | null;

  @Prop({ type: String, default: null })
  badge?: string | null;

  @Prop({ type: String, default: null })
  label?: string | null;

  @Prop({ type: String, enum: ['pending', 'paid'], default: 'pending', required: true, index: true })
  status: 'pending' | 'paid';

  @Prop({ type: Date, default: null })
  paidAt?: Date | null;

  @Prop({ type: Number, default: 0 })
  attempts: number;

  @Prop({ type: Date, default: null })
  nextAttemptAt?: Date | null;

  @Prop({ type: String, default: null, select: false })
  lastError?: string | null;
}

export const PkRewardEntitlementSchema = SchemaFactory.createForClass(PkRewardEntitlement);
PkRewardEntitlementSchema.index({ roundKey: 1, beneficiary: 1, kind: 1 }, { unique: true });
PkRewardEntitlementSchema.index({ status: 1, nextAttemptAt: 1, createdAt: 1 });
