import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

@Schema({ _id: false })
export class VoiceSeat {
  @Prop({ type: Number, required: true })
  index: number;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', default: null })
  userId: string | null;

  @Prop({ type: String, default: null })
  displayName: string | null;

  @Prop({ type: String, default: null })
  username: string | null;

  @Prop({ type: String, default: null })
  avatarUrl: string | null;

  @Prop({ type: Boolean, default: false })
  isMuted: boolean;

  @Prop({ type: Boolean, default: false })
  moderatorMuted: boolean;

  @Prop({ type: Boolean, default: false })
  isLocked: boolean;
}

export const VoiceSeatSchema = SchemaFactory.createForClass(VoiceSeat);

@Schema({ _id: false })
export class RoomMusicTrack {
  @Prop({ type: MongooseSchema.Types.ObjectId, required: true })
  _id: string;

  @Prop({ type: String, required: true, maxlength: 120 })
  title: string;

  @Prop({ type: String, required: true })
  url: string;
}
export const RoomMusicTrackSchema = SchemaFactory.createForClass(RoomMusicTrack);

@Schema({ _id: false })
export class RoomMusicState {
  @Prop({ type: String, enum: ['playing', 'stopped'], default: 'stopped' })
  status: 'playing' | 'stopped';

  @Prop({ type: MongooseSchema.Types.ObjectId, default: null })
  trackId: string | null;

  @Prop({ type: Number, min: 0, max: 100, default: 70 })
  volume: number;

  @Prop({ type: Date, default: null })
  startedAt: Date | null;
}
export const RoomMusicStateSchema = SchemaFactory.createForClass(RoomMusicState);

@Schema({ timestamps: true })
export class VoiceRoom extends Document {
  @Prop({ type: String, uppercase: true, minlength: 2, maxlength: 2 })
  countryCode?: string;

  @Prop({ type: String, required: true, maxlength: 200 })
  title: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  host: string;

  @Prop({ type: [{ type: MongooseSchema.Types.ObjectId, ref: 'User' }], default: [] })
  moderators: string[];

  @Prop({ type: [{ type: MongooseSchema.Types.ObjectId, ref: 'User' }], default: [], select: false })
  bannedUsers: string[];

  @Prop({ type: String, enum: ['public', 'private'], default: 'public' })
  privacy: 'public' | 'private';

  @Prop({ type: [RoomMusicTrackSchema], default: [] })
  musicTracks: RoomMusicTrack[];

  @Prop({ type: RoomMusicStateSchema, default: () => ({ status: 'stopped', trackId: null, volume: 70, startedAt: null }) })
  music: RoomMusicState;

  @Prop({ type: Number, default: 0 })
  musicRevision: number;

  @Prop({ type: Number, default: 0 })
  pkRevision: number;

  @Prop({ type: Number, default: 0 })
  seatRequestRevision: number;

  @Prop({ type: String, required: true, unique: true, maxlength: 100 })
  channelName: string;

  @Prop({ type: String, required: true, maxlength: 50, default: 'ChitChat' })
  category: string;

  @Prop({ type: String, default: null })
  coverUrl: string | null;

  @Prop({ type: String, enum: ['royal-lounge', 'midnight-studio', 'desert-night', 'violet-city'], default: 'royal-lounge' })
  themeId: string;

  @Prop({ type: Number, default: 0, min: 0 })
  settingsVersion: number;

  @Prop({ type: Number, default: 8, min: 4, max: 12 })
  maxSeats: number; // 4, 8, or 12 guest seats (plus host seat 0)

  @Prop({ type: [VoiceSeatSchema], default: [] })
  seats: VoiceSeat[];

  @Prop({ type: Boolean, default: true })
  isLive: boolean;

  @Prop({
    type: String,
    enum: ['live', 'disconnected', 'ended'],
    default: 'live',
  })
  status: string;

  @Prop({ type: Date, default: null })
  disconnectedAt: Date | null;

  @Prop({ type: String, default: null, select: false })
  hostConnectionId: string | null;

  @Prop({ type: Number, default: 0 })
  viewerCount: number;

  @Prop({ type: Number, default: 0 })
  peakViewerCount: number;

  @Prop({ type: Number, default: 0 })
  totalGiftsReceived: number; // For room ranking by gifts

  @Prop({ type: String, maxlength: 500, default: '' })
  description: string;

  @Prop({ type: Date, default: Date.now })
  lastHeartbeat: Date;

  @Prop({ type: Date, default: Date.now })
  startedAt: Date;

  @Prop({ type: Date, default: null })
  endedAt: Date | null;

  @Prop({ type: Date, default: null })
  cleanupCompletedAt: Date | null;

  @Prop({ type: String, default: 'ended' })
  cleanupReason: string;
}

export const VoiceRoomSchema = SchemaFactory.createForClass(VoiceRoom);
VoiceRoomSchema.index({ countryCode: 1, isLive: 1, status: 1, viewerCount: -1, startedAt: -1, _id: -1 });

// Indexes
VoiceRoomSchema.index({ isLive: 1, startedAt: -1 });
VoiceRoomSchema.index({ isLive: 1, viewerCount: -1 });
VoiceRoomSchema.index({ isLive: 1, totalGiftsReceived: -1 });
VoiceRoomSchema.index({ host: 1, startedAt: -1 });
VoiceRoomSchema.index({ host: 1 }, { unique: true, partialFilterExpression: { isLive: true } });
VoiceRoomSchema.index({ lastHeartbeat: 1 });
VoiceRoomSchema.index({ status: 1, cleanupCompletedAt: 1, endedAt: 1 });
VoiceRoomSchema.index({ title: 'text' });
