import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema, Types } from 'mongoose';

@Schema({ timestamps: true })
export class StoreInventoryAdminAction extends Document {
  @Prop({ required: true, unique: true })
  operationId: string;

  @Prop({ required: true })
  requestId: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Admin', required: true })
  actorId: Types.ObjectId | string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true, index: true })
  userId: Types.ObjectId | string;

  @Prop({ required: true })
  storeItemId: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'InventoryItem', required: true })
  inventoryItemId: Types.ObjectId | string;

  @Prop({ required: true, enum: ['grant', 'revoke', 'resolve_legacy'] })
  action: string;

  @Prop({ required: true, maxlength: 255 })
  reason: string;

  @Prop({ required: true })
  fingerprint: string;
}

export const StoreInventoryAdminActionSchema = SchemaFactory.createForClass(StoreInventoryAdminAction);
StoreInventoryAdminActionSchema.index({ userId: 1, createdAt: -1 });
StoreInventoryAdminActionSchema.index({ actorId: 1, createdAt: -1 });
