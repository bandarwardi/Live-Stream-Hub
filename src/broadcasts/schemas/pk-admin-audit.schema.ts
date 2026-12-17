import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

@Schema({ timestamps: true })
export class PkAdminAudit extends Document {
  @Prop({ required: true, unique: true, immutable: true }) actionId: string;
  @Prop({ required: true, immutable: true, select: false }) fingerprint: string;
  @Prop({ type: MongooseSchema.Types.ObjectId, required: true, immutable: true }) actorId: string;
  @Prop({ required: true, immutable: true }) actorRole: string;
  @Prop({ enum: ['rules', 'rollout', 'end', 'retry', 'end_broadcast'], required: true, immutable: true }) action: string;
  @Prop({ required: true, immutable: true, index: true }) subjectId: string;
  @Prop({ required: true, immutable: true, maxlength: 500 }) reason: string;
  @Prop({ type: MongooseSchema.Types.Mixed, default: null, immutable: true }) changes: any;
  @Prop({ enum: ['pending', 'completed', 'failed'], default: 'pending' }) status: string;
  @Prop({ type: Date, default: null }) completedAt: Date | null;
  @Prop({ type: Date, default: null, select: false }) leaseUntil: Date | null;
  @Prop({ type: String, default: null }) outcome: string | null;
}
export const PkAdminAuditSchema = SchemaFactory.createForClass(PkAdminAudit);
PkAdminAuditSchema.index({ subjectId: 1, createdAt: -1 });

export const PK_CLIENT_EVENTS = ['secondary_join_failed', 'secondary_connected', 'secondary_token_renew_failed',
  'secondary_token_renewed', 'primary_token_renew_failed', 'primary_token_renewed'] as const;
export type PkClientEvent = typeof PK_CLIENT_EVENTS[number];

@Schema({ timestamps: true })
export class PkClientMetric extends Document {
  @Prop({ required: true, select: false }) bucketKey: string;
  @Prop({ type: MongooseSchema.Types.ObjectId, required: true, index: true }) battleId: string;
  @Prop({ type: String, enum: PK_CLIENT_EVENTS, required: true }) event: PkClientEvent;
  @Prop({ type: Date, required: true }) recordedAt: Date;
}
export const PkClientMetricSchema = SchemaFactory.createForClass(PkClientMetric);
PkClientMetricSchema.index({ bucketKey: 1 }, { unique: true });
PkClientMetricSchema.index({ recordedAt: 1 }, { expireAfterSeconds: 30 * 86400 });

@Schema()
export class PkMetricAccess extends Document {
  @Prop({ required: true }) userId: string;
  @Prop({ required: true }) broadcastId: string;
  @Prop({ required: true }) expiresAt: Date;
}
export const PkMetricAccessSchema = SchemaFactory.createForClass(PkMetricAccess);
PkMetricAccessSchema.index({ userId: 1, broadcastId: 1 }, { unique: true });
PkMetricAccessSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
