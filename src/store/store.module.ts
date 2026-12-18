import { StoreDisplay, StoreDisplaySchema, StoreDisplayController, StoreDisplayService } from './store-display';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { StoreService } from './store.service';
import { StoreController } from './store.controller';
import { StoreItem, StoreItemSchema } from './schemas/store-item.schema';
import { InventoryItem, InventoryItemSchema } from './schemas/inventory-item.schema';
import { Transaction, TransactionSchema } from '../transactions/schemas/transaction.schema';
import { StoreInventoryAdminAction, StoreInventoryAdminActionSchema } from './schemas/store-inventory-admin-action.schema';
import { StorageModule } from '../storage/storage.module';
import { UsersModule } from '../users/users.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { TransactionsModule } from '../transactions/transactions.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: StoreDisplay.name, schema: StoreDisplaySchema },
      { name: StoreItem.name, schema: StoreItemSchema },
      { name: InventoryItem.name, schema: InventoryItemSchema },
      { name: Transaction.name, schema: TransactionSchema },
      { name: StoreInventoryAdminAction.name, schema: StoreInventoryAdminActionSchema },
    ]),
    StorageModule,
    UsersModule,
    NotificationsModule,
    TransactionsModule,
  ],
  controllers: [StoreController, StoreDisplayController],
  providers: [StoreService, StoreDisplayService],
  exports: [StoreService],
})
export class StoreModule {}

