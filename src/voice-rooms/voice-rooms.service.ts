import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { RtcTokenBuilder, RtcRole } from 'agora-token';
import { VoiceRoom } from './schemas/voice-room.schema';
import { SeatRequest } from './schemas/seat-request.schema';
import { RoomInvitation } from './schemas/room-invitation.schema';
import { VoiceRoomPkContribution } from './schemas/voice-room-pk-contribution.schema';
import { VoiceRoomPk } from './schemas/voice-room-pk.schema';
import { CreateVoiceRoomDto } from './dto/create-voice-room.dto';
import { UsersService } from '../users/users.service';
import { VOICE_PK_DURATIONS, DEFAULT_VOICE_PK_DURATION, VOICE_PK_FINAL_STATUSES } from './pk-options';
import { isRoomThemeId } from './room-themes';

@Injectable()
export class VoiceRoomsService {
  private readonly logger = new Logger(VoiceRoomsService.name);

  // Callbacks for ChatGateway notifications
  public onVoiceRoomEnded?: (
    roomId: string,
    reason: string,
    hostId?: string,
  ) => void;
  public onSeatsUpdated?: (roomId: string, seats: any[]) => void;
  public onRoomSettingsUpdated?: (roomId: string, settings: { title?: string; coverUrl?: string; themeId?: string; countryCode?: string; settingsVersion: number }) => void;
  public onRoomModeratorsUpdated?: (roomId: string, moderators: any[]) => void;
  public onRoomAccessChanged?: (roomId: string, userId?: string) => void;
  public onRoomMusicUpdated?: (roomId: string, music: VoiceRoom['music'], musicRevision: number) => void;
  public onRoomPkUpdated?: (pk: any) => void;
  public onRoomPkInvitation?: (pk: any) => void;
  public onZombieCleanup?: (roomIds: string[]) => void;

  constructor(
    @InjectModel(VoiceRoom.name)
    private readonly voiceRoomModel: Model<VoiceRoom>,
    @InjectModel(SeatRequest.name)
    private readonly seatRequestModel: Model<SeatRequest>,
    @InjectModel(RoomInvitation.name)
    private readonly invitationModel: Model<RoomInvitation>,
    @InjectModel(VoiceRoomPk.name)
    private readonly voiceRoomPkModel: Model<VoiceRoomPk>,
    @InjectModel(VoiceRoomPkContribution.name) private readonly contributionModel: Model<VoiceRoomPkContribution>,
    private readonly usersService: UsersService,
    private readonly configService: ConfigService,
  ) {}

