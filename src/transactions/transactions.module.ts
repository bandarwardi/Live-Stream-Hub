import { EarningsModule } from '../earnings/earnings.module';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ReconciliationService } from './reconciliation.service';
import { TransactionsService } from './transactions.service';
import { TransactionsController } from './transactions.controller';
import { NotificationsModule } from '../notifications/notifications.module';
import { User, UserSchema } from '../users/schemas/user.schema';
import { ConversionService } from './conversion.service';
import { ConversionPolicy, ConversionPolicySchema } from './schemas/conversion-policy.schema';
import { Transaction, TransactionSchema } from './schemas/transaction.schema';
import { InventoryItem, InventoryItemSchema } from '../store/schemas/inventory-item.schema';
import { UsersModule } from '../users/users.module';
import { Earning, EarningSchema } from '../earnings/earnings.schema';
import { Withdrawal, WithdrawalSchema } from '../withdrawals/schemas/withdrawal.schema';
import { WithdrawalAudit, WithdrawalAuditSchema } from '../withdrawals/schemas/withdrawal-audit.schema';
import { Setting, SettingSchema } from '../settings/schemas/setting.schema';
import { BroadcastPkBattle, BroadcastPkBattleSchema } from '../broadcasts/schemas/pk-battle.schema';

@Module({
  imports: [
    EarningsModule,
    MongooseModule.forFeature([
      { name: Transaction.name, schema: TransactionSchema },
      { name: User.name, schema: UserSchema },
      { name: ConversionPolicy.name, schema: ConversionPolicySchema },
      { name: InventoryItem.name, schema: InventoryItemSchema },
      { name: Earning.name, schema: EarningSchema },
      { name: Withdrawal.name, schema: WithdrawalSchema },
      { name: WithdrawalAudit.name, schema: WithdrawalAuditSchema },
      { name: Setting.name, schema: SettingSchema },
      { name: BroadcastPkBattle.name, schema: BroadcastPkBattleSchema },
    ]),
    UsersModule,
    NotificationsModule,
  ],
  controllers: [TransactionsController],
  providers: [TransactionsService, ReconciliationService, ConversionService],
  exports: [TransactionsService],
})
export class TransactionsModule {}
