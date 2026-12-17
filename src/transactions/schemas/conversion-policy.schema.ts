import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

// Each edit inserts a new revision. The unique version rejects concurrent edits.
@Schema({ timestamps: true })
export class ConversionPolicy {
  @Prop({ required: true, unique: true }) version: number;
  @Prop({ required: true }) enabled: boolean;
  @Prop({ required: true }) rateDiamonds: number;
  @Prop({ required: true }) rateCoins: number;
  @Prop({ required: true }) minimum: number;
  @Prop({ required: true }) maximum: number;
  @Prop({ required: true }) dailyLimit: number;
  @Prop({ required: true }) actorId: string;
  createdAt: Date;
}

export const ConversionPolicySchema = SchemaFactory.createForClass(ConversionPolicy);
export const initialPolicy = {
  version: 0, enabled: false, rateDiamonds: 10, rateCoins: 7,
  minimum: 10, maximum: 100000, dailyLimit: 500000,
};

export function validPolicy(p: typeof initialPolicy) {
  return typeof p.enabled === 'boolean' && Number.isSafeInteger(p.version) && p.version >= 0 &&
    [p.rateDiamonds, p.rateCoins, p.minimum, p.maximum, p.dailyLimit].every(n => Number.isSafeInteger(n) && n > 0) &&
    p.rateCoins < p.rateDiamonds && p.minimum <= p.maximum && p.maximum <= p.dailyLimit &&
    [p.minimum, p.maximum, p.dailyLimit].every(n => n % p.rateDiamonds === 0);
}
