import { isISO31661Alpha2 } from 'class-validator';
import {
  Controller,
  Get,
  Patch,
  Body,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  Post,
  BadRequestException,
  Query,
  Param,
  Delete,
  NotFoundException,
  Request,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { readLanguage } from '../i18n/language';
import { UsersService } from './users.service';
import { FollowsService } from '../follows/follows.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminAuthGuard } from '../auth/guards/admin-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { StorageService } from '../storage/storage.service';
import { FileInterceptor } from '@nestjs/platform-express';
import { Types } from 'mongoose';

@Controller('users')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly storageService: StorageService,
    @Inject(forwardRef(() => FollowsService))
    private readonly followsService: FollowsService,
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
    return this.usersService.findAllForAdmin(pageNum, limitNum, search);
  }

  @UseGuards(AdminAuthGuard)
  @Patch('admin/:id/status')
  async updateUserStatus(@Param('id') id: string, @Body('status') status: 'active' | 'banned') {
    if (!['active', 'banned'].includes(status)) {
      throw new BadRequestException('Invalid status');
    }
    return this.usersService.updateUserStatusByAdmin(id, status);
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  async getProfile(@CurrentUser() user: any) {
    const profile = await this.usersService.findById(user.userId);
    if (!profile) throw new NotFoundException('User not found');
    const inventory = await this.usersService.getInventorySnapshot(user.userId);
    const [followerCount, followingCount] = await Promise.all([
      this.followsService.getFollowersCount(user.userId),
      this.followsService.getFollowingCount(user.userId),
    ]);
    const appearance = await this.usersService.getAppearance(profile, inventory);
    return { ...profile.toJSON(), inventory, ...appearance, followerCount, followingCount };
  }

  @UseGuards(JwtAuthGuard)
  @Get('me/blocks')
  async getBlockedUsers(@CurrentUser() user: any) {
    return this.usersService.getBlockedUsers(user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get('me/blocks/:targetUserId')
  async getBlockStatus(@CurrentUser() user: any, @Param('targetUserId') targetUserId: string) {
    return this.usersService.getBlockStatus(user.userId, targetUserId);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('me/blocks/:targetUserId')
  async setBlockedUser(
    @CurrentUser() user: any,
    @Param('targetUserId') targetUserId: string,
    @Body('blocked') blocked: boolean,
  ) {
    if (typeof blocked !== 'boolean') throw new BadRequestException('blocked must be a boolean');
    return this.usersService.setBlockedUser(user.userId, targetUserId, blocked);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('me')
  async updateProfile(@CurrentUser() user: any, @Body() data: any) {
    // We allow updating displayName, bio, username, email
    // Phone and email can ONLY be updated via verification endpoints
    if (data.countryCode !== undefined && (typeof data.countryCode !== 'string' || !isISO31661Alpha2(data.countryCode))) {
      throw new BadRequestException('Invalid country code');
    }
    const allowedFields = ['displayName', 'bio', 'username', 'countryCode'];
    const updateData: any = {};
    for (const field of allowedFields) {
      if (data[field] !== undefined) {
        updateData[field] = data[field];
      }
    }

    return this.usersService.updateProfile(user.userId, updateData);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('push-token')
  async updatePushToken(
    @CurrentUser() user: any,
    @Body('token') pushToken: string,
  ) {
    if (typeof pushToken !== 'string' || !pushToken || pushToken.length > 4096) {
      throw new BadRequestException('Push token is required');
    }
    await this.usersService.setPushToken(user.userId, pushToken);
    return { success: true };
  }

  @UseGuards(JwtAuthGuard)
  @Patch('language')
  async updateLanguage(@CurrentUser() user: any, @Body('language') value: unknown) {
    const language = readLanguage(value);
    if (!language) throw new BadRequestException('Unsupported language');
    await this.usersService.setLanguage(user.userId, language);
    return { success: true };
  }

  @UseGuards(JwtAuthGuard)
  @Post('me/avatar')
  @UseInterceptors(FileInterceptor('file'))
  async uploadAvatar(
    @CurrentUser() user: any,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException('No file uploaded');
    }
    const avatarUrl = await this.storageService.uploadFile(file, 'avatars');
    return this.usersService.updateProfile(user.userId, { avatarUrl });
  }

  @UseGuards(JwtAuthGuard)
  @Post('me/cover')
  @UseInterceptors(FileInterceptor('file'))
  async uploadCover(
    @CurrentUser() user: any,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException('No file uploaded');
    }
    const coverUrl = await this.storageService.uploadFile(file, 'covers');
    return this.usersService.updateProfile(user.userId, { coverUrl });
  }

  @UseGuards(JwtAuthGuard)
  @Post('me/verify-phone')
  async verifyPhone(@CurrentUser() user: any, @Body('token') token: string) {
    if (!token) throw new BadRequestException('Token is required');
    return this.usersService.verifyPhoneFromFirebaseToken(user.userId, token);
  }

  @Get('search')
  async searchUsers(@Query('q') q: string) {
    return this.usersService.searchUsers(q);
  }

  @Get(':id')
  async getUserProfile(@Param('id') id: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid user ID');
    const user = await this.usersService.findById(id);
    if (!user || user.isDeleted || user.isBanned) throw new NotFoundException('User not found');

    const followerCount = await this.followsService.getFollowersCount(id);
    const followingCount = await this.followsService.getFollowingCount(id);

    return {
      _id: user._id, username: user.username, displayName: user.displayName,
      avatarUrl: user.avatarUrl, coverUrl: user.coverUrl, bio: user.bio,
      currentLevel: user.currentLevel, levelBadgeUrl: user.levelBadgeUrl,
      activeFrame: user.activeFrame, followerCount, followingCount,
      ...await this.usersService.getAppearance(user),
    };
  }

  @UseGuards(JwtAuthGuard)
  @Post('follow/:id')
  async followUser(@CurrentUser() user: any, @Param('id') id: string) {
    await this.followsService.follow(user.userId, id);
    return { success: true };
  }

  @UseGuards(JwtAuthGuard)
  @Get('follow/:id/status')
  async checkFollowStatus(@CurrentUser() user: any, @Param('id') id: string) {
    const isFollowing = await this.followsService.isFollowing(user.userId, id);
    return { isFollowing };
  }

  @UseGuards(JwtAuthGuard)
  @Delete('follow/:id')
  async unfollowUser(@CurrentUser() user: any, @Param('id') id: string) {
    await this.followsService.unfollow(user.userId, id);
    return { success: true };
  }

  @Get(':id/followers')
  async getFollowers(@Param('id') id: string) {
    return this.followsService.getFollowers(id);
  }

  @Get(':id/following')
  async getFollowing(@Param('id') id: string) {
    return this.followsService.getFollowing(id);
  }
}
