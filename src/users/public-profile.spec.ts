import { UsersController } from './users.controller';

jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

describe('Public account data', () => {
  it('returns public fields without leaking private account data', async () => {
    const user = {
      _id: '507f1f77bcf86cd799439011', username: 'member', displayName: 'Member',
      email: 'private@example.com', phone: 'private', pushToken: 'private',
      coins: 123, diamonds: 456, birthdate: 'private', inventory: [],
    };
    const users = { findById: jest.fn().mockResolvedValue(user), getAppearance: jest.fn().mockResolvedValue({}) };
    const follows = {
      getFollowersCount: jest.fn().mockResolvedValue(2),
      getFollowingCount: jest.fn().mockResolvedValue(3),
    };
    const controller = new UsersController(users as any, {} as any, follows as any);
    const profile = await controller.getUserProfile(user._id);
    expect(profile).toMatchObject({ username: 'member', followerCount: 2, followingCount: 3 });
    for (const key of ['email', 'phone', 'pushToken', 'coins', 'diamonds', 'birthdate', 'inventory']) {
      expect(profile).not.toHaveProperty(key);
    }
  });
});
