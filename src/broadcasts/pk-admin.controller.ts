import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { AdminAuthGuard } from '../auth/guards/admin-auth.guard';
import { SuperAdminGuard } from '../auth/guards/super-admin.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { PkAdminService } from './pk-admin.service';
import { PkClientEvent } from './schemas/pk-admin-audit.schema';

@Controller('admin/video-pk')
@UseGuards(AdminAuthGuard)
export class PkAdminController {
  constructor(private readonly pk: PkAdminService) {}

  @Get('overview')
  overview() { return this.pk.overview(); }

  @Get('actions/:actionId')
  actionStatus(@Param('actionId') actionId: string, @CurrentUser() user: any) {
    return this.pk.actionStatus(user, actionId);
  }

  @Get('rules')
  rules() { return this.pk.getRules(); }

  @Patch('rules')
  @UseGuards(SuperAdminGuard)
  updateRules(@CurrentUser() user: any, @Body() input: any) { return this.pk.updateRules(user, input); }

  @Get('rollout')
  rollout() { return this.pk.getRollout(); }

  @Get('rollout/audit')
  rolloutAudit() { return this.pk.rolloutAudit(); }

  @Patch('rollout')
  @UseGuards(SuperAdminGuard)
  updateRollout(@CurrentUser() user: any, @Body() input: any) { return this.pk.updateRollout(user, input); }

  @Get('battles')
  list(@Query('status') status?: string, @Query('q') q?: string, @Query('page') page?: string, @Query('rewardStatus') rewardStatus?: string) {
    return this.pk.list(status, q, Number(page || 1), rewardStatus);
  }

  @Get('battles/:id')
  detail(@Param('id') id: string) { return this.pk.detail(id); }

  @Post('battles/:id/end')
  end(@Param('id') id: string, @CurrentUser() user: any, @Body() input: any) {
    return this.pk.endBattle(id, user, input);
  }

  @Post('battles/:id/retry')
  retry(@Param('id') id: string, @CurrentUser() user: any, @Body() input: any) {
    return this.pk.retryBattle(id, user, input);
  }
}

@Controller('broadcasts/pk')
export class PkClientMetricsController {
  constructor(private readonly pk: PkAdminService) {}

  @Post('client-event')
  @UseGuards(JwtAuthGuard)
  report(@CurrentUser() user: any, @Body() input: { battleId: string; event: PkClientEvent }) {
    return this.pk.recordMetric(user.userId, input?.battleId, input?.event);
  }
}
