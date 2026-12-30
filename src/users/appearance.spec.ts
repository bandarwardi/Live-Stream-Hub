import { Types } from 'mongoose';
import { UsersService } from './users.service';

describe('Equipped item appearance', () => {
  const itemId = new Types.ObjectId().toString();
  const holder = { _id: new Types.ObjectId(), activeFrame: itemId };
  const frame = { _id: itemId, type: 'frame', imageUrl: '/frame.png' };

  function setup() {
    const find = jest.fn(async (filter: { _id: { $in: string[] } }) =>
      filter._id.$in.includes(itemId) ? [frame] : [],
    );
    const service = new UsersService({ db: { model: () => ({ find }) } } as any, {} as any, {} as any);
    return { service, find };
  }

  it('does not render an expired equipped item', async () => {
    const { service, find } = setup();
    const appearance = await service.getAppearance(holder as any, [
      { itemId, type: 'frame', status: 'active', expiresAt: new Date(Date.now() - 86400000) },
    ]);
    expect(find).toHaveBeenCalledWith({ _id: { $in: [] } });
    expect(appearance.frameUrl).toBeNull();
  });

  it('uses a renewed inventory entry even when an older entry has expired', async () => {
    const { service, find } = setup();
    const appearance = await service.getAppearance(holder as any, [
      { itemId, type: 'frame', status: 'expired', expiresAt: new Date(Date.now() - 86400000) },
      { itemId, type: 'frame', status: 'active', expiresAt: new Date(Date.now() + 86400000) },
    ]);
    expect(find).toHaveBeenCalledWith({ _id: { $in: [itemId] } });
    expect(appearance.frameUrl).toBe('/frame.png');
  });
});
