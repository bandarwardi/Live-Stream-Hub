import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { User, UserSchema } from './schemas/user.schema';
import { InventoryItem, InventoryItemSchema } from '../store/schemas/inventory-item.schema';
import { StoreItem, StoreItemSchema } from '../store/schemas/store-item.schema';
import { StorageModule } from '../storage/storage.module';
import { FollowsModule } from '../follows/follows.module';
import { FirebaseModule } from '../firebase/firebase.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: InventoryItem.name, schema: InventoryItemSchema },
      { name: StoreItem.name, schema: StoreItemSchema },
    ]),
    StorageModule,
    forwardRef(() => FollowsModule),
    FirebaseModule,
  ],
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}
