import { countryFilter } from '../common/country-filter';
import {
  Controller,
  Get,
  Post,
  Delete,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { VoiceRoomsService } from './voice-rooms.service';
import { CreateVoiceRoomDto } from './dto/create-voice-room.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AdminAuthGuard } from '../auth/guards/admin-auth.guard';
import { Types } from 'mongoose';
import { FileInterceptor } from '@nestjs/platform-express';
import { StorageService } from '../storage/storage.service';
import { UpdateVoiceRoomSettingsDto } from './dto/update-voice-room-settings.dto';
import { VOICE_PK_DURATIONS, DEFAULT_VOICE_PK_DURATION } from './pk-options';
import { ROOM_THEMES } from './room-themes';

@Controller('voice-rooms')
export class VoiceRoomsController {
  constructor(
    private readonly voiceRoomsService: VoiceRoomsService,
    private readonly storageService: StorageService,
  ) {}

  @UseGuards(JwtAuthGuard)
  @Post()
  async create(
    @CurrentUser() user: any,
    @Body() createVoiceRoomDto: CreateVoiceRoomDto,
  ) {
    return this.voiceRoomsService.create(user.userId, createVoiceRoomDto);
  }

  @UseGuards(JwtAuthGuard)
  @Get('invitations/me')
  async getMyInvitations(@CurrentUser() user: any) {
    return this.voiceRoomsService.getMyInvitations(user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('invitations/:invitationId/accept')
  async acceptInvitation(@CurrentUser() user: any, @Param('invitationId') invitationId: string) {
    if (!Types.ObjectId.isValid(invitationId)) throw new BadRequestException('Invalid invitation ID');
    return this.voiceRoomsService.acceptInvitation(invitationId, user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('invitations/:invitationId/reject')
  async rejectInvitation(@CurrentUser() user: any, @Param('invitationId') invitationId: string) {
    if (!Types.ObjectId.isValid(invitationId)) throw new BadRequestException('Invalid invitation ID');
    return this.voiceRoomsService.rejectInvitation(invitationId, user.userId);
  }

  @Get()
  async findAll(
    @Query('page') page = '1',
    @Query('limit') limit = '20',
    @Query('sort') sort: 'viewers' | 'gifts' | 'newest' = 'viewers',
    @Query('category') category?: string,
    @Query('country') country?: string,
  ) {
    const pageNum = parseInt(page, 10) || 1;
    const limitNum = parseInt(limit, 10) || 20;
    return this.voiceRoomsService.findAllLive(pageNum, limitNum, sort, category, countryFilter(country));
  }

  @UseGuards(JwtAuthGuard)
  @Get('active/me')
  async getMyActiveRoom(@CurrentUser() user: any) {
    const room = await this.voiceRoomsService.findActiveRoomForUser(user.userId);
    return room || null;
  }

  @Get('themes')
  getRoomThemes() {
    return ROOM_THEMES;
  }

  @UseGuards(JwtAuthGuard)
  @Patch(':id/settings')
  @UseInterceptors(FileInterceptor('file', {
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (_request, file, callback) => {
      if (!['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'].includes(file.mimetype)) {
        callback(new BadRequestException('Room cover must be a JPG, PNG, WebP, or HEIC image'), false);
        return;
      }
      callback(null, true);
    },
  }))
  async updateSettings(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: UpdateVoiceRoomSettingsDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid room ID');
    const current = await this.voiceRoomsService.findById(id);
    const hostId = (current.host as any)?._id?.toString() || current.host?.toString();
    if (hostId !== user.userId || !current.isLive || current.status !== 'live') {
      throw new ForbiddenException('Only the host of a live room can update its settings');
    }

    const newCoverUrl = file ? await this.storageService.uploadFile(file, 'room-covers') : undefined;
    try {
      const updated = await this.voiceRoomsService.updateSettings(id, user.userId, {
        title: body.title,
        themeId: body.themeId,
        countryCode: body.countryCode,
        coverUrl: newCoverUrl,
      });
      if (newCoverUrl && current.coverUrl) await this.storageService.deleteRoomCover(current.coverUrl);
      return updated;
    } catch (error) {
      if (newCoverUrl) await this.storageService.deleteRoomCover(newCoverUrl);
      throw error;
    }
  }

  @UseGuards(JwtAuthGuard)
  @Patch(':id/moderators')
  async updateModerator(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: { userId: string; action: 'add' | 'remove' },
  ) {
    if (!Types.ObjectId.isValid(id) || !Types.ObjectId.isValid(body?.userId)) {
      throw new BadRequestException('Invalid room or user ID');
    }
    if (body.action !== 'add' && body.action !== 'remove') {
      throw new BadRequestException('Action must be add or remove');
    }
    return { moderators: await this.voiceRoomsService.updateModerator(id, user.userId, body.userId, body.action) };
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/bans')
  getBans(@CurrentUser() user: any, @Param('id') id: string) {
    return this.voiceRoomsService.getBannedUsers(id, user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Patch(':id/bans')
  updateBan(@CurrentUser() user: any, @Param('id') id: string, @Body() body: { userId: string; action: 'ban' | 'unban' }) {
    if (body?.action !== 'ban' && body?.action !== 'unban') throw new BadRequestException('Invalid ban action');
    return this.voiceRoomsService.updateBan(id, user.userId, body.userId, body.action);
  }

  @UseGuards(JwtAuthGuard)
  @Patch(':id/privacy')
  updatePrivacy(@CurrentUser() user: any, @Param('id') id: string, @Body() body: { privacy: 'public' | 'private' }) {
    return this.voiceRoomsService.updatePrivacy(id, user.userId, body?.privacy);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/music/tracks')
  @UseInterceptors(FileInterceptor('file', {
    limits: { fileSize: 50 * 1024 * 1024 },
    fileFilter: (_request, file, callback) => {
      if (!['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/x-wav'].includes(file.mimetype)) {
        callback(new BadRequestException('Choose an MP3, M4A, AAC, or WAV file'), false);
        return;
      }
      callback(null, true);
    },
  }))
  async addMusicTrack(@CurrentUser() user: any, @Param('id') id: string, @UploadedFile() file?: Express.Multer.File) {
    if (!file) throw new BadRequestException('Music file is required');
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid room ID');
    const room = await this.voiceRoomsService.findById(id);
    if ((room.host as any)?._id?.toString() !== user.userId || !room.isLive || room.status !== 'live') {
      throw new ForbiddenException('Only the live room host can add music');
    }
    const url = await this.storageService.uploadFile(file, 'room-music');
    try {
      return await this.voiceRoomsService.addMusicTrack(id, user.userId, file.originalname.replace(/\.[^.]+$/, ''), url);
    } catch (error) {
      await this.storageService.deleteRoomMusic(url);
      throw error;
    }
  }

  @UseGuards(JwtAuthGuard)
  @Patch(':id/music')
  updateMusic(@CurrentUser() user: any, @Param('id') id: string,
    @Body() body: { action: 'play' | 'stop' | 'volume'; trackId?: string; volume?: number; expectedRevision?: number }) {
    return this.voiceRoomsService.updateMusic(id, user.userId, body?.action, body?.trackId, body?.volume, body?.expectedRevision);
  }

  @UseGuards(JwtAuthGuard)
  @Get('pk/durations')
  getPkDurations() { return { defaultSeconds: DEFAULT_VOICE_PK_DURATION, options: VOICE_PK_DURATIONS }; }

  @UseGuards(JwtAuthGuard)
  @Get('pk/history/me')
  getMyPkHistory(@CurrentUser() user: any, @Query('cursor') cursor?: string, @Query('limit') limit = '20') {
    return this.voiceRoomsService.getVoiceRoomPkHistory(user.userId, undefined, cursor, Number(limit));
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/pk/history')
  getRoomPkHistory(@CurrentUser() user: any, @Param('id') id: string, @Query('cursor') cursor?: string, @Query('limit') limit = '20') {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid room ID');
    return this.voiceRoomsService.assertCanEnter(id, user.userId, true).then(() => this.voiceRoomsService.getVoiceRoomPkHistory(user.userId, id, cursor, Number(limit)));
  }

  @UseGuards(JwtAuthGuard)
  @Get('pk/:pkId')
  getPkResult(@CurrentUser() user: any, @Param('pkId') pkId: string, @Query('roomId') roomId?: string) {
    return roomId
      ? this.voiceRoomsService.assertCanEnter(roomId, user.userId, true).then(() => this.voiceRoomsService.getVoiceRoomPkResult(pkId, user.userId, roomId))
      : this.voiceRoomsService.getVoiceRoomPkResult(pkId, user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/pk/opponents')
  async getPkOpponents(@CurrentUser() user: any, @Param('id') id: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid room ID');
    return this.voiceRoomsService.getPkOpponents(id, user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/pk')
  async getRoomPk(@CurrentUser() user: any, @Param('id') id: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid room ID');
    await this.voiceRoomsService.assertCanEnter(id, user.userId);
    return this.voiceRoomsService.getVoiceRoomPk(id);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/pk/invitations')
  async invitePk(@CurrentUser() user: any, @Param('id') id: string, @Body() body: { opponentRoomId: string; durationSeconds?: number }) {
    if (!Types.ObjectId.isValid(id) || !Types.ObjectId.isValid(body?.opponentRoomId)) throw new BadRequestException('Invalid room ID');
    return this.voiceRoomsService.inviteVoiceRoomPk(id, body.opponentRoomId, user.userId, body.durationSeconds);
  }

  @UseGuards(JwtAuthGuard)
  @Post('pk/:pkId/accept')
  async acceptPk(@CurrentUser() user: any, @Param('pkId') pkId: string) {
    if (!Types.ObjectId.isValid(pkId)) throw new BadRequestException('Invalid PK ID');
    return this.voiceRoomsService.respondVoiceRoomPk(pkId, user.userId, true);
  }

  @UseGuards(JwtAuthGuard)
  @Post('pk/:pkId/decline')
  async declinePk(@CurrentUser() user: any, @Param('pkId') pkId: string) {
    if (!Types.ObjectId.isValid(pkId)) throw new BadRequestException('Invalid PK ID');
    return this.voiceRoomsService.respondVoiceRoomPk(pkId, user.userId, false);
  }

  @UseGuards(JwtAuthGuard)
  @Post('pk/:pkId/cancel')
  async cancelPk(@CurrentUser() user: any, @Param('pkId') pkId: string) {
    if (!Types.ObjectId.isValid(pkId)) throw new BadRequestException('Invalid PK ID');
    return this.voiceRoomsService.cancelVoiceRoomPk(pkId, user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('pk/:pkId/end')
  async endPk(@CurrentUser() user: any, @Param('pkId') pkId: string) {
    if (!Types.ObjectId.isValid(pkId)) throw new BadRequestException('Invalid PK ID');
    return this.voiceRoomsService.endVoiceRoomPk(pkId, user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/invitations')
  async inviteUser(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: { recipientId: string; type: 'room' | 'seat'; seatIndex?: number },
  ) {
    if (!Types.ObjectId.isValid(id) || !Types.ObjectId.isValid(body.recipientId)) {
      throw new BadRequestException('Invalid room or user ID');
    }
    if (body.type !== 'room' && body.type !== 'seat') throw new BadRequestException('Invalid invitation type');
    return this.voiceRoomsService.createInvitation({
      roomId: id,
      inviterId: user.userId,
      recipientId: body.recipientId,
      type: body.type,
      seatIndex: body.seatIndex,
    });
  }

  // --- ADMIN ROUTES (Defined before :id to prevent route shadowing) ---

  @UseGuards(AdminAuthGuard)
  @Get('admin/all')
  async findAllForAdmin(
    @Query('page') page = '1',
    @Query('limit') limit = '20',
    @Query('status') status?: string,
  ) {
    const pageNum = parseInt(page, 10) || 1;
    const limitNum = parseInt(limit, 10) || 20;
    return this.voiceRoomsService.findAllForAdmin(pageNum, limitNum, status);
  }

  @UseGuards(AdminAuthGuard)
  @Delete('admin/:id/force-end')
  async adminForceEndRoom(@Param('id') id: string) {
    return this.voiceRoomsService.endRoom(id, undefined, 'admin_forced');
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id')
  async findOne(@CurrentUser() user: any, @Param('id') id: string) {
    return this.voiceRoomsService.assertCanEnter(id, user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/agora-token')
  async getAgoraToken(@CurrentUser() user: any, @Param('id') id: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid room ID');
    const room = await this.voiceRoomsService.assertCanEnter(id, user.userId);
    if (!room.isLive) throw new BadRequestException('Voice room has ended');

    // Check if user is host or on one of the seats
    const isHost =
      (room.host as any)?._id?.toString() === user.userId ||
      room.host?.toString() === user.userId;

    const isOnSeat = room.seats.some(
      (s) => s.userId && s.userId.toString() === user.userId,
    );

    const initialRole: 'publisher' | 'subscriber' =
      isHost || (isOnSeat && !room.seats.find(seat => seat.userId?.toString() === user.userId)?.moderatorMuted) ? 'publisher' : 'subscriber';

    const uid = this.voiceRoomsService.getAgoraUid(user.userId);

    // Refresh this token after a seat change to grant publishing privileges.
    const pk = await this.voiceRoomsService.getVoiceRoomPk(id, true);
    const channelName = pk?.status === 'active' ? `voice_pk_${pk._id.toString()}` : room.channelName;
    const token = this.voiceRoomsService.generateAgoraToken(
      channelName,
      uid,
      initialRole,
    );
    const appId = this.voiceRoomsService.getAgoraAppId();

    return {
      token,
      uid,
      channelName,
      role: initialRole,
      appId,
      isHost,
      isOnSeat,
    };
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/requests')
  async getPendingRequests(
    @CurrentUser() user: any,
    @Param('id') id: string,
  ) {
    await this.voiceRoomsService.assertRoomManager(id, user.userId);
    return this.voiceRoomsService.getPendingRequests(id);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/heartbeat')
  async heartbeat(@CurrentUser() user: any, @Param('id') id: string) {
    await this.voiceRoomsService.heartbeat(id, user.userId);
    return { success: true };
  }

  @UseGuards(JwtAuthGuard)
  @Delete(':id')
  async endRoom(@CurrentUser() user: any, @Param('id') id: string) {
    return this.voiceRoomsService.endRoom(id, user.userId, 'host_ended');
  }
}
