import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { FirebaseModule } from '../firebase/firebase.module';
import { User, UserSchema } from '../users/schemas/user.schema';
import { PayoutMethod, PayoutMethodSchema } from './schemas/payout-method.schema';
import { PayoutMethodsController } from './payout-methods.controller';
import { PayoutMethodsService } from './payout-methods.service';

@Module({
  imports: [
    FirebaseModule,
    MongooseModule.forFeature([
      { name: PayoutMethod.name, schema: PayoutMethodSchema },
      { name: User.name, schema: UserSchema },
    ]),
  ],
  controllers: [PayoutMethodsController],
  providers: [PayoutMethodsService],
  exports: [PayoutMethodsService],
})
export class PayoutMethodsModule {}
