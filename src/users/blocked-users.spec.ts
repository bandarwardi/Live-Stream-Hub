import { UsersService } from './users.service';

jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

describe('Blocked users list', () => {
  const viewerId = '507f1f77bcf86cd799439011';
  const older = '507f1f77bcf86cd799439012';
  const removed = '507f1f77bcf86cd799439013';
  const newer = '507f1f77bcf86cd799439014';

  function setup(viewer: any, found: any[] = []) {
    const query = (value: any) => ({ select: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue(value) });
    const users = query(found);
    const model = { findById: jest.fn(() => query(viewer)), find: jest.fn(() => users) };
    return { service: new UsersService(model as any, {} as any, {} as any), model, users };
  }

  it('returns public fields only, newest block first, without unavailable accounts', async () => {
    const { service, model, users } = setup({ blockedUserIds: [older, removed, newer] }, [
      { _id: older, username: 'omar', displayName: 'Omar', avatarUrl: null, email: 'private@example.test' },
      { _id: newer, username: 'sara', displayName: 'Sara', avatarUrl: 'https://example.test/s.png' },
    ]);
    await expect(service.getBlockedUsers(viewerId)).resolves.toEqual([
      { _id: newer, username: 'sara', displayName: 'Sara', avatarUrl: 'https://example.test/s.png' },
      { _id: older, username: 'omar', displayName: 'Omar', avatarUrl: null },
    ]);
    expect(model.find).toHaveBeenCalledWith({ _id: { $in: [newer, removed, older] }, isDeleted: { $ne: true }, isBanned: { $ne: true } });
    expect(users.select).toHaveBeenCalledWith('username displayName avatarUrl');
  });

  it('does not query when nobody is blocked', async () => {
    const { service, model } = setup({});
    await expect(service.getBlockedUsers(viewerId)).resolves.toEqual([]);
    expect(model.find).not.toHaveBeenCalled();
  });
});
