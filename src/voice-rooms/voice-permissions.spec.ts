import type { StorageService } from '../storage/storage.service';
import { VoiceRoomsController } from './voice-rooms.controller';

describe('Voice room publishing permissions', () => {
  const hostId = '507f1f77bcf86cd799439011';
  const listenerId = '507f1f77bcf86cd799439012';
  const roomId = '507f1f77bcf86cd799439013';
  function setup(seated: boolean) {
    const rooms = {
      assertCanEnter: jest.fn().mockResolvedValue({ host: hostId, channelName: 'channel', isLive: true, seats: seated ? [{ userId: listenerId }] : [] }),
      generateAgoraToken: jest.fn().mockReturnValue('token'),
      getAgoraUid: jest.fn().mockReturnValue(1),
      getVoiceRoomPk: jest.fn().mockResolvedValue(null),
      getAgoraAppId: jest.fn().mockReturnValue('app'),
    };
    return { rooms, controller: new VoiceRoomsController(rooms as any, {} as StorageService) };
  }
  it('issues a subscriber token to a listener', async () => {
    const { rooms, controller } = setup(false);
    const response = await controller.getAgoraToken({ userId: listenerId }, roomId);
    expect(rooms.assertCanEnter).toHaveBeenCalledWith(roomId, listenerId);
    expect(response.role).toBe('subscriber');
    expect(rooms.generateAgoraToken).toHaveBeenCalledWith('channel', expect.any(Number), 'subscriber');
  });
  it('issues a publisher token after the user occupies a seat', async () => {
    const { controller } = setup(true);
    expect((await controller.getAgoraToken({ userId: listenerId }, roomId)).role).toBe('publisher');
  });
});
