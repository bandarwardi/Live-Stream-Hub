import { BadRequestException, Body, Controller, Get, Header, Param, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CreateWithdrawalDto, WithdrawalQuoteDto } from './dto/withdrawal.dto';
import { WithdrawalsService } from './withdrawals.service';

@Controller('withdrawals')
@UseGuards(JwtAuthGuard)
export class WithdrawalsController {
  constructor(private readonly withdrawals: WithdrawalsService) {}

  @Get('settings')
  @Header('Cache-Control', 'private, no-store')
  settings(@CurrentUser() user: any) {
    return this.withdrawals.settings(user.userId);
  }

  @Post('quote')
  @Header('Cache-Control', 'private, no-store')
  quote(@CurrentUser() user: any, @Body() input: WithdrawalQuoteDto) {
    return this.withdrawals.quote(user.userId, input);
  }

  @Post()
  @Header('Cache-Control', 'private, no-store')
  create(@CurrentUser() user: any, @Body() input: CreateWithdrawalDto) {
    return this.withdrawals.create(user.userId, input);
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@CurrentUser() user: any, @Query('page') page = '1', @Query('limit') limit = '20') {
    return this.withdrawals.list(user.userId, this.number(page), this.limit(limit));
  }

  @Get('requests/:requestId')
  @Header('Cache-Control', 'private, no-store')
  getByRequestId(@CurrentUser() user: any, @Param('requestId') requestId: string) {
    return this.withdrawals.getByRequestId(user.userId, requestId);
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  get(@CurrentUser() user: any, @Param('id') id: string) {
    return this.withdrawals.get(user.userId, id);
  }

  @Post(':id/cancel')
  @Header('Cache-Control', 'private, no-store')
  cancel(@CurrentUser() user: any, @Param('id') id: string) {
    return this.withdrawals.cancel(user.userId, id);
  }

  private number(value: string) {
    if (typeof value !== 'string' || !/^[1-9]\d{0,5}$/.test(value)) throw new BadRequestException('Invalid page');
    return Number(value);
  }

  private limit(value: string) {
    if (!['10', '20', '50'].includes(value)) throw new BadRequestException('Invalid page size');
    return Number(value);
  }
}
