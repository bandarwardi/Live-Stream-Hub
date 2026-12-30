import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { Language } from '../../i18n/language';
import { Document, Schema as MongooseSchema } from 'mongoose';

@Schema({ timestamps: true })
export class User extends Document {
  @Prop({ type: String, uppercase: true, minlength: 2, maxlength: 2 })
  countryCode?: string;

  @Prop({ required: false, unique: true, sparse: true })
  username: string;

  @Prop({ required: false, unique: true, lowercase: true, sparse: true })
  email: string;

  @Prop({ required: false, default: false })
  emailVerified: boolean;

  @Prop({ required: false, unique: true, sparse: true })
  phone: string;

  @Prop({ required: false, default: false })
  phoneVerified: boolean;

  @Prop({ required: false, default: null })
  passwordHash: string;

  @Prop({
    required: true,
    enum: ['local', 'google', 'phone', 'firebase'],
    default: 'local',
  })
  authProvider: string;

  @Prop({ type: [String], default: [] })
  authProviders: string[];

  @Prop({ unique: true, sparse: true })
  firebaseUid: string;

  @Prop({ type: [{ type: MongooseSchema.Types.ObjectId, ref: 'User' }], default: [] })
  blockedUserIds: string[];

  @Prop({ default: null })
  bio: string;

  @Prop({ default: null })
  avatarUrl: string;

  @Prop({ default: null })
  coverUrl: string;

  @Prop({ default: null })
  displayName: string;

  @Prop({ default: 0 })
  coins: number;

  @Prop({ default: 0 })
  diamonds: number;

  // Set only after an administrative financial identity review.
  @Prop({ type: Boolean, default: false, select: false })
  payoutIdentityVerified: boolean;

  @Prop({ type: Object, select: false })
  funding?: import('../../earnings/funding').Funding;

  @Prop({ default: 0, min: 0 })
  xp: number;

  @Prop({ default: 1, min: 1 })
  currentLevel: number;

  @Prop({ default: null })
  levelBadgeUrl: string;

  @Prop({ default: 0 })
  pkWins: number;

  @Prop({ default: 0 })
  pkLosses: number;

  @Prop({ default: 0 })
  pkDraws: number;

  @Prop({ default: 0 })
  pkWinStreak: number;

  @Prop({ default: 0 })
  pkBestStreak: number;

  @Prop({ default: null })
  pkLastBattleAt: Date;

  @Prop({ type: Array, default: [] })
  inventory: Array<{
    itemId: string;
    name: string;
    type: string;
    imageUrl?: string;
    animationUrl?: string;
    unlockedAt: Date;
    source: string;
    durationDays?: number;
    isPermanent?: boolean;
    expiresAt?: Date | null;
    transactionId?: string;
  }>;

  @Prop({ type: Date, default: null, select: false })
  storeInventoryMigratedAt?: Date | null;

  @Prop({ type: Number, select: false })
  inventoryVersion?: number;

  @Prop({ type: Date, select: false })
  inventoryRetryAt?: Date;

  @Prop({ type: [String], select: false, default: undefined })
  inventoryIssues?: string[];

  @Prop({ type: Number, default: 0, select: false })
  storeGiftVersion: number;


  @Prop({ default: false })
  isDeleted: boolean;

  @Prop({ default: false })
  isBanned: boolean;

  @Prop({ default: null })
  deletedAt: Date;

  @Prop({ default: null })
  deletionGracePeriodUntil: Date;

  @Prop({ type: Date, default: null, index: true })
  deletionFinalizedAt: Date | null;

  @Prop({ default: null })
  usernameReservedUntil: Date;

  @Prop({ default: null })
  originalUsername: string;

  @Prop({ default: null })
  gender: string;

  @Prop({ default: null })
  birthdate: Date;

  @Prop({ default: false })
  isProfileComplete: boolean;
  // Used for tracking the family of refresh tokens for reuse detection
  @Prop({ default: null })
  refreshTokenFamily: string;

  @Prop({ default: null })
  hashedRefreshToken: string;

  @Prop({ default: null })
  pushToken: string;

  /** Set by the app; empty for older versions, whose notifications stay in English. */
  @Prop({ type: String, enum: ['ar', 'en'] })
  language?: Language;

  @Prop({ default: false })
  isOnline: boolean;

  @Prop({ default: null })
  lastSeen: Date;

  // Store equip fields
  @Prop({ default: null })
  activeFrame: string; // itemId or imageUrl of the equipped avatar frame

  @Prop({ default: null })
  activeEntryEffect: string; // itemId or animationUrl of the live entry effect

  @Prop({ default: null })
  activeChatBubble: string; // itemId of the equipped chat bubble
}

export const UserSchema = SchemaFactory.createForClass(User);

UserSchema.set('toJSON', {
  transform: function (doc, ret) {
    delete (ret as any).funding;
    delete (ret as any).passwordHash;
    delete (ret as any).hashedRefreshToken;
    delete (ret as any).refreshTokenFamily;
    delete (ret as any).blockedUserIds;
    delete (ret as any).language;
    return ret;
  },
});

// Indexes
UserSchema.index({ username: 'text', bio: 'text' });
UserSchema.index({ pkWinStreak: -1, pkBestStreak: -1, pkWins: -1 });
UserSchema.index({ pkWins: -1, pkWinStreak: -1, pkBestStreak: -1 });
UserSchema.index({ diamonds: -1 });
UserSchema.index({ inventoryVersion: 1, inventoryRetryAt: 1 });
UserSchema.index({ isDeleted: 1, deletionGracePeriodUntil: 1, deletionFinalizedAt: 1 });
