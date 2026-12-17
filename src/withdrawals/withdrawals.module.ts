import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { EarningsModule } from '../earnings/earnings.module';
import { Earning, EarningSchema } from '../earnings/earnings.schema';
import { NotificationsModule } from '../notifications/notifications.module';
import { PayoutMethodsModule } from '../payout-methods/payout-methods.module';
import { SettingsModule } from '../settings/settings.module';
import { Setting, SettingSchema } from '../settings/schemas/setting.schema';
import { Transaction, TransactionSchema } from '../transactions/schemas/transaction.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import { Withdrawal, WithdrawalSchema } from './schemas/withdrawal.schema';
import { WithdrawalAudit, WithdrawalAuditSchema } from './schemas/withdrawal-audit.schema';
import { WithdrawalsController } from './withdrawals.controller';
import { AdminWithdrawalsController } from './admin-withdrawals.controller';
import { AdminWithdrawalsService } from './admin-withdrawals.service';
import { WithdrawalsService } from './withdrawals.service';

@Module({
  imports: [
    EarningsModule,
    NotificationsModule,
    PayoutMethodsModule,
    SettingsModule,
    MongooseModule.forFeature([
      { name: Withdrawal.name, schema: WithdrawalSchema },
      { name: WithdrawalAudit.name, schema: WithdrawalAuditSchema },
      { name: User.name, schema: UserSchema },
      { name: Transaction.name, schema: TransactionSchema },
      { name: Earning.name, schema: EarningSchema },
      { name: Setting.name, schema: SettingSchema },
    ]),
  ],
  controllers: [WithdrawalsController, AdminWithdrawalsController],
  providers: [WithdrawalsService, AdminWithdrawalsService],
  exports: [WithdrawalsService],
})
export class WithdrawalsModule {}
