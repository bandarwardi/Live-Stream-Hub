import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

@Schema({ timestamps: true })
export class RoomInvitation extends Document {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'VoiceRoom', required: true, index: true })
  roomId: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true, index: true })
  inviter: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true, index: true })
  recipient: string;

  @Prop({ type: String, enum: ['room', 'seat'], required: true })
  type: 'room' | 'seat';

  @Prop({ type: Number, default: null, min: 1 })
  seatIndex: number | null;

  @Prop({ type: String, required: true })
  roomTitle: string;

  @Prop({ type: String, default: null })
  roomCoverUrl: string | null;

  @Prop({ type: String, enum: ['pending', 'accepting', 'accepted', 'rejected', 'cancelled', 'expired'], default: 'pending', index: true })
  status: 'pending' | 'accepting' | 'accepted' | 'rejected' | 'cancelled' | 'expired';

  @Prop({ type: Date, required: true, index: true })
  expiresAt: Date;
}

export const RoomInvitationSchema = SchemaFactory.createForClass(RoomInvitation);
RoomInvitationSchema.index({ recipient: 1, status: 1, createdAt: -1 });
RoomInvitationSchema.index({ roomId: 1, recipient: 1, status: 1 });
