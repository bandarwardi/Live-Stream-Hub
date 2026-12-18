import { BadRequestException, ConflictException } from '@nestjs/common';
import { Types } from 'mongoose';
import { StoreDisplayController, StoreDisplayService } from './store-display';

describe('Store display', () => {
  const base = {
    _id: new Types.ObjectId(),
    name: 'Frames',
    defaultType: 'frame',
    active: true,
    iconUrl: '',
  };
  const input = {
    key: 'store',
    revision: 0,
    allLabel: 'All',
    categories: [base],
    assets: {},
  };
  const write = jest.fn();
  const service = new StoreDisplayService({ findOneAndUpdate: write } as any);
  beforeEach(() => {
    jest.spyOn(service, 'get').mockResolvedValue(input as any);
    write.mockReset();
  });
  afterEach(() => jest.restoreAllMocks());
  it('keeps default types immutable and generates a database ID for a new category', async () => {
    write.mockReturnValue({ lean: () => ({ exec: () => true }) });
    await service.save({
      ...input,
      categories: [
        { name: 'Seasonal', active: true } as any,
        { ...base, defaultType: 'chat_bubble' },
      ],
    });
    const rows = write.mock.calls[0][1].$set.categories;
    expect(rows[0]._id).toBeInstanceOf(Types.ObjectId);
    expect(rows[1].defaultType).toBe('frame');
    expect(String(rows[1]._id)).toBe(String(base._id));
  });
  it('excludes hidden filters from public responses', async () => {
    jest
      .spyOn(service, 'get')
      .mockResolvedValue({
        ...input,
        categories: [{ ...base, active: false }],
      } as any);
    const controller = new StoreDisplayController(service, {} as any);
    expect((await controller.read()).categories).toEqual([]);
    expect((await controller.admin()).categories).toHaveLength(1);
  });
  it('rejects duplicate names, unknown category IDs and arbitrary media', async () => {
    for (const changes of [
      { categories: [base, { name: ' frames ', active: true }] },
      { categories: [{ ...base, _id: new Types.ObjectId() }] },
      { categories: [] },
      { assets: { gift: 'file:///invalid' } },
      { assets: { unknown: 'invalid' } },
    ]) {
      await expect(
        service.save({ ...input, ...changes } as any),
      ).rejects.toThrow(BadRequestException);
    }
    expect(write).not.toHaveBeenCalled();
  });
  it('rejects a stale admin save', async () => {
    write.mockReturnValue({ lean: () => ({ exec: () => null }) });
    await expect(service.save(input)).rejects.toThrow(ConflictException);
    expect(write.mock.calls[0][0]).toEqual({ key: 'store', revision: 0 });
  });
  it('does not upload files with a mismatched image signature', async () => {
    const uploadFile = jest.fn();
    const controller = new StoreDisplayController(service, {
      uploadFile,
    } as any);
    await expect(
      controller.upload({
        buffer: Buffer.from('not png'),
        mimetype: 'image/png',
      } as any),
    ).rejects.toThrow(BadRequestException);
    expect(uploadFile).not.toHaveBeenCalled();
  });
});
