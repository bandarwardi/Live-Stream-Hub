import { UsersService } from './users.service';

jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

describe('Final account deletion', () => {
  it('erases saved payout methods and keeps withdrawal records', async () => {
    const id = '507f1f77bcf86cd799439011';
    const query = { select: () => query, sort: () => query, limit: () => query, lean: async () => [{ _id: id }] } as any;
    const PayoutMethod = { deleteMany: jest.fn().mockResolvedValue({}) };
    const Withdrawal = { deleteMany: jest.fn(), updateMany: jest.fn() };
    const users = {
      db: { models: { PayoutMethod, Withdrawal } },
      find: () => query,
      updateMany: jest.fn().mockResolvedValue({}),
      updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    };
    await new UsersService(users as any, {} as any).finalizeExpiredAccountDeletions();
    expect(PayoutMethod.deleteMany).toHaveBeenCalledWith({ owner: id });
    expect(users.updateOne).toHaveBeenCalled();
    expect(Withdrawal.deleteMany).not.toHaveBeenCalled();
    expect(Withdrawal.updateMany).not.toHaveBeenCalled();
  });
});
