import { Test, TestingModule } from '@nestjs/testing';
import { StoreService } from './store.service';
import { getModelToken } from '@nestjs/mongoose';
import { StoreItem } from './schemas/store-item.schema';
import { InventoryItem } from './schemas/inventory-item.schema';
import { Transaction } from '../transactions/schemas/transaction.schema';
import { StoreInventoryAdminAction } from './schemas/store-inventory-admin-action.schema';
import { UsersService } from '../users/users.service';
import { NotificationsService } from '../notifications/notifications.service';
import { TransactionsService } from '../transactions/transactions.service';

describe('StoreService', () => {
  let service: StoreService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StoreService,
        { provide: getModelToken(StoreItem.name), useValue: {} },
        { provide: getModelToken(InventoryItem.name), useValue: {} },
        { provide: getModelToken(Transaction.name), useValue: {} },
        { provide: getModelToken(StoreInventoryAdminAction.name), useValue: {} },
        { provide: UsersService, useValue: {} },
        { provide: NotificationsService, useValue: {} },
        { provide: TransactionsService, useValue: {} },
      ],
    }).compile();

    service = module.get<StoreService>(StoreService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
