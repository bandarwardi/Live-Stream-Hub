import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Broadcast, BroadcastSchema } from './schemas/broadcast.schema';
import { BroadcastPkBattle, BroadcastPkBattleSchema } from './schemas/pk-battle.schema';
import { PkRewardEntitlement, PkRewardEntitlementSchema } from './schemas/pk-reward-entitlement.schema';
import { PkAdminAudit, PkAdminAuditSchema, PkClientMetric, PkClientMetricSchema, PkMetricAccess, PkMetricAccessSchema } from './schemas/pk-admin-audit.schema';
import { PkAdminService } from './pk-admin.service';
import { PkAdminController, PkClientMetricsController } from './pk-admin.controller';
import { BroadcastsService } from './broadcasts.service';
import { BroadcastsController } from './broadcasts.controller';
import { UsersModule } from '../users/users.module';
import { LevelsModule } from '../levels/levels.module';
import { SettingsModule } from '../settings/settings.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { StorageModule } from '../storage/storage.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Broadcast.name, schema: BroadcastSchema },
      { name: BroadcastPkBattle.name, schema: BroadcastPkBattleSchema },
      { name: PkRewardEntitlement.name, schema: PkRewardEntitlementSchema },
      { name: PkAdminAudit.name, schema: PkAdminAuditSchema },
      { name: PkClientMetric.name, schema: PkClientMetricSchema },
      { name: PkMetricAccess.name, schema: PkMetricAccessSchema },
    ]),
    UsersModule,
    LevelsModule,
    SettingsModule,
    TransactionsModule,
    StorageModule,
  ],
  controllers: [BroadcastsController, PkAdminController, PkClientMetricsController],
  providers: [BroadcastsService, PkAdminService],
  exports: [BroadcastsService],
})
export class BroadcastsModule {}
