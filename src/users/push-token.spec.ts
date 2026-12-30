import { AuthService } from '../auth/auth.service';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

describe('Push token ownership', () => {
  const userId = '507f1f77bcf86cd799439011';

  it('takes the device away from any other account before assigning it', async () => {
    const calls: string[] = [];
    const model = {
      updateMany: jest.fn(async () => { calls.push('release'); }),
      updateOne: jest.fn(async () => { calls.push('assign'); }),
    };
    await new UsersService(model as any, {} as any, {} as any).setPushToken(userId, 'device');
    expect(model.updateMany).toHaveBeenCalledWith({ pushToken: 'device', _id: { $ne: userId } }, { $set: { pushToken: null } });
    expect(model.updateOne).toHaveBeenCalledWith({ _id: userId }, { $set: { pushToken: 'device' } });
    expect(calls).toEqual(['release', 'assign']);
  });

  it('forgets the device on sign-out', async () => {
    const users = { updateRefreshTokenFamily: jest.fn(), clearPushToken: jest.fn() };
    const auth = Object.assign(Object.create(AuthService.prototype), { usersService: users }) as AuthService;
    await auth.logout(userId);
    expect(users.clearPushToken).toHaveBeenCalledWith(userId);
  });

  it('rejects a token that is not a string', async () => {
    const users = { setPushToken: jest.fn() };
    const controller = Object.assign(Object.create(UsersController.prototype), { usersService: users }) as UsersController;
    await expect(controller.updatePushToken({ userId }, { $ne: null } as any)).rejects.toThrow('Push token is required');
    expect(users.setPushToken).not.toHaveBeenCalled();
  });
});
