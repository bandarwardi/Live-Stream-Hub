import { NotFoundException } from '@nestjs/common';
import { WithdrawalsService } from './withdrawals.service';

const userId = '507f1f77bcf86cd799439011';
const account: Record<string, unknown> = {
  _id: userId, coins: 2290, diamonds: 645, payoutIdentityVerified: false,
  funding: { coins: { legacy: 2290 }, diamonds: { legacy: 45, earned: 600 }, totalWithdrawn: 0 },
};

// Like MongoDB, return only the fields the query selected.
function users() {
  return {
    findOne: () => ({
      select(fields: string) {
        const names = ['_id', ...fields.split(' ').map(name => name.replace('+', ''))];
        const query = { session: () => query, lean: async () => Object.fromEntries(names.map(name => [name, account[name]])) };
        return query;
      },
    }),
  };
}

function service() {
  const settings = { findByKey: jest.fn().mockRejectedValue(new NotFoundException()) };
  const result = new WithdrawalsService({} as any, users() as any, {} as any, settings as any, {} as any, {} as any);
  jest.spyOn(result as any, 'usage').mockResolvedValue({ openRequests: 0, dailyUsdCents: 0, monthlyUsdCents: 0 });
  return result;
}

describe('Withdrawals for an account that also holds coins', () => {
  it('loads the withdrawal settings', async () => {
    await expect(service().settings(userId)).resolves.toMatchObject({ enabled: false, availableDiamonds: 600 });
  });

  it('prices a withdrawal quote', async () => {
    await expect(service().quote(userId, { diamonds: 500 })).resolves.toMatchObject({ availableDiamonds: 600, grossAmountMinor: 50 });
  });
});
