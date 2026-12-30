import { ConversationsService } from './conversations.service';

describe('Conversation read receipts', () => {
  it('marks incoming messages read and emits a receipt only when something changed', async () => {
    const conversations = { findByIdAndUpdate: jest.fn().mockResolvedValue({}) };
    const messages = { updateMany: jest.fn().mockResolvedValueOnce({ modifiedCount: 2 }).mockResolvedValueOnce({ modifiedCount: 0 }) };
    const service = new ConversationsService(conversations as any, messages as any);
    service.onConversationRead = jest.fn();
    await service.markAsRead('conversation', 'reader');
    await service.markAsRead('conversation', 'reader');
    expect(messages.updateMany).toHaveBeenCalledWith({ conversation: 'conversation', sender: { $ne: 'reader' }, isRead: false }, { $set: { isRead: true } });
    expect(service.onConversationRead).toHaveBeenCalledTimes(1);
    // Reading must not move an old conversation to the top of the list.
    expect(conversations.findByIdAndUpdate).toHaveBeenCalledWith('conversation', { $set: { 'unreadCounts.reader': 0 } }, { timestamps: false });
  });
});
