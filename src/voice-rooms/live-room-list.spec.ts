import { VoiceRoomsService } from './voice-rooms.service';

function query(result: unknown) {
  const chain: any = {};
  for (const step of ['sort', 'skip', 'limit', 'populate', 'select']) chain[step] = () => chain;
  chain.exec = chain.lean = () => Promise.resolve(result);
  return chain;
}

describe('Live voice room list', () => {
  const ids = ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012', '507f1f77bcf86cd799439013'];

  function setup(roomIds: string[], battles: unknown[]) {
    const rooms = roomIds.map((_id) => ({ _id, toJSON: () => ({ _id, title: _id }) }));
    const roomModel = { find: () => query(rooms), countDocuments: () => query(rooms.length) };
    const pkModel = { find: jest.fn(() => query(battles)) };
    const service = new VoiceRoomsService(roomModel as any, {} as any, {} as any, pkModel as any, {} as any, {} as any, {} as any);
    return { service, pkModel };
  }

  it('marks both rooms of an active battle and no other room', async () => {
    const { service, pkModel } = setup(ids, [{ roomA: ids[0], roomB: ids[2] }]);
    const page = await service.findAllLive();
    expect(page.data.map((room) => room.pkActive)).toEqual([true, false, true]);
    expect(page.data[0]).toMatchObject({ _id: ids[0], title: ids[0] });
    expect(page.total).toBe(3);
    expect(pkModel.find).toHaveBeenCalledWith({ roomLocks: { $in: ids }, status: 'active' });
  });

  it('skips the battle lookup when no room is live', async () => {
    const { service, pkModel } = setup([], []);
    expect(await service.findAllLive()).toEqual({ data: [], total: 0 });
    expect(pkModel.find).not.toHaveBeenCalled();
  });
});
