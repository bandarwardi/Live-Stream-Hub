import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { VoiceRoom, VoiceRoomSchema } from './schemas/voice-room.schema';
import {
  SeatRequest,
  SeatRequestSchema,
} from './schemas/seat-request.schema';
import { RoomInvitation, RoomInvitationSchema } from './schemas/room-invitation.schema';
import { VoiceRoomPk, VoiceRoomPkSchema } from './schemas/voice-room-pk.schema';
import { VoiceRoomPkContribution, VoiceRoomPkContributionSchema } from './schemas/voice-room-pk-contribution.schema';
import { VoiceRoomsService } from './voice-rooms.service';
import { VoiceRoomsController } from './voice-rooms.controller';
import { UsersModule } from '../users/users.module';
import { StorageModule } from '../storage/storage.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: VoiceRoom.name, schema: VoiceRoomSchema },
      { name: SeatRequest.name, schema: SeatRequestSchema },
      { name: RoomInvitation.name, schema: RoomInvitationSchema },
      { name: VoiceRoomPk.name, schema: VoiceRoomPkSchema },
      { name: VoiceRoomPkContribution.name, schema: VoiceRoomPkContributionSchema },
    ]),
    UsersModule,
    StorageModule,
  ],
  controllers: [VoiceRoomsController],
  providers: [VoiceRoomsService],
  exports: [VoiceRoomsService],
})
export class VoiceRoomsModule {}
