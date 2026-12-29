import { CallsService } from './calls.service';

jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

describe('Incoming call push', () => {
  const callerId = '507f1f77bcf86cd799439011';
  const calleeId = '507f1f77bcf86cd799439012';
  const callId = '507f1f77bcf86cd799439013';

  function setup(pushToken: string | null, sendPushNotification = jest.fn().mockResolvedValue(undefined)) {
    class CallModel {
      static find = jest.fn().mockResolvedValue([]);
      _id = callId;
      caller: any;
      type: string;
      constructor(data: any) { Object.assign(this, data); }
      async save() { return this; }
      async populate() { this.caller = { _id: callerId, username: 'omar', displayName: 'Omar' }; return this; }
    }
    const gateway = { emitToUser: jest.fn(), isUserConnected: jest.fn() };
    const conversations = { hasBlockRelationship: jest.fn().mockResolvedValue(false) };
    const users = { findById: jest.fn().mockResolvedValue({ pushToken }) };
    const service = new CallsService(CallModel as any, {} as any, gateway as any, conversations as any,
      users as any, { sendPushNotification } as any);
    return { service, gateway, conversations, sendPushNotification };
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('sends the callee an urgent push carrying the call ID', async () => {
    const { service, gateway, sendPushNotification } = setup('callee-device');
    await service.initiateCall(callerId, calleeId, 'video');
    await settle();
    expect(gateway.emitToUser).toHaveBeenCalledWith(calleeId, 'incomingCall', expect.anything());
    expect(sendPushNotification).toHaveBeenCalledWith('callee-device', 'Omar', 'Incoming video call',
      { type: 'incoming_call', callId }, { urgentForMs: 45_000 });
  });

  it('sends nothing when the callee has no registered device', async () => {
    const { service, sendPushNotification } = setup(null);
    await service.initiateCall(callerId, calleeId, 'voice');
    await settle();
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it('sends nothing when either person blocked the other', async () => {
    const { service, conversations, sendPushNotification } = setup('callee-device');
    conversations.hasBlockRelationship.mockResolvedValue(true);
    await expect(service.initiateCall(callerId, calleeId, 'voice')).rejects.toThrow('cannot be contacted');
    await settle();
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it('still starts the call when the push fails', async () => {
    const { service } = setup('callee-device', jest.fn().mockRejectedValue(new Error('FCM down')));
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    await expect(service.initiateCall(callerId, calleeId, 'voice')).resolves.toMatchObject({ _id: callId });
    await settle();
  });
});
