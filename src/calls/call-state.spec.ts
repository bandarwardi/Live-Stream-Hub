import { CallsService } from './calls.service';

jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

describe('Call state transitions', () => {
  const callerId = '507f1f77bcf86cd799439011';
  const calleeId = '507f1f77bcf86cd799439012';
  const callId = '507f1f77bcf86cd799439013';

  it('does not resurrect a call ended while the callee was answering', async () => {
    const model = {
      findById: jest.fn().mockResolvedValue({ caller: callerId, callee: calleeId, status: 'ringing' }),
      findOneAndUpdate: jest.fn().mockResolvedValue(null),
    };
    const gateway = { emitToUser: jest.fn() };
    const service = new CallsService(model as any, {} as any, gateway as any, {} as any, {} as any, {} as any);
    await expect(service.answerCall(callId, calleeId)).rejects.toThrow('no longer ringing');
    expect(gateway.emitToUser).not.toHaveBeenCalled();
  });

  it('notifies both participants when ringing expires', async () => {
    const call = { _id: callId, caller: callerId, callee: calleeId };
    const model = {
      find: jest.fn().mockResolvedValue([call]),
      findOneAndUpdate: jest.fn().mockResolvedValue(call),
    };
    const gateway = { emitToUser: jest.fn() };
    const service = new CallsService(model as any, {} as any, gateway as any, {} as any, {} as any, {} as any);
    await service.expireRingingCalls();
    expect(gateway.emitToUser).toHaveBeenCalledWith(callerId, 'callEnded', { callId });
    expect(gateway.emitToUser).toHaveBeenCalledWith(calleeId, 'callEnded', { callId });
  });
});
