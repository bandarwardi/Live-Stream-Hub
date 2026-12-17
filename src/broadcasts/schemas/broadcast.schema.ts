import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

@Schema({ timestamps: true })
export class Broadcast extends Document {
  @Prop({ type: String, uppercase: true, minlength: 2, maxlength: 2 })
  countryCode?: string;

  @Prop({ required: true, maxlength: 200 })
  title: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  broadcaster: string;

  @Prop({ type: String, select: false })
  activeLockKey?: string;

  @Prop({ required: true, unique: true, maxlength: 100 })
  channelName: string;

  @Prop({ required: true, maxlength: 50 })
  category: string;

  @Prop({ default: null })
  thumbnailUrl: string;

  @Prop({ default: false })
  isLive: boolean;

  @Prop({
    type: String,
    enum: ['preparing', 'live', 'disconnected', 'ended'],
    default: 'preparing',
  })
  status: string;

  @Prop({ default: null })
  disconnectedAt: Date;

  @Prop({ default: 0 })
  viewerCount: number;

  @Prop({ default: 0 })
  totalGiftsReceived: number;

  @Prop({ default: 0 })
  peakViewerCount: number;

  @Prop({ maxlength: 500, default: '' })
  description: string;

  @Prop({ default: Date.now })
  lastHeartbeat: Date;

  @Prop({ default: Date.now })
  startedAt: Date;

  @Prop({ default: null })
  endedAt: Date;

  @Prop({
    type: {
      status: {
        type: String,
        enum: ['idle', 'invited', 'active', 'ended'],
        default: 'idle',
      },
      pkRole: { type: String, enum: ['hostA', 'hostB', null], default: null },
      battleId: {
        type: MongooseSchema.Types.ObjectId,
        ref: 'BroadcastPkBattle',
        default: null,
      },
      revision: { type: Number, default: 0 },
      opponentBroadcastId: {
        type: MongooseSchema.Types.ObjectId,
        ref: 'Broadcast',
        default: null,
      },
      opponentUserId: {
        type: MongooseSchema.Types.ObjectId,
        ref: 'User',
        default: null,
      },
      startedAt: { type: Date, default: null },
      endsAt: { type: Date, default: null },
      durationSeconds: { type: Number, default: 600 },
      scores: {
        hostA: { type: Number, default: 0 },
        hostB: { type: Number, default: 0 },
      },
      winnerId: {
        type: MongooseSchema.Types.ObjectId,
        ref: 'User',
        default: null,
      },
      result: {
        type: String,
        enum: ['hostA', 'hostB', 'draw', null],
        default: null,
      },
      inviteExpiresAt: { type: Date, default: null },
      endedAt: { type: Date, default: null },
      endReason: { type: String, default: null },
      topGifters: {
        type: [
          {
            userId: { type: MongooseSchema.Types.ObjectId, ref: 'User' },
            username: { type: String, default: '' },
            displayName: { type: String, default: '' },
            avatarUrl: { type: String, default: '' },
            totalCoins: { type: Number, default: 0 },
            side: { type: String, enum: ['hostA', 'hostB'] },
          },
        ],
        default: [],
      },
    },
    default: () => ({
      status: 'idle',
      opponentBroadcastId: null,
      opponentUserId: null,
      pkRole: null,
      battleId: null,
      revision: 0,
      startedAt: null,
      endsAt: null,
      durationSeconds: 600,
      scores: { hostA: 0, hostB: 0 },
      winnerId: null,
      result: null,
      inviteExpiresAt: null,
      endedAt: null,
      endReason: null,
      topGifters: [],
    }),
  })
  pk: {
    status: 'idle' | 'invited' | 'active' | 'ended';
    pkRole?: 'hostA' | 'hostB' | null;
    battleId?: any;
    revision?: number;
    opponentBroadcastId: any;
    opponentUserId: any;
    startedAt: Date | null;
    endsAt: Date | null;
    durationSeconds: number;
    scores: { hostA: number; hostB: number };
    winnerId: any;
    result: 'hostA' | 'hostB' | 'draw' | null;
    inviteExpiresAt: Date | null;
    endedAt?: Date | null;
    endReason?: string | null;
    topGifters?: Array<{
      userId: any;
      username: string;
      displayName: string;
      avatarUrl: string;
      totalCoins: number;
      side: 'hostA' | 'hostB';
    }>;
  };
}

export const BroadcastSchema = SchemaFactory.createForClass(Broadcast);
BroadcastSchema.index({ countryCode: 1, isLive: 1, status: 1, startedAt: -1, _id: -1 });

// Indexes
BroadcastSchema.index({ isLive: 1, startedAt: -1 });
BroadcastSchema.index({ broadcaster: 1, startedAt: -1 });
BroadcastSchema.index({ activeLockKey: 1 }, { unique: true, sparse: true });
BroadcastSchema.index({ lastHeartbeat: 1 });
BroadcastSchema.index({ category: 1, isLive: 1, startedAt: -1 });
BroadcastSchema.index({ 'pk.status': 1 });
BroadcastSchema.index({ title: 'text' });
