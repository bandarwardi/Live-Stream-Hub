import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

@Schema({ timestamps: true })
export class WithdrawalAudit extends Document {
  createdAt: Date;

  @Prop({ required: true, enum: ['withdrawal', 'identity', 'policy'] })
  subjectType: string;

  @Prop({ required: true, maxlength: 100 })
  subjectId: string;

  @Prop({ required: true, maxlength: 128 })
  actionId: string;

  @Prop({ required: true, select: false })
  fingerprint: string;

  @Prop({ required: true })
  actorId: string;

  @Prop({ required: true, enum: ['SUPER_ADMIN', 'MODERATOR', 'SUPPORT'] })
  actorRole: string;

  @Prop({ required: true, maxlength: 80 })
  action: string;

  @Prop({ type: String })
  fromStatus?: string;

  @Prop({ type: String })
  toStatus?: string;

  @Prop({ type: String, required: true, maxlength: 500 })
  reason: string;

  @Prop({ type: Object, select: false })
  metadata?: Record<string, unknown>;
}

export const WithdrawalAuditSchema = SchemaFactory.createForClass(WithdrawalAudit);
WithdrawalAuditSchema.index({ subjectType: 1, subjectId: 1, actionId: 1 }, {
  unique: true, name: 'financial_audit_action_idempotency',
});
WithdrawalAuditSchema.index({ subjectType: 1, subjectId: 1, createdAt: -1 });
WithdrawalAuditSchema.index({ actorId: 1, createdAt: -1 });
