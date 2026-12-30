import {
  Controller,
  Post,
  Put,
  Body,
  UseGuards,
  Get,
  Req,
  HttpCode,
  HttpStatus,
  Delete,
  BadRequestException,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AuthGuard } from '@nestjs/passport';
import { UsersService } from '../users/users.service';
import { Throttle } from '@nestjs/throttler';
import { LoginThrottlerGuard } from './guards/login-throttler.guard';
import { CompleteProfileDto } from './dto/complete-profile.dto';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly usersService: UsersService,
  ) {}

  @UseGuards(LoginThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @Post('admin/login')
  adminLogin(@Body() body: any) {
    return this.authService.adminLogin(body.username, body.password);
  }

  @UseGuards(LoginThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @Post('firebase')
  firebaseLogin(@Body('token') token: string) {
    return this.authService.firebaseLogin(token);
  }

  @UseGuards(JwtAuthGuard, LoginThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @Post('link-provider')
  linkFirebaseProvider(@CurrentUser() user: any, @Body('token') token: string) {
    if (!token) throw new BadRequestException('Firebase token is required');
    return this.authService.linkFirebaseProvider(user.userId, token);
  }

  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @Put('complete-profile')
  completeProfile(@CurrentUser() user: any, @Body() dto: CompleteProfileDto) {
    // Older apps may still send these. They change only through their own verified or upload endpoints.
    const { email, phone, avatarUrl, coverUrl, ...profile } = dto;
    return this.usersService.updateProfile(user.userId, profile);
  }

  @UseGuards(AuthGuard('jwt-refresh'))
  @HttpCode(HttpStatus.OK)
  @Post('refresh')
  refresh(@Req() req: any) {
    return this.authService.refresh(
      req.user.sub,
      req.user.refreshToken,
      req.user.family,
    );
  }

  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @Post('logout')
  logout(@CurrentUser() user: any) {
    return this.authService.logout(user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @Delete('account')
  async deleteAccount(@CurrentUser() user: any) {
    await this.usersService.softDeleteUser(user.userId);
    return { success: true, message: 'Your account is deactivated and its data will be permanently deleted after 7 days. Sign in before then to restore it.' };
  }
}
