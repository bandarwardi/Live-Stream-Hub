import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

@Schema({ timestamps: true })
export class VoiceRoomPkContribution extends Document {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'VoiceRoomPk', required: true }) pk: string;
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true }) user: string;
  @Prop({ type: String, enum: ['hostA', 'hostB'], required: true }) side: 'hostA' | 'hostB';
  @Prop({ type: Number, min: 0, default: 0 }) coins: number;
}
export const VoiceRoomPkContributionSchema = SchemaFactory.createForClass(VoiceRoomPkContribution);
VoiceRoomPkContributionSchema.index({ pk: 1, side: 1, user: 1 }, { unique: true });
VoiceRoomPkContributionSchema.index({ pk: 1, side: 1, coins: -1, user: 1 });
