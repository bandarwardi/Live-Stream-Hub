import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { User, UserSchema } from '../users/schemas/user.schema';
import { SettingsModule } from '../settings/settings.module';
import { Earning, EarningSchema, EarningsReview, EarningsReviewSchema } from './earnings.schema';
import { EarningsService } from './earnings.service';
import { EarningsController } from './earnings.controller';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [SettingsModule, NotificationsModule, MongooseModule.forFeature([
    { name: User.name, schema: UserSchema },
    { name: Earning.name, schema: EarningSchema },
    { name: EarningsReview.name, schema: EarningsReviewSchema },
  ])],
  controllers: [EarningsController],
  providers: [EarningsService],
  exports: [EarningsService],
})
export class EarningsModule {}
