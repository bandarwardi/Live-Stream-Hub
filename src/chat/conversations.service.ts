import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { Conversation } from './schemas/conversation.schema';
import { DirectMessage } from './schemas/direct-message.schema';
import { UsersService } from '../users/users.service';

@Injectable()
export class ConversationsService {
  onConversationRead?: (conversationId: string, readerId: string) => void;
  constructor(
    @InjectModel(Conversation.name)
    private conversationModel: Model<Conversation>,
    @InjectModel(DirectMessage.name) private messageModel: Model<DirectMessage>,
    @Optional() private readonly usersService?: UsersService,
  ) {}

  async getConversations(userId: string) {
    const conversations = await this.conversationModel
      .find({ participants: userId })
      .sort({ updatedAt: -1 })
      .populate(
        'participants',
        'username displayName avatarUrl isOnline lastSeen',
      )
      .populate({
        path: 'lastMessage',
        select: 'text type mediaUrl giftData createdAt sender isRead',
      })
      .exec();

    // Calculate unread counts dynamically (optional)
    return conversations;
  }

  async getConversationById(id: string, userId: string) {
    const conversation = await this.conversationModel
      .findOne({ _id: id, participants: userId })
      .populate(
        'participants',
        'username displayName avatarUrl isOnline lastSeen',
      )
      .populate({
        path: 'lastMessage',
        select: 'text type mediaUrl giftData createdAt sender isRead',
      })
      .exec();

    if (!conversation) {
      throw new NotFoundException('Conversation not found');
    }

    return conversation;
  }

  async hasBlockRelationship(firstUserId: string, secondUserId: string): Promise<boolean> {
    return (await this.usersService?.hasBlockRelationship(firstUserId, secondUserId)) ?? false;
  }

  async findOrCreateConversation(user1Id: string, user2Id: string) {
    if (user1Id === user2Id) {
      throw new BadRequestException(
        'Cannot start a conversation with yourself',
      );
    }
    if (await this.hasBlockRelationship(user1Id, user2Id)) {
      throw new ForbiddenException('This user cannot be contacted');
    }

    let conversation = await this.conversationModel.findOne({
      participants: { $all: [user1Id, user2Id] },
    });

    if (!conversation) {
      conversation = new this.conversationModel({
        participants: [user1Id, user2Id],
        unreadCounts: new Map([
          [user1Id, 0],
          [user2Id, 0],
        ]),
      });
      await conversation.save();
    }

    return this.conversationModel
      .findById(conversation._id)
      .populate('participants', 'username displayName avatarUrl isOnline')
      .exec();
  }

  async getMessages(
    conversationId: string,
    userId: string,
    limit: number = 30,
    cursor?: string,
  ) {
    const conversation = await this.conversationModel
      .findOne({ _id: conversationId, participants: userId })
      .select('_id')
      .exec();

    if (!conversation) {
      throw new NotFoundException('Conversation not found');
    }

    await this.markAsRead(conversationId, userId);

    const query: any = { conversation: conversationId };

    if (cursor) {
      query._id = { $lt: cursor };
    }

    const messages = await this.messageModel
      .find(query)
      .sort({ _id: -1 }) // Newest first
      .limit(limit + 1)
      .populate('sender', 'username displayName avatarUrl')
      .exec();

    const hasMore = messages.length > limit;
    if (hasMore) {
      messages.pop();
    }

    return {
      data: messages.reverse(), // Send oldest first to front-end for chat rendering
      nextCursor: hasMore ? messages[0]._id.toString() : null, // Actually for inverted lists, _id of the oldest fetched
      hasMore,
    };
  }

  async saveMessage(data: {
    conversationId: string;
    senderId: string;
    type: string;
    text?: string;
    mediaUrl?: string;
    giftData?: any;
    requestId?: string;
  }, session?: ClientSession) {
    if (data.type === "gift" && !session) throw new BadRequestException("Gift transaction required");
    const conversation = await this.conversationModel.findById(
      data.conversationId,
    ).session(session ?? null);
    if (!conversation) throw new NotFoundException('Conversation not found');
    const isParticipant = conversation.participants.some(
      (p) => p.toString() === data.senderId,
    );
    if (!isParticipant)
      throw new BadRequestException('User not part of conversation');
    const recipientId = conversation.participants.find((p) => p.toString() !== data.senderId)?.toString();
    if (!session && recipientId && await this.hasBlockRelationship(data.senderId, recipientId)) {
      throw new ForbiddenException('This conversation is blocked');
    }

    const message = new this.messageModel({
      conversation: data.conversationId,
      sender: data.senderId,
      type: data.type,
      text: data.text || '',
      mediaUrl: data.mediaUrl || null,
      giftData: data.giftData || null,
      requestId: data.requestId,
    });

    const savedMessage = await message.save({ session });

    // Increment unread counts for all OTHER participants
    const incUpdates: any = {};
    conversation.participants.forEach((p) => {
      const pid = p.toString();
      if (pid !== data.senderId) {
        incUpdates[`unreadCounts.${pid}`] = 1;
      }
    });

    await this.conversationModel.findByIdAndUpdate(data.conversationId, {
      lastMessage: savedMessage._id,
      updatedAt: new Date(),
      $inc: Object.keys(incUpdates).length > 0 ? incUpdates : undefined,
    }, { session });

    return this.messageModel
      .findById(savedMessage._id).session(session ?? null)
      .populate('sender', 'username displayName avatarUrl')
      .exec();
  }

  async findMessageByRequestId(conversationId: string, senderId: string, requestId: string) {
    return this.messageModel
      .findOne({ conversation: conversationId, sender: senderId, requestId })
      .populate('sender', 'username displayName avatarUrl')
      .exec();
  }

  async markAsRead(conversationId: string, userId: string) {
    const result = await this.messageModel.updateMany(
      { conversation: conversationId, sender: { $ne: userId }, isRead: false },
      { $set: { isRead: true } },
    );
    const updateKey = `unreadCounts.${userId}`;
    await this.conversationModel.findByIdAndUpdate(conversationId, {
      $set: { [updateKey]: 0 },
    }, { timestamps: false }); // The list is sorted by updatedAt, and reading is not new activity.
    if (result.modifiedCount > 0) this.onConversationRead?.(conversationId, userId);
  }
}