  async create(userId: string, dto: CreateVoiceRoomDto): Promise<VoiceRoom> {
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    // End any previous active voice rooms for this host
    const existing = await this.voiceRoomModel.find({
      host: userId,
      status: { $in: ['live', 'disconnected'] },
    });
    if (dto.intent === 'pk' && existing.length) return existing[0];
    for (const room of existing) {
      await this.endRoom(room._id.toString(), userId, 'replaced_by_new');
    }

    const channelName = `voice_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const guestSeatCount = dto.maxSeats || 8; // 4, 8, or 12

    // Initialize seat array: Seat 0 is host, 1..guestSeatCount are guest seats
    const seats: any[] = [];
    // Host seat 0
    seats.push({
      index: 0,
      userId: user._id.toString(),
      displayName: user.displayName || user.username,
      username: user.username,
      avatarUrl: user.avatarUrl || null,
      isMuted: false, moderatorMuted: false,
      isLocked: false,
    });

    // Guest seats 1..guestSeatCount
    for (let i = 1; i <= guestSeatCount; i++) {
      seats.push({
        index: i,
        userId: null,
        displayName: null,
        username: null,
        avatarUrl: null,
        isMuted: false, moderatorMuted: false,
        isLocked: false,
      });
    }

    const room = new this.voiceRoomModel({
      title: dto.title,
      host: userId,
      channelName,
      countryCode: dto.countryCode ?? user.countryCode,
      category: dto.category || 'ChitChat',
      coverUrl: dto.coverUrl || user.avatarUrl || null,
      maxSeats: guestSeatCount,
      seats,
      description: dto.description || '',
      isLive: true,
      status: 'live',
      startedAt: new Date(),
      lastHeartbeat: new Date(),
    });

    try {
      return (await room.save()).populate('host', 'displayName username avatarUrl currentLevel levelBadgeUrl');
    } catch (error: any) {
      if (dto.intent === 'pk' && error?.code === 11000 && error.keyPattern?.host) {
        const active = await this.findActiveRoomForUser(userId);
        if (active) return active;
      }
      throw error;
    }
  }

  async findAllLive(
    page = 1,
    limit = 20,
    sortBy: 'viewers' | 'gifts' | 'newest' = 'viewers',
    category?: string,
    countryCode?: string,
  ) {
    const skip = (page - 1) * limit;
    const filter: any = { isLive: true, status: 'live', privacy: { $ne: 'private' } };

    if (countryCode) filter.countryCode = countryCode;
    if (category && category !== 'All') {
      filter.category = category;
    }

    let sort: any = { viewerCount: -1, startedAt: -1, _id: -1 };
    if (sortBy === 'gifts') {
      sort = { totalGiftsReceived: -1, startedAt: -1, _id: -1 };
    } else if (sortBy === 'newest') {
      sort = { startedAt: -1, _id: -1 };
    }

    const [data, total] = await Promise.all([
      this.voiceRoomModel
        .find(filter)
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .populate('host', 'displayName username avatarUrl currentLevel levelBadgeUrl')
        .exec(),
      this.voiceRoomModel.countDocuments(filter).exec(),
    ]);

    const roomIds = data.map((room) => String(room._id));
    const battles = roomIds.length
      ? await this.voiceRoomPkModel
          .find({ roomLocks: { $in: roomIds }, status: 'active' })
          .select('roomA roomB')
          .lean()
      : [];
    const battlingRooms = new Set(battles.flatMap((pk) => [String(pk.roomA), String(pk.roomB)]));

    return {
      data: data.map((room) => ({ ...room.toJSON(), pkActive: battlingRooms.has(String(room._id)) })),
      total,
    };
  }

  async findById(id: string): Promise<VoiceRoom> {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid room ID');
    const room = await this.voiceRoomModel
      .findById(id)
      .populate('host', 'displayName username avatarUrl currentLevel levelBadgeUrl')
      .populate('moderators', 'displayName username avatarUrl')
      .exec();

    if (!room) {
      throw new NotFoundException('Voice room not found');
    }
    return room;
  }

  async assertCanEnter(roomId: string, userId: string, allowEnded = false): Promise<VoiceRoom> {
    if (!Types.ObjectId.isValid(roomId) || !Types.ObjectId.isValid(userId)) throw new BadRequestException('Invalid room or user ID');
    const room = await this.voiceRoomModel.findById(roomId).select('+bannedUsers')
      .populate('host', 'displayName username avatarUrl currentLevel levelBadgeUrl')
      .populate('moderators', 'displayName username avatarUrl');
    if (!room || (!allowEnded && (!room.isLive || room.status === 'ended'))) throw new NotFoundException('Voice room not found or ended');
    if (room.bannedUsers?.some(id => id.toString() === userId)) throw new ForbiddenException('You are banned from this room');
    const hostId = (room.host as any)?._id?.toString() || room.host?.toString();
    const moderator = room.moderators?.some(id => ((id as any)?._id ?? id).toString() === userId);
    const seated = room.seats?.some(seat => seat.userId?.toString() === userId);
    if (room.privacy === 'private' && hostId !== userId && !moderator && !seated) {
      const invited = await this.invitationModel.exists({ roomId, recipient: userId, status: 'accepted' });
      if (!invited) throw new ForbiddenException('This room requires an accepted invitation');
    }
    room.bannedUsers = undefined as any;
    return room;
  }

  async getBannedUsers(roomId: string, hostId: string) {
    if (!Types.ObjectId.isValid(roomId)) throw new BadRequestException('Invalid room ID');
    const room = await this.voiceRoomModel.findOne({ _id: roomId, host: hostId, isLive: true }).select('+bannedUsers');
    if (!room) throw new ForbiddenException('Only the host can manage bans');
    const users = await Promise.all((room.bannedUsers || []).map(id => this.usersService.findById(id.toString())));
    return users.filter((user): user is NonNullable<typeof user> => !!user).map(user => ({ _id: user._id, displayName: user.displayName, username: user.username, avatarUrl: user.avatarUrl }));
  }

  async updateBan(roomId: string, hostId: string, targetId: string, action: 'ban' | 'unban') {
    if (![roomId, targetId].every(id => Types.ObjectId.isValid(id))) throw new BadRequestException('Invalid room or user ID');
    if (targetId === hostId) throw new ForbiddenException('The host cannot be banned');
    const room = await this.voiceRoomModel.findOne({ _id: roomId, host: hostId, isLive: true });
    if (!room) throw new ForbiddenException('Only the host can manage bans');
    if (action === 'ban' && !(await this.usersService.findById(targetId))) throw new NotFoundException('User not found');
    const update = action === 'ban' ? { $addToSet: { bannedUsers: targetId }, $pull: { moderators: targetId } } : { $pull: { bannedUsers: targetId } };
    await this.voiceRoomModel.updateOne({ _id: roomId, host: hostId, isLive: true }, update as any);
    this.onRoomAccessChanged?.(roomId, action === 'ban' ? targetId : undefined);
    if (action === 'ban') {
      await this.invitationModel.updateMany({ roomId, recipient: targetId, status: { $in: ['pending', 'accepted'] } }, { $set: { status: 'cancelled' } });
      const seat = room.seats.find(item => item.index > 0 && item.userId?.toString() === targetId);
      if (seat) {
        try { await this.kickSeat(roomId, seat.index, targetId); }
        catch (error) {
          const stillSeated = await this.voiceRoomModel.exists({ _id: roomId, seats: { $elemMatch: { index: seat.index, userId: targetId } } });
          if (stillSeated) throw error;
        }
      }
    }
    if (action === 'ban') {
      const updated = await this.voiceRoomModel.findById(roomId).populate('moderators', 'displayName username avatarUrl');
      this.onRoomModeratorsUpdated?.(roomId, updated?.moderators || []);
    }
    return this.getBannedUsers(roomId, hostId);
  }

  async updatePrivacy(roomId: string, hostId: string, privacy: 'public' | 'private') {
    if (!Types.ObjectId.isValid(roomId)) throw new BadRequestException('Invalid room ID');
    if (privacy !== 'public' && privacy !== 'private') throw new BadRequestException('Invalid privacy setting');
    const room = await this.voiceRoomModel.db.transaction(async session => {
      if (privacy === 'private' && await this.voiceRoomPkModel.exists({ roomLocks: roomId, status: 'active' }).session(session)) {
        throw new ForbiddenException('End the PK battle before making this room private');
      }
      return this.voiceRoomModel.findOneAndUpdate({ _id: roomId, host: hostId, isLive: true, status: 'live' },
        { $set: { privacy }, $inc: { settingsVersion: 1 } }, { new: true, session });
    });
    if (!room) throw new ForbiddenException('Only the host can change room privacy');
    this.onRoomAccessChanged?.(roomId);
    this.onRoomSettingsUpdated?.(roomId, { settingsVersion: room.settingsVersion });
    return room;
  }

  async addMusicTrack(roomId: string, hostId: string, title: string, url: string) {
    if (!Types.ObjectId.isValid(roomId)) throw new BadRequestException('Invalid room ID');
    const cleanTitle = title.trim().slice(0, 120);
    if (!cleanTitle || !url) throw new BadRequestException('Music title and file are required');
    const track = { _id: new Types.ObjectId(), title: cleanTitle, url };
    const room = await this.voiceRoomModel.findOneAndUpdate({
      _id: roomId, host: hostId, isLive: true, status: 'live',
      $expr: { $lt: [{ $size: { $ifNull: ['$musicTracks', []] } }, 20] },
    }, { $push: { musicTracks: track } }, { new: true });
    if (!room) throw new ForbiddenException('Room unavailable or music library limit reached (20)');
    return room;
  }

  async updateMusic(roomId: string, hostId: string, action: 'play' | 'stop' | 'volume', trackId?: string, volume?: number, expectedRevision?: number) {
    if (!Types.ObjectId.isValid(roomId)) throw new BadRequestException('Invalid room ID');
    if (!['play', 'stop', 'volume'].includes(action)) throw new BadRequestException('Invalid music action');
    if (action === 'play' && (!trackId || !Types.ObjectId.isValid(trackId))) throw new BadRequestException('Invalid music track');
    if (trackId && !Types.ObjectId.isValid(trackId)) throw new BadRequestException('Invalid music track');
    if (action === 'volume' && (!Number.isInteger(volume) || volume! < 0 || volume! > 100)) throw new BadRequestException('Volume must be between 0 and 100');
    if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) throw new BadRequestException('Invalid music revision');
    const set: Record<string, unknown> = {};
    if (action === 'play') {
      set['music.status'] = 'playing';
      set['music.trackId'] = trackId;
      set['music.startedAt'] = new Date();
    } else if (action === 'stop') {
      set['music.status'] = 'stopped';
      set['music.startedAt'] = null;
    } else set['music.volume'] = volume;
    const room = await this.voiceRoomModel.findOneAndUpdate({
      _id: roomId, host: hostId, isLive: true, status: 'live',
      ...(action === 'play' ? { 'musicTracks._id': trackId } : {}),
      ...(action === 'stop' && trackId ? { 'music.trackId': trackId, 'music.status': 'playing' } : {}),
      ...(expectedRevision !== undefined ? { musicRevision: expectedRevision } : {}),
    }, { $set: set, $inc: { musicRevision: 1 } }, { new: true });
    if (!room) throw new ForbiddenException('Room or selected music track is unavailable');
    this.onRoomMusicUpdated?.(roomId, room.music, room.musicRevision);
    return room;
  }

  async updateSettings(roomId: string, userId: string, changes: {
    title?: string;
    themeId?: string;
    countryCode?: string;
    coverUrl?: string;
  }): Promise<VoiceRoom> {
    const room = await this.voiceRoomModel.findOne({ _id: roomId, host: userId, isLive: true, status: 'live' });
    if (!room) throw new ForbiddenException('Only the host of a live room can update its settings');
    const update: Record<string, unknown> = {};
    if (changes.title !== undefined) {
      const title = changes.title.trim();
      if (!title || title.length > 200) throw new ForbiddenException('Room name must be between 1 and 200 characters');
      update.title = title;
    }
    if (changes.themeId !== undefined) {
      if (!isRoomThemeId(changes.themeId)) throw new ForbiddenException('Unknown room theme');
      update.themeId = changes.themeId;
    }
    if (changes.countryCode !== undefined) update.countryCode = changes.countryCode.toUpperCase();
    if (changes.coverUrl !== undefined) update.coverUrl = changes.coverUrl;
    if (!Object.keys(update).length) throw new ForbiddenException('No room settings were provided');

    const updated = await this.voiceRoomModel.findOneAndUpdate(
      { _id: roomId, host: userId, isLive: true, status: 'live' },
      { $set: update, $inc: { settingsVersion: 1 } },
      { new: true, runValidators: true },
    ).populate('host', 'displayName username avatarUrl currentLevel levelBadgeUrl');
    if (!updated) throw new ForbiddenException('Room settings could not be saved');
    this.onRoomSettingsUpdated?.(roomId, {
      ...update,
      settingsVersion: updated.settingsVersion,
    } as { title?: string; coverUrl?: string; themeId?: string; countryCode?: string; settingsVersion: number });
    return updated;
  }

  async updateModerator(roomId: string, hostId: string, moderatorId: string, action: 'add' | 'remove') {
    const room = await this.voiceRoomModel.findOne({ _id: roomId, host: hostId, isLive: true, status: 'live' });
    if (!room) throw new ForbiddenException('Only the host can manage moderators in a live room');
    if (moderatorId === hostId) throw new ForbiddenException('The host already has room management permissions');
    if (action === 'add') {
      if (!(await this.usersService.findById(moderatorId))) throw new NotFoundException('User not found');
      const result = await this.voiceRoomModel.updateOne({
        _id: roomId, host: hostId, isLive: true, status: 'live',
        $or: [{ moderators: moderatorId }, { $expr: { $lt: [{ $size: { $ifNull: ['$moderators', []] } }, 10] } }],
      }, { $addToSet: { moderators: moderatorId } });
      if (!result.matchedCount) throw new ForbiddenException('Room unavailable or moderator limit reached (10)');
    } else {
      await this.voiceRoomModel.updateOne({ _id: roomId, host: hostId, isLive: true }, { $pull: { moderators: moderatorId } });
    }
    const updated = await this.voiceRoomModel.findById(roomId).populate('moderators', 'displayName username avatarUrl');
    const moderators = updated?.moderators ?? [];
    this.onRoomModeratorsUpdated?.(roomId, moderators);
    return moderators;
  }

  async getPkOpponents(roomId: string, hostId: string) {
    const room = await this.voiceRoomModel.findOne({ _id: roomId, host: hostId, isLive: true, status: 'live' });
    if (!room) throw new ForbiddenException('Only the host of a live room can start a PK');
    const busyRooms = await this.voiceRoomPkModel.distinct('roomLocks', { status: { $in: ['invited', 'active'] } });
    return this.voiceRoomModel.find({ _id: { $ne: roomId, $nin: busyRooms }, host: { $ne: hostId }, isLive: true, status: 'live', privacy: { $ne: 'private' } })
      .sort({ viewerCount: -1, startedAt: -1 }).limit(50)
      .populate('host', 'displayName username avatarUrl').exec();
  }

  async getVoiceRoomPk(roomId: string, activeOnly = false) {
    if (!Types.ObjectId.isValid(roomId)) throw new NotFoundException('Voice room not found');
    const pk = await this.voiceRoomPkModel.findOne({ roomLocks: roomId, status: activeOnly ? 'active' : { $in: ['invited', 'active'] } });
    if (activeOnly && !pk) return null;
    const latest = pk ?? await this.voiceRoomPkModel.findOne({ $or: [{ roomA: roomId }, { roomB: roomId }] }).sort({ createdAt: -1 });
    return latest ? this.populateVoiceRoomPk(latest) : null;
  }

  async getVoiceRoomPkHistory(userId: string, roomId?: string, cursor?: string, limit = 20) {
    if (roomId && !Types.ObjectId.isValid(roomId)) throw new BadRequestException('Invalid room ID');
    if (cursor && !Types.ObjectId.isValid(cursor)) throw new BadRequestException('Invalid history cursor');
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new BadRequestException('History limit must be between 1 and 50');
    // Room history follows the existing public-room read policy; personal history is host-scoped.
    const scope = roomId ? [{ roomA: roomId }, { roomB: roomId }] : [{ hostA: userId }, { hostB: userId }];
    const rows = await this.voiceRoomPkModel.find({ $or: scope, status: { $in: VOICE_PK_FINAL_STATUSES }, ...(cursor ? { _id: { $lt: cursor } } : {}) })
      .select('_id roomA roomB hostA hostB roomTitleA roomTitleB status scores durationSeconds result endReason createdAt startedAt endsAt endedAt')
      .sort({ _id: -1 }).limit(limit + 1)
      .populate({ path: 'roomA roomB', select: 'title coverUrl', transform: (doc: any, id: any) => doc || { _id: id } })
      .populate({ path: 'hostA hostB', select: 'displayName username avatarUrl', transform: (doc: any, id: any) => doc || { _id: id } }).lean();
    const data = rows.slice(0, limit);
    return { data, nextCursor: rows.length > limit && data.length ? data[data.length - 1]._id.toString() : null };
  }

  async getVoiceRoomPkResult(pkId: string, userId: string, roomId?: string) {
    if (!Types.ObjectId.isValid(pkId) || (roomId && !Types.ObjectId.isValid(roomId))) throw new BadRequestException('Invalid result identifier');
    const scope = roomId ? [{ roomA: roomId }, { roomB: roomId }] : [{ hostA: userId }, { hostB: userId }];
    const pk = await this.voiceRoomPkModel.findOne({ _id: pkId, $or: scope, status: { $in: VOICE_PK_FINAL_STATUSES } });
    if (!pk) throw new NotFoundException('Completed PK battle not found');
    return this.populateVoiceRoomPk(pk);
  }

  async inviteVoiceRoomPk(roomAId: string, roomBId: string, hostAId: string, durationSeconds = DEFAULT_VOICE_PK_DURATION) {
    if (!Number.isInteger(durationSeconds) || !(VOICE_PK_DURATIONS as readonly number[]).includes(durationSeconds)) throw new BadRequestException('Unsupported PK duration');
    const [roomA, roomB] = await Promise.all([
      this.voiceRoomModel.findById(roomAId),
      this.voiceRoomModel.findById(roomBId),
    ]);
    if (!roomA || !roomA.isLive || roomA.status !== 'live' || roomA.host.toString() !== hostAId) {
      throw new ForbiddenException('Only the host of a live room can invite a PK opponent');
    }
    if (!roomB || !roomB.isLive || roomB.status !== 'live') throw new NotFoundException('Opponent room is no longer live');
    if (roomA.privacy === 'private' || roomB.privacy === 'private') throw new ForbiddenException('Both rooms must be public for PK');
    if (roomAId === roomBId || roomA.host.toString() === roomB.host.toString()) throw new ForbiddenException('Choose a different host');
    const inviteExpiresAt = new Date(Date.now() + 60_000);
    try {
      const pk = await this.voiceRoomModel.db.transaction(async session => {
        for (const id of [roomAId, roomBId]) {
          const reserved = await this.voiceRoomModel.updateOne({ _id: id, isLive: true, status: 'live', privacy: { $ne: 'private' } }, { $inc: { pkRevision: 1 } }, { session });
          if (!reserved.matchedCount) throw new ForbiddenException('Both rooms must be live and public');
        }
        return new this.voiceRoomPkModel({
        roomLocks: [roomAId, roomBId], roomA: roomAId, roomB: roomBId,
        hostA: hostAId, hostB: roomB.host.toString(), status: 'invited', inviteExpiresAt,
        roomTitleA: roomA.title, roomTitleB: roomB.title, durationSeconds, scores: { hostA: 0, hostB: 0 },
      }).save({ session });
      });
      const populated = await this.populateVoiceRoomPk(pk);
      this.onRoomPkUpdated?.(populated);
      this.onRoomPkInvitation?.(populated);
      return populated;
    } catch (error: any) {
      if (error?.code === 11000) throw new ForbiddenException('One of these rooms already has a pending or active PK');
      throw error;
    }
  }

  async respondVoiceRoomPk(pkId: string, hostId: string, accept: boolean) {
    const pk = await this.voiceRoomPkModel.findOne({ _id: pkId, hostB: hostId, roomLocks: { $exists: true }, status: 'invited', inviteExpiresAt: { $gt: new Date() } });
    if (!pk) throw new NotFoundException('PK invitation expired or unavailable');
    if (!accept) {
      const declined = await this.voiceRoomPkModel.findOneAndUpdate(
        { _id: pkId, hostB: hostId, status: 'invited', inviteExpiresAt: { $gt: new Date() } },
        { $set: { status: 'declined', result: 'cancelled', endReason: 'declined', endedAt: new Date() }, $unset: { roomLocks: 1 } },
        { new: true },
      );
      if (declined) this.onRoomPkUpdated?.(await this.populateVoiceRoomPk(declined));
      return declined;
    }
    const active = await this.voiceRoomModel.db.transaction(async session => {
      for (const id of [pk.roomA, pk.roomB]) {
        const live = await this.voiceRoomModel.updateOne({ _id: id, isLive: true, status: 'live', privacy: { $ne: 'private' } }, { $inc: { pkRevision: 1 } }, { session });
        if (!live.matchedCount) throw new ForbiddenException('Both rooms must be live and public');
      }
      const startedAt = new Date();
      return this.voiceRoomPkModel.findOneAndUpdate(
      { _id: pkId, hostB: hostId, status: 'invited', inviteExpiresAt: { $gt: startedAt } },
      { $set: { status: 'active', startedAt, endsAt: new Date(startedAt.getTime() + pk.durationSeconds * 1000), inviteExpiresAt: null } },
      { new: true, session },
    );
    });
    if (!active) throw new NotFoundException('PK invitation expired or already answered');
    const populated = await this.populateVoiceRoomPk(active);
    this.onRoomPkUpdated?.(populated);
    return populated;
  }

  async cancelVoiceRoomPk(pkId: string, hostId: string) {
    const cancelled = await this.voiceRoomPkModel.findOneAndUpdate(
      { _id: pkId, hostA: hostId, status: 'invited' },
      { $set: { status: 'ended', result: 'cancelled', endReason: 'cancelled_by_sender', endedAt: new Date() }, $unset: { roomLocks: 1 } },
      { new: true },
    );
    if (!cancelled) throw new NotFoundException('Pending PK invitation not found');
    const populated = await this.populateVoiceRoomPk(cancelled);
    this.onRoomPkUpdated?.(populated);
    return populated;
  }

  async endVoiceRoomPk(pkId: string, hostId: string, reason = 'host_ended') {
    // Keep authorization on every retry, including already completed sessions.
    const pk = await this.voiceRoomPkModel.findOne({ _id: pkId, $or: [{ hostA: hostId }, { hostB: hostId }] });
    if (!pk) throw new NotFoundException('PK session not found');
    if (['ended', 'expired', 'declined'].includes(pk.status)) return this.populateVoiceRoomPk(pk);
    if (pk.status !== 'active') throw new ForbiddenException('Only an active PK battle can be ended');
    const ended = await this.finishVoiceRoomPk(pk, reason);
    if (ended) {
      const populated = await this.populateVoiceRoomPk(ended);
      this.onRoomPkUpdated?.(populated);
      return populated;
    }
    // Another host, room cleanup, or the expiry job won the conditional update.
    const completed = await this.voiceRoomPkModel.findOne({
      _id: pkId, $or: [{ hostA: hostId }, { hostB: hostId }], status: { $in: ['ended', 'expired', 'declined'] },
    });
    if (!completed) throw new ForbiddenException('PK state changed. Refresh and try again.');
    return this.populateVoiceRoomPk(completed);
  }

  getAgoraUid(userId: string): number {
    let uid = 0;
    for (let i = 0; i < userId.length; i++) { uid = (uid << 5) - uid + userId.charCodeAt(i); uid |= 0; }
    return Math.abs(uid) || 1;
  }

  private async populateVoiceRoomPk(pk: any) {
    return this.voiceRoomPkModel.db.transaction(async session => {
      const snapshot = await this.voiceRoomPkModel.findById(pk._id).session(session);
      if (!snapshot) throw new NotFoundException('PK session not found');
      for (const path of [
        { path: 'roomA', select: 'title coverUrl host seats isLive status' },
        { path: 'roomB', select: 'title coverUrl host seats isLive status' },
        { path: 'hostA', select: 'displayName username avatarUrl' },
        { path: 'hostB', select: 'displayName username avatarUrl' },
      ]) await snapshot.populate({ ...path, options: { session }, transform: (doc: any, id: any) => doc || { _id: id } });
      const audio = (host: any, room: any) => {
        const id = host?._id?.toString() || host?.toString();
        const seat = room?.seats?.find((entry: any) => entry.userId?.toString() === id);
        return { userId: id, uid: id ? this.getAgoraUid(id) : null, available: !!room?.isLive && room.status === 'live',
          isMuted: !seat || !!seat.isMuted || !!seat.moderatorMuted };
      };
      const supporters = async (side: 'hostA' | 'hostB') => {
        const rows = await this.contributionModel.find({ pk: snapshot._id.toString(), side }).session(session).sort({ coins: -1, user: 1 }).limit(10)
          .populate({ path: 'user', select: 'displayName username avatarUrl', transform: (doc: any, id: any) => doc || { _id: id } }).lean();
        return rows.map((row: any, index) => ({ userId: row.user?._id?.toString() || String(row.user), rank: index + 1,
          displayName: row.user?.displayName || row.user?.username || 'Supporter', avatarUrl: row.user?.avatarUrl || null, coins: row.coins }));
      };
      const hostA = await supporters('hostA');
      const hostB = await supporters('hostB');
      const totals = await this.contributionModel.aggregate<{ _id: string; coins: number; count: number }>([
        { $match: { pk: snapshot._id } }, { $group: { _id: '$side', coins: { $sum: '$coins' }, count: { $sum: 1 } } },
      ]).session(session);
      const totalFor = (side: string) => totals.find(row => row._id === side);
      return { ...snapshot.toObject(), hostAudio: { hostA: audio(snapshot.hostA, snapshot.roomA), hostB: audio(snapshot.hostB, snapshot.roomB) }, topGifters: { hostA, hostB }, supporterTotals: { hostA: totalFor('hostA')?.coins ?? 0, hostB: totalFor('hostB')?.coins ?? 0 }, supporterCounts: { hostA: totalFor('hostA')?.count ?? 0, hostB: totalFor('hostB')?.count ?? 0 } };
    }, { readConcern: { level: 'snapshot' } });
  }

  private async finishVoiceRoomPk(pk: VoiceRoomPk, reason: string) {
    return this.voiceRoomPkModel.findOneAndUpdate(
      { _id: pk._id, status: 'active', roomLocks: { $exists: true } },
      [{ $set: { status: 'ended', endReason: reason, endedAt: '$$NOW',
        result: { $cond: [{ $eq: ['$scores.hostA', '$scores.hostB'] }, 'draw', { $cond: [{ $gt: ['$scores.hostA', '$scores.hostB'] }, 'hostA', 'hostB'] }] }
      } }, { $unset: 'roomLocks' }], { new: true },
    );
  }

  @Cron('*/5 * * * * *')
  async finalizeVoiceRoomPkSessions() {
    const now = new Date();
    const expiredInvites = await this.voiceRoomPkModel.find({ status: 'invited', inviteExpiresAt: { $lte: now } });
    for (const pk of expiredInvites) {
      const ended = await this.voiceRoomPkModel.findOneAndUpdate(
        { _id: pk._id, status: 'invited', inviteExpiresAt: { $lte: now } },
        { $set: { status: 'expired', result: 'cancelled', endReason: 'invite_expired', endedAt: new Date() }, $unset: { roomLocks: 1 } },
        { new: true },
      );
      if (ended) this.onRoomPkUpdated?.(await this.populateVoiceRoomPk(ended));
    }
    const expiredMatches = await this.voiceRoomPkModel.find({ status: 'active', endsAt: { $lte: now } });
    for (const pk of expiredMatches) {
      const ended = await this.finishVoiceRoomPk(pk, 'expired');
      if (ended) this.onRoomPkUpdated?.(await this.populateVoiceRoomPk(ended));
    }
  }

  async findActiveRoomForUser(userId: string): Promise<VoiceRoom | null> {
    return this.voiceRoomModel.findOne({
      host: userId,
      status: { $in: ['live', 'disconnected'] },
    });
  }

  async endRoom(roomId: string, userId?: string, reason = 'ended', heartbeatCutoff?: Date, disconnectedAt?: Date): Promise<VoiceRoom> {
    const room = await this.voiceRoomModel.findById(roomId);
    if (!room) {
      throw new NotFoundException('Voice room not found');
    }

    if (userId && room.host.toString() !== userId) {
      throw new ForbiddenException('Only the host can end the voice room');
    }

    const saved = await this.voiceRoomModel.findOneAndUpdate(
      { _id: roomId, ...(disconnectedAt ? { isLive: true, status: 'disconnected', disconnectedAt } : heartbeatCutoff ? { isLive: true, status: 'live', lastHeartbeat: { $lt: heartbeatCutoff } } : { status: { $ne: 'ended' } }) }, { $set: { isLive: false, status: 'ended', endedAt: new Date(), cleanupCompletedAt: null, cleanupReason: reason, 'music.status': 'stopped', 'music.startedAt': null } }, { new: true },
    );
    const endedRoom = saved ?? await this.voiceRoomModel.findById(roomId);
    if (!endedRoom) throw new NotFoundException('Voice room not found');
    // A stale timeout must not clean up a room which has recovered.
    if (endedRoom.status !== 'ended') return endedRoom;
    await this.completeRoomCleanup(endedRoom);
    return (await this.voiceRoomModel.findById(roomId)) ?? endedRoom;
  }

  private async completeRoomCleanup(room: VoiceRoom): Promise<void> {
    if (room.status !== 'ended' || room.cleanupCompletedAt) return;
    const roomId = room._id.toString();
    const pks = await this.voiceRoomPkModel.find({ roomLocks: roomId, status: { $in: ['invited', 'active'] } });
    for (const pk of pks) {
      const endedPk = await this.voiceRoomPkModel.findOneAndUpdate(
        { _id: pk._id, roomLocks: roomId, status: { $in: ['invited', 'active'] } },
        { $set: { status: 'ended', result: 'cancelled', endReason: 'room_ended', endedAt: new Date() }, $unset: { roomLocks: 1 } }, { new: true },
      );
      if (endedPk) this.onRoomPkUpdated?.(await this.populateVoiceRoomPk(endedPk));
    }

    // Cancel all pending requests
    await this.seatRequestModel.updateMany(
      { roomId, status: 'pending' },
      { status: 'cancelled' },
    );
    await this.invitationModel.updateMany(
      { roomId, status: { $in: ['pending', 'accepting'] } },
      { status: 'cancelled' },
    );

    const hostId = (room.host as any)?._id?.toString() || room.host?.toString();
    // Do not acknowledge completion until all writes and notification dispatch finish.
    // These operations can safely run again after a crash or a failed attempt.
    this.onVoiceRoomEnded?.(roomId, room.cleanupReason || 'ended', hostId);
    await this.voiceRoomModel.updateOne(
      { _id: roomId, status: 'ended', cleanupCompletedAt: null },
      { $set: { cleanupCompletedAt: new Date() } },
    );
  }

  @Cron('*/30 * * * * *')
  async recoverIncompleteRoomCleanup() {
    // Null also matches historical ended rooms which predate the completion marker.
    const rooms = await this.voiceRoomModel.find({ status: 'ended', cleanupCompletedAt: null })
      .sort({ endedAt: 1, _id: 1 }).limit(50);
    for (const room of rooms) {
      try { await this.completeRoomCleanup(room); }
      catch (error) { this.logger.error(`Room cleanup retry failed for ${room._id}: ${error.message}`); }
    }
  }

  async heartbeat(roomId: string, userId: string): Promise<void> {
    await this.voiceRoomModel.updateOne(
      { _id: roomId, host: userId, isLive: true },
      { lastHeartbeat: new Date() },
    );
  }

  async markDisconnected(roomId: string, connectionId: string) {
    const room = await this.voiceRoomModel.findOneAndUpdate(
      { _id: roomId, isLive: true, status: 'live', hostConnectionId: connectionId },
      { $set: { status: 'disconnected', disconnectedAt: new Date(), 'music.status': 'stopped', 'music.startedAt': null }, $inc: { musicRevision: 1 } }, { new: true },
    );
    if (room) this.onRoomMusicUpdated?.(roomId, room.music, room.musicRevision);
    return room;
  }

  async bindHostConnection(roomId: string, hostId: string, connectionId: string) {
    return this.voiceRoomModel.findOneAndUpdate(
      { _id: roomId, host: hostId, isLive: true, status: { $in: ['live', 'disconnected'] } },
      { $set: { hostConnectionId: connectionId, status: 'live', disconnectedAt: null, lastHeartbeat: new Date() } }, { new: true },
    );
  }

  async updateViewerCount(roomId: string, count: number): Promise<void> {
    const room = await this.voiceRoomModel.findById(roomId);
    if (!room) return;

    room.viewerCount = count;
    if (count > (room.peakViewerCount || 0)) {
      room.peakViewerCount = count;
    }
    await room.save();
  }

  // --- SEAT MANAGEMENT ---

  async takeSeat(
    roomId: string,
    seatIndex: number,
    userData: {
      userId: string;
      displayName: string;
      username: string;
      avatarUrl?: string;
    },
  ): Promise<any[]> {
    if (!Types.ObjectId.isValid(roomId) || !Types.ObjectId.isValid(userData.userId)) throw new BadRequestException('Invalid room or user ID');
    if (await this.voiceRoomModel.exists({ _id: roomId, bannedUsers: userData.userId })) throw new ForbiddenException('You are banned from this room');
    const room = await this.voiceRoomModel.findById(roomId);
    if (!room || !room.isLive) throw new NotFoundException('Voice room is not active');
    if (!Number.isInteger(seatIndex) || seatIndex < 0 || seatIndex >= room.seats.length) {
      throw new ForbiddenException('Invalid seat index');
    }
    const hostId = (room.host as any)?._id?.toString() || room.host?.toString();
    if (seatIndex === 0 && hostId !== userData.userId) {
      throw new ForbiddenException('Seat 0 is reserved for the room host');
    }

    // A single Mongo update reserves the target seat and clears duplicate seats for this user.
    // The conditional match prevents two invitees from taking the same open seat concurrently.
    const updated = await this.voiceRoomModel.findOneAndUpdate(
      {
        _id: roomId,
        isLive: true,
        seats: { $elemMatch: { index: seatIndex, userId: null, isLocked: false } },
      },
      [{
        $set: {
          seats: {
            $map: {
              input: '$seats',
              as: 'seat',
              in: {
                $cond: [
                  { $eq: ['$$seat.index', seatIndex] },
                  { $mergeObjects: ['$$seat', {
                    userId: userData.userId,
                    displayName: userData.displayName,
                    username: userData.username,
                    avatarUrl: userData.avatarUrl || null,
                    isMuted: false, moderatorMuted: false,
                  }] },
                  { $cond: [
                    { $eq: [{ $ifNull: ['$$seat.userId', ''] }, userData.userId] },
                    { $mergeObjects: ['$$seat', { userId: null, displayName: null, username: null, avatarUrl: null, isMuted: false }] },
                    '$$seat',
                  ] },
                ],
              },
            },
          },
        },
      }],
      { new: true },
    );
    if (!updated) {
      const latest = await this.voiceRoomModel.findById(roomId);
      const seat = latest?.seats.find((s) => s.index === seatIndex);
      if (!latest?.isLive) throw new NotFoundException('Voice room is not active');
      if (!seat) throw new NotFoundException('Seat not found');
      if (seat.isLocked) throw new ForbiddenException('This seat is locked');
      throw new ForbiddenException('Seat is already occupied');
    }

    // Mark pending request as accepted
    await this.seatRequestModel.updateMany(
      { roomId, user: userData.userId, status: 'pending' },
      { status: 'accepted' },
    );
    await this.invitationModel.updateMany(
      { roomId, type: 'seat', seatIndex, status: 'pending' },
      { status: 'cancelled' },
    );

    if (this.onSeatsUpdated) {
      this.onSeatsUpdated(roomId, updated.seats);
    }

    return updated.seats;
  }

  async leaveSeat(roomId: string, seatIndex: number, userId: string): Promise<any[]> {
    const room = await this.voiceRoomModel.findById(roomId);
    if (!room) throw new NotFoundException('Voice room not found');

    const seat = room.seats.find((s) => s.index === seatIndex);
    if (!seat) throw new NotFoundException('Seat not found');

    if (seat.userId && seat.userId.toString() === userId) {
      seat.userId = null;
      seat.displayName = null;
      seat.username = null;
      seat.avatarUrl = null;
      seat.isMuted = false;
      seat.moderatorMuted = false;

      room.markModified('seats');
      await room.save();

      if (this.onSeatsUpdated) {
        this.onSeatsUpdated(roomId, room.seats);
      }
    }

    return room.seats;
  }

  async muteSeat(
    roomId: string,
    seatIndex: number,
    isMuted: boolean,
    expectedUserId?: string | null,
    administrative = false,
  ): Promise<any[]> {
    const room = await this.voiceRoomModel.findById(roomId);
    if (!room) throw new NotFoundException('Voice room not found');

    const seat = room.seats.find((s) => s.index === seatIndex);
    if (!seat) throw new NotFoundException('Seat not found');

    const expected = expectedUserId === undefined ? seat.userId?.toString() ?? null : expectedUserId;
    if (!administrative && !isMuted && seat.moderatorMuted) throw new ForbiddenException('A moderator must release this microphone first');
    const updated = await this.voiceRoomModel.findOneAndUpdate(
      { _id: roomId, isLive: true, seats: { $elemMatch: { index: seatIndex, userId: expected, ...(!administrative && !isMuted ? { moderatorMuted: { $ne: true } } : {}) } } },
      { $set: { 'seats.$.isMuted': isMuted, ...(administrative ? { 'seats.$.moderatorMuted': isMuted } : {}) } },
      { new: true },
    );
    if (!updated) throw new ForbiddenException('Seat changed. Refresh and try again.');

    if (this.onSeatsUpdated) {
      this.onSeatsUpdated(roomId, updated.seats);
    }

    return updated.seats;
  }

  async lockSeat(
    roomId: string,
    seatIndex: number,
    isLocked: boolean,
  ): Promise<any[]> {
    const room = await this.voiceRoomModel.findById(roomId);
    if (!room) throw new NotFoundException('Voice room not found');

    const seat = room.seats.find((s) => s.index === seatIndex);
    if (!seat) throw new NotFoundException('Seat not found');
    if (seatIndex === 0) throw new ForbiddenException('The host seat cannot be locked');
    if (isLocked && seat.userId) throw new ForbiddenException('Remove the occupant before locking this seat');
    if (seat.isLocked === isLocked) return room.seats;

    const updated = await this.voiceRoomModel.findOneAndUpdate(
      {
        _id: roomId,
        isLive: true,
        seats: { $elemMatch: { index: seatIndex, isLocked: !isLocked, ...(isLocked ? { userId: null } : {}) } },
      },
      { $set: { 'seats.$.isLocked': isLocked } },
      { new: true },
    );
    if (!updated) throw new ForbiddenException('Seat changed. Refresh and try again.');

    if (this.onSeatsUpdated) {
      this.onSeatsUpdated(roomId, updated.seats);
    }

    return updated.seats;
  }

  async assertRoomManager(roomId: string, userId: string) {
    if (!Types.ObjectId.isValid(roomId)) throw new ForbiddenException('Invalid room ID');
    const room = await this.voiceRoomModel.findOne({ _id: roomId, isLive: true,
      status: { $in: ['live', 'disconnected'] }, $or: [{ host: userId }, { moderators: userId }] });
    if (!room) throw new ForbiddenException('Host or moderator permission required');
    return room;
  }

  async manageSeatRequest(roomId: string, actorId: string, requestId: string, targetId: string, status: 'accepted' | 'rejected', seatIndex?: number) {
    for (const id of [roomId, requestId, targetId]) if (!Types.ObjectId.isValid(id)) throw new ForbiddenException('Invalid request identifier');
    const result = await this.voiceRoomModel.db.transaction(async session => {
      const room = await this.voiceRoomModel.findOne({ _id: roomId, isLive: true,
        status: { $in: ['live', 'disconnected'] }, $or: [{ host: actorId }, { moderators: actorId }] }).session(session);
      if (!room) throw new ForbiddenException('Host or moderator permission required');
      const request = await this.seatRequestModel.findOne({ _id: requestId, roomId, user: targetId, status: 'pending' }).session(session);
      if (!request) throw new ForbiddenException('Seat request is no longer pending in this room');
      let updated = room;
      if (status === 'accepted') {
        if (!Number.isInteger(seatIndex) || seatIndex! <= 0 || seatIndex! >= room.seats.length || room.host.toString() === targetId) throw new ForbiddenException('Invalid guest seat');
        const user = await this.usersService.findById(targetId);
        if (!user) throw new NotFoundException('User not found');
        const reserved = await this.voiceRoomModel.findOneAndUpdate({ _id: roomId, isLive: true,
          'seats.userId': { $ne: targetId }, seats: { $elemMatch: { index: seatIndex, userId: null, isLocked: false } } },
          { $inc: { seatRequestRevision: 1 }, $set: {
            'seats.$.userId': targetId, 'seats.$.displayName': user.displayName || user.username,
            'seats.$.username': user.username, 'seats.$.avatarUrl': user.avatarUrl || null,
            'seats.$.isMuted': false, 'seats.$.moderatorMuted': false,
          } }, { new: true, session });
        if (!reserved) throw new ForbiddenException('Seat changed or user is already seated');
        updated = reserved;
      } else {
        await this.voiceRoomModel.updateOne({ _id: roomId }, { $inc: { seatRequestRevision: 1 } }, { session });
      }
      await this.seatRequestModel.updateOne({ _id: requestId, roomId, user: targetId, status: 'pending' }, { $set: { status } }, { session });
      if (status === 'accepted') {
        await this.seatRequestModel.updateMany({ roomId, user: targetId, status: 'pending' }, { $set: { status: 'cancelled' } }, { session });
        await this.invitationModel.updateMany({ roomId, type: 'seat', status: 'pending', $or: [{ seatIndex }, { recipient: targetId }] }, { $set: { status: 'cancelled' } }, { session });
      }
      return updated.seats;
    });
    if (status === 'accepted') this.onSeatsUpdated?.(roomId, result);
    return result;
  }

  async createInvitation(input: {
    roomId: string;
    inviterId: string;
    recipientId: string;
    type: 'room' | 'seat';
    seatIndex?: number;
  }): Promise<RoomInvitation> {
    for (const id of [input.roomId, input.recipientId]) if (!Types.ObjectId.isValid(id)) throw new ForbiddenException('Invalid invitation identifier');
    const room = await this.assertRoomManager(input.roomId, input.inviterId);
    if ((await this.voiceRoomModel.exists({ _id: input.roomId, bannedUsers: input.recipientId }))) throw new ForbiddenException('This user is banned from the room');
    if (!(await this.usersService.findById(input.recipientId))) throw new NotFoundException('Target user not found');
    const hostId = (room.host as any)?._id?.toString() || room.host?.toString();
    if (input.type === 'seat' && input.recipientId === hostId) throw new ForbiddenException('The host already owns the host seat');
    if (input.recipientId === input.inviterId) throw new ForbiddenException('You cannot invite yourself');

    if (input.type === 'seat') {
      if (!Number.isInteger(input.seatIndex) || input.seatIndex! <= 0 || input.seatIndex! >= room.seats.length) {
        throw new ForbiddenException('Invalid guest seat');
      }
      const seat = room.seats.find((item) => item.index === input.seatIndex);
      if (!seat || seat.isLocked || seat.userId) throw new ForbiddenException('This seat is not available');
    }
    const existing = await this.invitationModel.findOne({
      roomId: input.roomId, recipient: input.recipientId, type: input.type,
      ...(input.type === 'seat' ? { seatIndex: input.seatIndex } : {}),
      status: 'pending', expiresAt: { $gt: new Date() },
    });
    if (existing) return existing.populate('inviter', 'displayName username avatarUrl');

    const invitation = await new this.invitationModel({
      roomId: room._id,
      inviter: input.inviterId,
      recipient: input.recipientId,
      type: input.type,
      seatIndex: input.type === 'seat' ? input.seatIndex : null,
      roomTitle: room.title,
      roomCoverUrl: room.coverUrl || null,
      expiresAt: new Date(Date.now() + 5 * 60 * 1000),
    }).save();
    return invitation.populate('inviter', 'displayName username avatarUrl');
  }

  async getMyInvitations(userId: string): Promise<RoomInvitation[]> {
    const now = new Date();
    await this.invitationModel.updateMany(
      { recipient: userId, status: { $in: ['pending', 'accepting'] }, expiresAt: { $lte: now } },
      { status: 'expired' },
    );
    await this.invitationModel.updateMany(
      { recipient: userId, status: 'accepting', expiresAt: { $gt: now }, updatedAt: { $lt: new Date(now.getTime() - 30_000) } },
      { status: 'pending' },
    );
    return this.invitationModel.find({ recipient: userId, status: 'pending', expiresAt: { $gt: now } })
      .populate('inviter', 'displayName username avatarUrl')
      .sort({ createdAt: -1 })
      .exec();
  }

  async acceptInvitation(invitationId: string, userId: string): Promise<RoomInvitation> {
    const now = new Date();
    const invitation = await this.invitationModel.findOneAndUpdate(
      {
        _id: invitationId,
        recipient: userId,
        expiresAt: { $gt: now },
        $or: [
          { status: 'pending' },
          { status: 'accepting', updatedAt: { $lt: new Date(now.getTime() - 30_000) } },
        ],
      },
      { status: 'accepting' },
      { new: true },
    );
    if (!invitation) throw new ForbiddenException('Invitation is expired or no longer available');
    try {
      if (await this.voiceRoomModel.exists({ _id: invitation.roomId, bannedUsers: userId })) throw new ForbiddenException('You are banned from this room');
      if (invitation.type === 'seat') {
        const user = await this.usersService.findById(userId);
        if (!user) throw new NotFoundException('User not found');
        await this.takeSeat(invitation.roomId.toString(), invitation.seatIndex!, {
          userId,
          displayName: user.displayName || user.username,
          username: user.username,
          avatarUrl: user.avatarUrl || undefined,
        });
      } else {
        const room = await this.voiceRoomModel.findOne({ _id: invitation.roomId, isLive: true, status: 'live' });
        if (!room) throw new NotFoundException('Voice room is no longer live');
      }
      const accepted = await this.invitationModel.findOneAndUpdate(
        { _id: invitation._id, recipient: userId, status: 'accepting' },
        { status: 'accepted' },
        { new: true },
      );
      if (!accepted) throw new ForbiddenException('Invitation could not be completed');
      return accepted.populate('inviter', 'displayName username avatarUrl');
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      await this.invitationModel.updateOne(
        { _id: invitation._id, recipient: userId, status: 'accepting' },
        { status: invitation.expiresAt <= new Date() ? 'expired' : /seat is already occupied|seat is locked|seat is not available/i.test(message) ? 'cancelled' : 'pending' },
      );
      throw error;
    }
  }

  async rejectInvitation(invitationId: string, userId: string): Promise<RoomInvitation> {
    const invitation = await this.invitationModel.findOneAndUpdate(
      { _id: invitationId, recipient: userId, status: 'pending', expiresAt: { $gt: new Date() } },
      { status: 'rejected' },
      { new: true },
    );
    if (!invitation) throw new NotFoundException('Invitation is expired or no longer available');
    return invitation;
  }

  async kickSeat(roomId: string, seatIndex: number, expectedUserId: string): Promise<{ seats: any[]; kickedUserId: string | null }> {
    const room = await this.voiceRoomModel.findById(roomId);
    if (!room) throw new NotFoundException('Voice room not found');
    if (seatIndex <= 0) throw new ForbiddenException('The host seat cannot be removed');

    const seat = room.seats.find((s) => s.index === seatIndex);
    if (!seat) throw new NotFoundException('Seat not found');

    const kickedUserId = seat.userId ? seat.userId.toString() : null;
    if (!kickedUserId || kickedUserId !== expectedUserId) throw new ForbiddenException('Seat occupant changed. Refresh and try again.');

    const updated = await this.voiceRoomModel.findOneAndUpdate(
      { _id: roomId, isLive: true, seats: { $elemMatch: { index: seatIndex, userId: kickedUserId } } },
      { $set: {
        'seats.$.userId': null,
        'seats.$.displayName': null,
        'seats.$.username': null,
        'seats.$.avatarUrl': null,
        'seats.$.isMuted': false, 'seats.$.moderatorMuted': false,
      } },
      { new: true },
    );
    if (!updated) throw new ForbiddenException('Seat changed. Refresh and try again.');

    if (this.onSeatsUpdated) {
      this.onSeatsUpdated(roomId, updated.seats);
    }

    return { seats: updated.seats, kickedUserId };
  }

  // --- SEAT REQUESTS ---

  async createSeatRequest(
    roomId: string,
    userId: string,
    seatIndex = -1,
  ): Promise<SeatRequest> {
    await this.assertCanEnter(roomId, userId);
    const existing = await this.seatRequestModel.findOne({
      roomId,
      user: userId,
      status: 'pending',
    });

    if (existing) {
      existing.seatIndex = seatIndex;
      return existing.save();
    }

    const request = new this.seatRequestModel({
      roomId,
      user: userId,
      seatIndex,
      status: 'pending',
    });

    return (await request.save()).populate('user', 'displayName username avatarUrl currentLevel levelBadgeUrl');
  }

  async cancelSeatRequest(roomId: string, userId: string): Promise<void> {
    await this.seatRequestModel.updateMany(
      { roomId, user: userId, status: 'pending' },
      { status: 'cancelled' },
    );
  }

  async getPendingRequests(roomId: string): Promise<SeatRequest[]> {
    return this.seatRequestModel
      .find({ roomId, status: 'pending' })
      .populate('user', 'displayName username avatarUrl currentLevel levelBadgeUrl')
      .sort({ createdAt: 1 })
      .exec();
  }

  async respondToSeatRequest(
    requestId: string,
    status: 'accepted' | 'rejected',
  ): Promise<SeatRequest> {
    const request = await this.seatRequestModel.findById(requestId);
    if (!request) {
      throw new NotFoundException('Request not found');
    }
    request.status = status;
    return request.save();
  }

  // --- GIFTS & RANKING ---

  async addGiftsTotal(roomId: string, amount: number): Promise<void> {
    await this.voiceRoomModel.findByIdAndUpdate(roomId, {
      $inc: { totalGiftsReceived: amount },
    });
  }

  // --- AGORA TOKEN GENERATION ---

  generateAgoraToken(
    channelName: string,
    uid: number,
    role: 'publisher' | 'subscriber',
  ): string {
    const appId = this.configService.get<string>('AGORA_APP_ID');
    const appCertificate = this.configService.get<string>(
      'AGORA_APP_CERTIFICATE',
    );

    if (!appId || !appCertificate) {
      throw new Error('Agora credentials are not configured');
    }

    // Recheck seat ownership frequently while publishing.
    const expireSeconds = 60;
    const tokenRole =
      role === 'publisher' ? RtcRole.PUBLISHER : RtcRole.SUBSCRIBER;

    return RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      channelName,
      uid,
      tokenRole,
      expireSeconds,
      expireSeconds,
    );
  }

  getAgoraAppId(): string {
    return this.configService.get<string>('AGORA_APP_ID') || '';
  }

  // --- ADMIN METHODS ---

  async findAllForAdmin(
    page = 1,
    limit = 20,
    status?: string,
  ): Promise<{ data: VoiceRoom[]; total: number }> {
    const skip = (page - 1) * limit;
    const filter: any = {};
    if (status) filter.status = status;

    const [data, total] = await Promise.all([
      this.voiceRoomModel
        .find(filter)
        .sort({ startedAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('host', 'displayName username avatarUrl')
        .exec(),
      this.voiceRoomModel.countDocuments(filter).exec(),
    ]);

    return { data, total };
  }

  // --- ZOMBIE ROOM CLEANUP ---

  @Cron(CronExpression.EVERY_MINUTE)
  async cleanupZombieRooms() {
    const graceCutoff = new Date(Date.now() - 3 * 60 * 1000);

    const zombies = await this.voiceRoomModel.find({
      isLive: true,
      $or: [{ status: 'live', lastHeartbeat: { $lt: graceCutoff } }, { status: 'disconnected', disconnectedAt: { $lt: graceCutoff } }],
    });

    if (zombies.length === 0) return;

    this.logger.log(`Found ${zombies.length} zombie voice rooms. Ending them.`);

    const roomIds: string[] = [];
    for (const zombie of zombies) {
      const ended = await this.endRoom(zombie._id.toString(), undefined, 'heartbeat_timeout', zombie.status === 'live' ? graceCutoff : undefined, zombie.status === 'disconnected' ? zombie.disconnectedAt! : undefined);
      if (ended.status === 'ended') roomIds.push(zombie._id.toString());
    }

    if (this.onZombieCleanup) {
      try {
        this.onZombieCleanup(roomIds);
      } catch (err) {
        this.logger.error(`Error in onZombieCleanup: ${err.message}`);
      }
    }
  }
}
