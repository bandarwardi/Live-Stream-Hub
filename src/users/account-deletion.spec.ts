import { UsersService } from './users.service';
import { StorageService } from '../storage/storage.service';

jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

describe('Final account deletion', () => {
  const id = '507f1f77bcf86cd799439011';
  const name = (n: number) => `00000000-0000-4000-8000-00000000000${n}.jpg`;
  const at = (folder: string, n: number) => `https://api.example.com/storage/${folder}/${name(n)}`;

  /** `own` holds this account's addresses and `others` those of everyone else. */
  const source = (own: Record<string, string[]> = {}, others: Record<string, string[]> = {}) => ({
    distinct: jest.fn(async (field: string, filter: Record<string, any>) => {
      if (Object.values(filter)[0] === id) return own[field] ?? [];
      const wanted = new RegExp(filter[field].$regex);
      return (others[field] ?? []).filter(url => wanted.test(url));
    }),
    updateMany: jest.fn().mockResolvedValue({}),
    deleteMany: jest.fn().mockResolvedValue({}),
    find: () => ({ distinct: async () => [] }),
  });

  function setup(models: Record<string, any> = {}, account = source()) {
    const query = { select: () => query, sort: () => query, limit: () => query, lean: async () => [{ _id: id }] } as any;
    const users = { ...account, db: { models }, find: () => query, updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }) };
    const storage = new StorageService();
    const deleteFile = jest.spyOn(storage, 'deleteFile').mockResolvedValue();
    return { users, deleteFile, service: new UsersService(users as any, {} as any, storage) };
  }

  it('erases saved payout methods and keeps withdrawal records', async () => {
    const PayoutMethod = { deleteMany: jest.fn().mockResolvedValue({}) };
    const Withdrawal = { deleteMany: jest.fn(), updateMany: jest.fn() };
    const { service, users } = setup({ PayoutMethod, Withdrawal });
    await service.finalizeExpiredAccountDeletions();
    expect(PayoutMethod.deleteMany).toHaveBeenCalledWith({ owner: id });
    expect(users.updateOne).toHaveBeenCalled();
    expect(Withdrawal.deleteMany).not.toHaveBeenCalled();
    expect(Withdrawal.updateMany).not.toHaveBeenCalled();
  });

  it('deletes every file the account uploaded', async () => {
    const { service, deleteFile } = setup({
      Broadcast: source({ thumbnailUrl: [at('broadcast-covers', 3)] }),
      VoiceRoom: source({ coverUrl: [at('room-covers', 4)], 'musicTracks.url': [at('room-music', 5)] }),
      DirectMessage: source({ mediaUrl: [at('chat-media', 6), at('chat-media', 7)] }),
    }, source({ avatarUrl: [at('avatars', 1)], coverUrl: [at('covers', 2)] }));
    await service.finalizeExpiredAccountDeletions();
    expect(deleteFile.mock.calls).toEqual([
      ['avatars', name(1)], ['covers', name(2)], ['broadcast-covers', name(3)], ['room-covers', name(4)],
      ['room-music', name(5)], ['chat-media', name(6)], ['chat-media', name(7)],
    ]);
  });

  it('keeps a file another person still uses, even under a different address', async () => {
    const { service, deleteFile } = setup({
      DirectMessage: source({ mediaUrl: [`https://other.example/storage/chat-media/${name(6)}?x=1`, at('chat-media', 7)] },
        { mediaUrl: [at('chat-media', 6)] }),
    });
    await service.finalizeExpiredAccountDeletions();
    expect(deleteFile.mock.calls).toEqual([['chat-media', name(7)]]);
  });

  it('ignores addresses that are not an upload of that kind', async () => {
    const { service, deleteFile } = setup({
      DirectMessage: source({ mediaUrl: [at('gifts', 1), at('avatars', 2), 'https://api.example.com/storage/chat-media/../store/a.png', 'nonsense'] }),
    }, source({ avatarUrl: ['https://lh3.googleusercontent.com/a/photo'] }));
    await service.finalizeExpiredAccountDeletions();
    expect(deleteFile).not.toHaveBeenCalled();
  });

  it('leaves the account for the next run when a file cannot be deleted', async () => {
    const DirectMessage = source({ mediaUrl: [at('chat-media', 6)] });
    const { service, users, deleteFile } = setup({ DirectMessage });
    deleteFile.mockRejectedValue(new Error('storage is down'));
    await service.finalizeExpiredAccountDeletions();
    expect(DirectMessage.deleteMany).not.toHaveBeenCalled();
    expect(users.updateOne).not.toHaveBeenCalled();
  });

  it('removes the name and picture from old PK results', async () => {
    const BroadcastPkBattle = { updateMany: jest.fn().mockResolvedValue({}) };
    const { service } = setup({ BroadcastPkBattle });
    await service.finalizeExpiredAccountDeletions();
    expect(BroadcastPkBattle.updateMany).toHaveBeenCalledWith({ 'topGifters.userId': id }, { $set: {
      'topGifters.$[mine].username': `deleted_${id}`, 'topGifters.$[mine].displayName': 'Deleted account', 'topGifters.$[mine].avatarUrl': '',
    } }, { arrayFilters: [{ 'mine.userId': id }] });
  });
});
