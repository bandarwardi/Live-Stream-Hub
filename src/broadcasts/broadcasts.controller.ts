import { countryFilter } from '../common/country-filter';
import {
  Controller,
  Get,
  Param,
  Query,
  NotFoundException,
  Post,
  Patch,
  Body,
  UseGuards,
  BadRequestException,
  UseInterceptors,
  UploadedFile,
  InternalServerErrorException,
} from '@nestjs/common';
import { BroadcastsService } from './broadcasts.service';
import { PkAdminService } from './pk-admin.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminAuthGuard } from '../auth/guards/admin-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CreateBroadcastDto } from './dto/create-broadcast.dto';
import { Types } from 'mongoose';
import { FileInterceptor } from '@nestjs/platform-express';
import { StorageService } from '../storage/storage.service';

@Controller('broadcasts')
export class BroadcastsController {
  constructor(
    private readonly broadcastsService: BroadcastsService,
    private readonly storageService: StorageService,
    private readonly pkAdmin: PkAdminService,
  ) {}

  @UseGuards(AdminAuthGuard)
  @Get('admin/all')
  async getAllForAdmin(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
  ) {
    const pageNum = parseInt(page || '1', 10);
    const limitNum = parseInt(limit || '20', 10);
    return this.broadcastsService.findAllForAdmin(pageNum, limitNum, search);
  }

  @UseGuards(AdminAuthGuard)
  @Patch('admin/:id/end')
  async forceEndBroadcast(@Param('id') id: string, @CurrentUser() user: any, @Body() input: any) {
    return this.pkAdmin.endBroadcast(id, user, input);
  }

  @UseGuards(AdminAuthGuard)
  @Patch('admin/:id/end-pk')
  async forceEndPk(@Param('id') id: string, @CurrentUser() user: any, @Body() input: any) {
    if (!input?.battleId || !Types.ObjectId.isValid(input.battleId)) {
      throw new BadRequestException('Expected PK battle ID is required');
    }
    return this.pkAdmin.endBattleForBroadcast(id, input.battleId, user, input);
  }

  @UseGuards(JwtAuthGuard)
  @Get('my-active')
  async getMyActiveBroadcast(@CurrentUser() user: any) {
    return this.broadcastsService.findActiveBroadcastForUser(user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post()
  @UseInterceptors(FileInterceptor('file', {
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (_request, file, callback) => {
      if (!['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'].includes(file.mimetype)) {
        callback(new BadRequestException('Broadcast cover must be an image'), false);
        return;
      }
      callback(null, true);
    },
  }))
  async createBroadcast(
    @CurrentUser() user: any,
    @Body() dto: CreateBroadcastDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    const thumbnailUrl = file ? await this.storageService.uploadFile(file, 'broadcast-covers') : undefined;
    try {
      return await this.broadcastsService.create(user.userId, dto, thumbnailUrl);
    } catch (error) {
      if (thumbnailUrl) await this.storageService.deleteBroadcastCover(thumbnailUrl);
      throw error;
    }
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/start')
  async startBroadcast(@CurrentUser() user: any, @Param('id') id: string) {
    return this.broadcastsService.startBroadcast(id, user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/token')
  async getAgoraToken(@CurrentUser() user: any, @Param('id') id: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid broadcast ID');
    const broadcast = await this.broadcastsService.findById(id);
    if (!broadcast) throw new NotFoundException('Broadcast not found');

    const broadcasterId = (broadcast.broadcaster as any)?._id?.toString()
      || broadcast.broadcaster?.toString();
    const isBroadcaster = broadcasterId === user.userId;
    if (isBroadcaster && !['preparing', 'live', 'disconnected'].includes(broadcast.status)) {
      throw new BadRequestException('This broadcast cannot issue a host token');
    }
    if (!isBroadcaster && (!broadcast.isLive || broadcast.status !== 'live')) {
      throw new BadRequestException('Broadcast is not available to viewers');
    }
    const role = isBroadcaster ? 'publisher' : 'subscriber';

    // Generate a deterministic integer uid from user string ID
    let uid = 0;
    for (let i = 0; i < user.userId.length; i++) {
      uid = (uid << 5) - uid + user.userId.charCodeAt(i);
      uid |= 0;
    }
    uid = Math.abs(uid) || 1;

    const token = this.broadcastsService.generateAgoraToken(
      broadcast.channelName,
      uid,
      role,
    );
    const appId = this.broadcastsService.getAgoraAppId();
    void this.pkAdmin.noteMetricAccess(user.userId, id).catch(() => {});
    return { token, uid, channelName: broadcast.channelName, role, appId };
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/heartbeat')
  async heartbeat(@CurrentUser() user: any, @Param('id') id: string) {
    await this.broadcastsService.heartbeat(id, user.userId);
    return { success: true };
  }

  @UseGuards(JwtAuthGuard)
  @Patch(':id/end')
  async endBroadcast(@CurrentUser() user: any, @Param('id') id: string) {
    return this.broadcastsService.endBroadcast(id, user.userId);
  }

  @Get()
  async getBroadcasts(
    @Query('status') status?: string,
    @Query('category') category?: string,
    @Query('broadcasterId') broadcasterId?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('country') country?: string,
  ) {
    const parsedLimit = limit ? parseInt(limit, 10) : 20;
    return this.broadcastsService.findAll(
      status,
      category,
      broadcasterId,
      cursor,
      parsedLimit,
      countryFilter(country),
    );
  }

  @Get('search')
  async searchBroadcasts(
    @Query('q') q: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    const parsedLimit = limit ? parseInt(limit, 10) : 20;
    return this.broadcastsService.search(q, cursor, parsedLimit);
  }

  @Get('pk-live')
  async getActivePkBroadcasts() {
    return this.broadcastsService.getActivePkBroadcasts();
  }

  @UseGuards(JwtAuthGuard)
  @Get('pk/candidates')
  async getPkCandidates(
    @CurrentUser() user: any,
    @Query('broadcastId') broadcastId: string,
    @Query('q') q?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.broadcastsService.getPkCandidates(
      broadcastId,
      user.userId,
      q,
      cursor,
      limit ? parseInt(limit, 10) : 20,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('pk/history')
  async getPkHistory(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.broadcastsService.getPkHistory(
      page ? parseInt(page, 10) : 1,
      limit ? parseInt(limit, 10) : 20,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('pk/history/:battleId')
  async getPkBattleHistory(@Param('battleId') battleId: string) {
    return this.broadcastsService.getPkBattleHistory(battleId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/pk-status')
  async getPkStatus(@Param('id') id: string) {
    return this.broadcastsService.getPkStatus(id);
  }

  @Get(':id')
  async getBroadcast(@Param('id') id: string) {
    const broadcast = await this.broadcastsService.findById(id);
    if (!broadcast) throw new NotFoundException('Broadcast not found');
    return broadcast;
  }
}
