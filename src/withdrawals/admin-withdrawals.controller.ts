import { Body, Controller, Get, Header, Param, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { AdminAuthGuard } from '../auth/guards/admin-auth.guard';
import { SuperAdminGuard } from '../auth/guards/super-admin.guard';
import { AdminRole } from '../admins/schemas/admin.schema';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AdminWithdrawalsService } from './admin-withdrawals.service';
import { AdminWithdrawalActionDto, CompleteWithdrawalPaymentDto, SetFinancialVerificationDto,
  StartWithdrawalPaymentDto, UpdateWithdrawalPolicyDto } from './dto/admin-withdrawals.dto';

@Controller('admin/withdrawals')
@UseGuards(AdminAuthGuard)
export class AdminWithdrawalsController {
  constructor(private readonly withdrawals: AdminWithdrawalsService) {}

  @Get('summary')
  @Header('Cache-Control', 'private, no-store')
  summary() { return this.withdrawals.summary(); }

  @Get('policy')
  @Header('Cache-Control', 'private, no-store')
  policy(@CurrentUser() actor: any) {
    return this.withdrawals.getPolicy(actor?.role === AdminRole.SUPER_ADMIN);
  }

  @Put('policy')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  updatePolicy(@CurrentUser() actor: any, @Body() input: UpdateWithdrawalPolicyDto) {
    return this.withdrawals.updatePolicy(actor, input);
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Query('page') page?: string, @Query('limit') limit?: string, @Query('search') search?: string,
    @Query('status') status?: string, @Query('from') from?: string, @Query('to') to?: string) {
    return this.withdrawals.list({ page, limit, search, status, from, to });
  }

  @Get(':id/destination')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  sensitiveDestination(@Param('id') id: string) {
    return this.withdrawals.sensitiveDestination(id);
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  detail(@Param('id') id: string, @CurrentUser() actor: any) {
    return this.withdrawals.detail(id, actor?.role === AdminRole.SUPER_ADMIN);
  }

  @Post(':id/review')
  @Header('Cache-Control', 'private, no-store')
  review(@Param('id') id: string, @CurrentUser() actor: any, @Body() input: AdminWithdrawalActionDto) {
    return this.withdrawals.review(id, actor, input);
  }

  @Post(':id/approve')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  approve(@Param('id') id: string, @CurrentUser() actor: any, @Body() input: AdminWithdrawalActionDto) {
    return this.withdrawals.approve(id, actor, input);
  }

  @Post(':id/reject')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  reject(@Param('id') id: string, @CurrentUser() actor: any, @Body() input: AdminWithdrawalActionDto) {
    return this.withdrawals.reject(id, actor, input);
  }

  @Post(':id/processing')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  startPayment(@Param('id') id: string, @CurrentUser() actor: any, @Body() input: StartWithdrawalPaymentDto) {
    return this.withdrawals.startPayment(id, actor, input);
  }

  @Post(':id/paid')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  completePayment(@Param('id') id: string, @CurrentUser() actor: any, @Body() input: CompleteWithdrawalPaymentDto) {
    return this.withdrawals.completePayment(id, actor, input);
  }

  @Post(':id/failed')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  markFailed(@Param('id') id: string, @CurrentUser() actor: any, @Body() input: AdminWithdrawalActionDto) {
    return this.withdrawals.markFailed(id, actor, input);
  }

  @Post(':id/uncertain')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  markUncertain(@Param('id') id: string, @CurrentUser() actor: any, @Body() input: AdminWithdrawalActionDto) {
    return this.withdrawals.markUncertain(id, actor, input);
  }

  @Patch('users/:userId/financial-verification')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  setFinancialVerification(@Param('userId') userId: string, @CurrentUser() actor: any,
    @Body() input: SetFinancialVerificationDto) {
    return this.withdrawals.setFinancialVerification(userId, actor, input);
  }
}
