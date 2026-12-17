import { TransactionsService } from './transactions.service';
import { TransactionsController } from './transactions.controller';
import { ConversionService } from './conversion.service';
import { EarningsService } from '../earnings/earnings.service';

describe('Wallet protection', () => {
  it('rejects unverified recharge and conversion without touching balances', async () => {
    const users = { addCoins: jest.fn(), deductDiamonds: jest.fn() };
    const transactions = { create: jest.fn() };
    const conversions = new ConversionService(transactions as any, {} as any, users as any, transactions as any, {} as any);
    const controller = new TransactionsController(transactions as any, {} as any, {} as EarningsService, conversions);
    await expect(controller.recharge({ userId: 'user' }, { coins: 100 })).rejects.toThrow();
    await expect(controller.convertDiamonds({ userId: 'user' }, 10 as any)).rejects.toThrow();
    expect(users.addCoins).not.toHaveBeenCalled();
    expect(users.deductDiamonds).not.toHaveBeenCalled();
    expect(transactions.create).not.toHaveBeenCalled();
  });

  const gift = {
    senderId: '507f1f77bcf86cd799439011', recipientId: '507f1f77bcf86cd799439012',
    source: 'voice' as const, sourceId: '507f1f77bcf86cd799439013', giftId: '507f1f77bcf86cd799439014',
    expectedPrice: 10, seatIndex: 1, requestId: 'request-one',
  };

  it('rejects negative gift prices before starting a database transaction', async () => {
    const transaction = jest.fn();
    const service = new TransactionsService({} as EarningsService, { db: { transaction } } as any);
    await expect(service.transferGift({ ...gift, expectedPrice: -10 })).rejects.toThrow();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('acknowledges an existing gift receipt without transferring again', async () => {
    const model = jest.fn();
    const service = new TransactionsService({} as EarningsService, {
      findById: () => ({ session: async () => ({
        type: 'gift_sent', user: gift.senderId, amount: -gift.expectedPrice,
        operationFingerprint: `${gift.sourceId}:${gift.giftId}:${gift.recipientId}:${gift.expectedPrice}`,
      }) }),
      db: { transaction: (callback: Function) => callback({}), model },
    } as any);
    await expect(service.transferGift(gift)).resolves.toMatchObject({ replayed: true });
    expect(model).not.toHaveBeenCalled();
  });

  it('rejects a receipt reused for another transfer', async () => {
    const service = new TransactionsService({} as EarningsService, {
      findById: () => ({ session: async () => ({ operationFingerprint: 'another-gift' }) }),
      db: { transaction: (callback: Function) => callback({}) },
    } as any);
    await expect(service.transferGift(gift)).rejects.toThrow('already in use');
  });
});
