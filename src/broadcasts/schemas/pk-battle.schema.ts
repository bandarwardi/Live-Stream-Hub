import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

type PkBattleRules = {
  version?: number;
  durationSeconds: number;
  victoryBonusPercent: number;
  mvpXpBonus: number;
  streakRewards: Array<{ streak: number; diamonds: number; xp: number; badge?: string | null; label?: string }>;
};

type PkBattleGifter = {
  userId: any;
  username: string;
  displayName: string;
  avatarUrl: string;
  totalCoins: number;
  side: 'hostA' | 'hostB';
};

@Schema({ timestamps: true })
export class BroadcastPkBattle extends Document {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Broadcast', required: true, immutable: true })
  broadcastA: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Broadcast', required: true, immutable: true })
  broadcastB: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true, immutable: true })
  hostA: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true, immutable: true })
  hostB: string;

  @Prop({ type: String, enum: ['invited', 'active', 'ended', 'declined', 'expired', 'cancelled'], required: true, index: true })
  status: 'invited' | 'active' | 'ended' | 'declined' | 'expired' | 'cancelled';

  @Prop({ type: String, default: null, select: false })
  inviteRequestId?: string | null;

  @Prop({ type: String, default: null, select: false })
  acceptRequestId?: string | null;

  @Prop({ type: String, default: null, select: false })
  declineRequestId?: string | null;

  @Prop({ type: String, default: null, select: false })
  cancelRequestId?: string | null;

  @Prop({ type: String, default: null, select: false })
  endRequestId?: string | null;

  @Prop({ type: Date, default: null, select: false })
  settlementRequestedAt?: Date | null;

  @Prop({ type: String, default: null, select: false })
  settlementReason?: string | null;

  @Prop({ type: String, enum: ['state_conflict', 'settlement_error', null], default: null })
  settlementFailureCode?: 'state_conflict' | 'settlement_error' | null;

  @Prop({ type: String, enum: ['pending', 'paid', 'not_applicable', null], default: null })
  rewardStatus?: 'pending' | 'paid' | 'not_applicable' | null;

  @Prop({ type: Date, required: true, immutable: true })
  invitedAt: Date;

  @Prop({ type: Date, default: null })
  inviteExpiresAt: Date | null;

  @Prop({ type: Date, default: null })
  startedAt: Date | null;

  @Prop({ type: Date, default: null })
  endsAt: Date | null;

  @Prop({ type: Date, default: null })
  endedAt: Date | null;

  @Prop({ type: Date, default: null })
  settledAt?: Date | null;

  @Prop({ type: Number, default: 0, min: 0 })
  durationSeconds: number;

  @Prop({
    type: { hostA: { type: Number, default: 0 }, hostB: { type: Number, default: 0 } },
    default: () => ({ hostA: 0, hostB: 0 }),
  })
  scores: { hostA: number; hostB: number };

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', default: null })
  winnerId: string | null;

  @Prop({ type: String, enum: ['hostA', 'hostB', 'draw', null], default: null })
  result: 'hostA' | 'hostB' | 'draw' | null;

  @Prop({ type: String, default: null })
  endReason: string | null;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', default: null })
  endedBy: string | null;

  @Prop({ type: String, enum: ['user', 'admin', 'system', null], default: null })
  endedByType?: 'user' | 'admin' | 'system' | null;

  @Prop({ type: Number, default: 1, min: 1 })
  revision: number;

  @Prop({
    type: [{
      userId: { type: MongooseSchema.Types.ObjectId, ref: 'User', required: true },
      username: { type: String, default: '' },
      displayName: { type: String, default: '' },
      avatarUrl: { type: String, default: '' },
      totalCoins: { type: Number, required: true, min: 0 },
      side: { type: String, enum: ['hostA', 'hostB'], required: true },
    }],
    default: [],
  })
  topGifters: PkBattleGifter[];

  @Prop({
    type: {
      version: { type: Number },
      durationSeconds: { type: Number },
      victoryBonusPercent: { type: Number },
      mvpXpBonus: { type: Number },
      streakRewards: { type: [MongooseSchema.Types.Mixed], default: [] },
    },
    default: null,
  })
  rules?: PkBattleRules | null;

  @Prop({ type: String, unique: true, sparse: true, select: false })
  financialPkId?: string;
}

export const BroadcastPkBattleSchema = SchemaFactory.createForClass(BroadcastPkBattle);
BroadcastPkBattleSchema.index({ hostA: 1, endedAt: -1, _id: -1 });
BroadcastPkBattleSchema.index({ hostB: 1, endedAt: -1, _id: -1 });
BroadcastPkBattleSchema.index({ status: 1, inviteExpiresAt: 1, endsAt: 1 });
BroadcastPkBattleSchema.index({ status: 1, settlementRequestedAt: 1 });
BroadcastPkBattleSchema.index({ broadcastA: 1, status: 1, createdAt: -1 });
BroadcastPkBattleSchema.index({ broadcastB: 1, status: 1, createdAt: -1 });
BroadcastPkBattleSchema.index({ hostA: 1, inviteRequestId: 1 }, { unique: true, partialFilterExpression: { inviteRequestId: { $type: 'string' } } });
BroadcastPkBattleSchema.index({ hostB: 1, acceptRequestId: 1 }, { unique: true, partialFilterExpression: { acceptRequestId: { $type: 'string' } } });
BroadcastPkBattleSchema.index({ hostB: 1, declineRequestId: 1 }, { unique: true, partialFilterExpression: { declineRequestId: { $type: 'string' } } });
BroadcastPkBattleSchema.index({ hostA: 1, cancelRequestId: 1 }, { unique: true, partialFilterExpression: { cancelRequestId: { $type: 'string' } } });
BroadcastPkBattleSchema.index({ endedBy: 1, endRequestId: 1 }, { unique: true, partialFilterExpression: { endRequestId: { $type: 'string' } } });
