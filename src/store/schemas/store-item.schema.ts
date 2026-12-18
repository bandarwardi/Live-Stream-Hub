import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

@Schema({ timestamps: true })
export class StoreItem extends Document {
  @Prop({ required: true, maxlength: 100 })
  name: string;

  @Prop({ maxlength: 500, default: '' })
  description: string;

  @Prop({ required: true, min: 1 })
  price: number; // Price in coins

  @Prop({ type: Number, min: 0, default: 30 })
  durationDays: number; // Zero is allowed only for permanent products

  @Prop({ type: Boolean, default: false })
  isPermanent: boolean;

  @Prop({ required: true })
  imageUrl: string;

  @Prop({ default: null })
  animationUrl: string; // Optional SVGA/Lottie animation

  @Prop({ required: true, enum: ['frame', 'entry_effect', 'chat_bubble'] })
  type: string;

  @Prop({ type: String, default: null })
  categoryId?: string | null;

  @Prop({ default: true })
  isActive: boolean;

  @Prop({ default: false })
  isArchived: boolean;
}

export const StoreItemSchema = SchemaFactory.createForClass(StoreItem);
