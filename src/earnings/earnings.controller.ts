import { BadRequestException, Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { EarningsService } from './earnings.service';

@Controller('earnings')
@UseGuards(JwtAuthGuard)
export class EarningsController {
  constructor(private readonly earnings: EarningsService) {}

  @Get('summary')
  @Header('Cache-Control', 'private, no-store')
  summary(@CurrentUser() user: any) {
    return this.earnings.summary(user.userId);
  }

  @Get('history')
  @Header('Cache-Control', 'private, no-store')
  history(@CurrentUser() user: any, @Query('page') page = '1', @Query('limit') limit = '20',
    @Query('source') source?: string, @Query('status') status?: string,
    @Query('from') from?: string, @Query('to') to?: string) {
    return this.earnings.history(user.userId, this.number(page, 1, 100000), this.limit(limit),
      source, status, from, to);
  }

  @Get('statistics')
  @Header('Cache-Control', 'private, no-store')
  statistics(@CurrentUser() user: any) {
    return this.earnings.statistics(user.userId);
  }

  private number(value: string, min: number, max: number) {
    if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new BadRequestException('Invalid pagination');
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < min || number > max) throw new BadRequestException('Invalid pagination');
    return number;
  }

  private limit(value: string) {
    const limit = this.number(value, 10, 50);
    if (![10, 20, 50].includes(limit)) throw new BadRequestException('Invalid pagination');
    return limit;
  }
}
