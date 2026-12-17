import { Body, Controller, Delete, Get, Header, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CreatePayoutMethodDto } from './dto/create-payout-method.dto';
import { UpdatePayoutMethodDto } from './dto/update-payout-method.dto';
import { PayoutMethodReauthDto } from './dto/payout-method-reauth.dto';
import { PayoutMethodsService } from './payout-methods.service';

@Controller('withdrawals/methods')
@UseGuards(JwtAuthGuard)
export class PayoutMethodsController {
  constructor(private readonly payoutMethods: PayoutMethodsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@CurrentUser() user: any) {
    return this.payoutMethods.list(user.userId);
  }

  @Post()
  @Header('Cache-Control', 'private, no-store')
  create(@CurrentUser() user: any, @Body() input: CreatePayoutMethodDto) {
    return this.payoutMethods.create(user.userId, input);
  }

  @Patch(':id')
  @Header('Cache-Control', 'private, no-store')
  update(@CurrentUser() user: any, @Param('id') id: string, @Body() input: UpdatePayoutMethodDto) {
    return this.payoutMethods.update(user.userId, id, input);
  }

  @Delete(':id')
  @Header('Cache-Control', 'private, no-store')
  remove(@CurrentUser() user: any, @Param('id') id: string,
    @Body() input: PayoutMethodReauthDto) {
    return this.payoutMethods.remove(user.userId, id, input?.reauthToken, input?.password);
  }
}
