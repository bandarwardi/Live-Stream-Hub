import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

@Schema({ timestamps: true })
export class VoiceRoomPk extends Document {
  @Prop({ type: [MongooseSchema.Types.ObjectId], ref: 'VoiceRoom', select: false })
  roomLocks: string[];

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'VoiceRoom', required: true })
  roomA: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'VoiceRoom', required: true })
  roomB: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  hostA: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  hostB: string;

  @Prop({ type: String, enum: ['invited', 'active', 'declined', 'ended', 'expired'], required: true })
  status: 'invited' | 'active' | 'declined' | 'ended' | 'expired';

  @Prop({ type: Date, default: null }) inviteExpiresAt: Date | null;
  @Prop({ type: Date, default: null }) startedAt: Date | null;
  @Prop({ type: Date, default: null }) endsAt: Date | null;
  @Prop({ type: Date, default: null }) endedAt: Date | null;
  @Prop({ type: String, default: null }) roomTitleA: string | null;
  @Prop({ type: String, default: null }) roomTitleB: string | null;
  createdAt?: Date;
  @Prop({ type: Number, default: 600 }) durationSeconds: number;

  @Prop({ type: { hostA: { type: Number, default: 0 }, hostB: { type: Number, default: 0 } }, default: () => ({ hostA: 0, hostB: 0 }) })
  scores: { hostA: number; hostB: number };

  @Prop({ type: String, enum: ['hostA', 'hostB', 'draw', 'cancelled', null], default: null })
  result: 'hostA' | 'hostB' | 'draw' | 'cancelled' | null;

  @Prop({ type: String, default: null }) endReason: string | null;
}

export const VoiceRoomPkSchema = SchemaFactory.createForClass(VoiceRoomPk);
VoiceRoomPkSchema.index({ roomLocks: 1 }, { unique: true, sparse: true });
VoiceRoomPkSchema.index({ roomA: 1, roomB: 1, createdAt: -1 });
VoiceRoomPkSchema.index({ status: 1, endsAt: 1, inviteExpiresAt: 1 });
for (const field of ['roomA', 'roomB', 'hostA', 'hostB']) VoiceRoomPkSchema.index({ [field]: 1, status: 1, _id: -1 });
