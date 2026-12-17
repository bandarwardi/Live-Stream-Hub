import { EarningsService } from '../earnings/earnings.service';
import {
  Controller,
  Header,
  Get,
  Post,
  Body,
  Param,
  Query,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { ReconciliationService } from './reconciliation.service';
import { TransactionsService } from './transactions.service';
import { ConversionService } from './conversion.service';
import { ConversionPolicyDto, ConvertDiamondsDto, QuoteDto } from './dto/convert-diamonds.dto';
import { AdminAdjustmentDto, RefundDto } from './dto/admin-wallet.dto';
import { SuperAdminGuard } from '../auth/guards/super-admin.guard';
import { AdminAuthGuard } from '../auth/guards/admin-auth.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';

@Controller('transactions')
export class TransactionsController {
  constructor(
    private readonly transactionsService: TransactionsService,
    private readonly reconciliation: ReconciliationService,
    private readonly earnings: EarningsService,
    private readonly conversions: ConversionService,
  ) {}

  @UseGuards(JwtAuthGuard)
  @Get('my/earnings')
  @Header('Cache-Control', 'private, no-store')
  earningsSummary(@CurrentUser() user: any) {
    return this.earnings.summary(user.userId);
  }

  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  @Get('admin/earnings/reviews')
  @Header('Cache-Control', 'private, no-store')
  earningsReviews(@Query('page') page = '1') {
    return this.earnings.list(Number(page));
  }

  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  @Post('admin/earnings/migrate')
  migrateEarnings() {
    return this.earnings.migrate();
  }

  @UseGuards(JwtAuthGuard)
  @Get('my')
  findMyTransactions(@CurrentUser() user: any) {
    return this.transactionsService.findByUserId(user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get('my/gifts/:requestId')
  async giftReceipt(@CurrentUser() user: any, @Param('requestId') requestId: string) {
    const receipt = await this.transactionsService.giftReceipt(user.userId, requestId);
    const message = receipt?.messageId
      ? await this.transactionsService.giftMessage(user.userId, receipt.messageId) : undefined;
    return { receipt, message };
  }

  @UseGuards(JwtAuthGuard)
  @Post('recharge')
  async recharge(
    @CurrentUser() user: any,
    @Body() body: { coins: number; price?: string; paymentMethod?: string },
  ) {
    throw new BadRequestException('Recharge requires a verified payment provider and is currently unavailable.');
  }

  @UseGuards(JwtAuthGuard)
  @Post('convert-diamonds')
  @Header('Cache-Control', 'private, no-store')
  async convertDiamonds(@CurrentUser() user: any, @Body() input: ConvertDiamondsDto) {
    return this.conversions.convert(user.userId, input);
  }

  @UseGuards(JwtAuthGuard)
  @Get('conversion-settings')
  @Header('Cache-Control', 'private, no-store')
  conversionSettings(@CurrentUser() user: any) {
    return this.conversions.settings(user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('conversion-quote')
  @Header('Cache-Control', 'private, no-store')
  conversionQuote(@CurrentUser() user: any, @Body() input: QuoteDto) {
    return this.conversions.quote(user.userId, input);
  }

  @UseGuards(JwtAuthGuard)
  @Get('conversion-receipts/:requestId')
  @Header('Cache-Control', 'private, no-store')
  async conversionReceipt(@CurrentUser() user: any, @Param('requestId') requestId: string) {
    return { receipt: await this.conversions.receipt(user.userId, requestId) };
  }

  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  @Get('admin/conversion-policy')
  @Header('Cache-Control', 'private, no-store')
  conversionHistory() {
    return this.conversions.history();
  }

  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  @Post('admin/conversion-policy')
  configureConversion(@CurrentUser() actor: any, @Body() input: ConversionPolicyDto) {
    return this.conversions.configure(actor.userId, input);
  }

  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  @Get('admin/conversions')
  @Header('Cache-Control', 'private, no-store')
  conversionReport(@Query() filters: Parameters<ConversionService['report']>[0]) {
    return this.conversions.report(filters);
  }

  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  @Get('admin/reconciliation')
  @Header('Cache-Control', 'private, no-store')
  reconcile(
    @Query('userId') userId?: string,
    @Query('scope') scope?: string,
    @Query('page') page?: string,
  ) {
    return this.reconciliation.report(userId, scope, page);
  }

  @UseGuards(AdminAuthGuard)
  @Get('admin/all')
  findAllForAdmin(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('type') type?: string,
    @Query('status') status?: string,
    @Query('operation') operation?: string,
  ) {
    const pageNum = parseInt(page || '1', 10);
    const limitNum = parseInt(limit || '20', 10);
    if (!Number.isSafeInteger(pageNum) || pageNum < 1 || !Number.isInteger(limitNum) || limitNum < 1 || limitNum > 100) {
      throw new BadRequestException('Invalid pagination');
    }
    return this.transactionsService.findAllForAdmin(pageNum, limitNum, type, status, operation);
  }

  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  @Post('admin/adjust')
  adminAdjustment(@CurrentUser() actor: any, @Body() dto: AdminAdjustmentDto) {
    return this.transactionsService.adminOperation(actor.userId, dto);
  }

  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  @Post('admin/:id/refund')
  refund(@CurrentUser() actor: any, @Param('id') id: string, @Body() dto: RefundDto) {
    return this.transactionsService.adminOperation(actor.userId, dto, id);
  }
}
