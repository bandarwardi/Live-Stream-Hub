import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  Notification,
  NotificationDocument,
  NotificationType,
} from './schemas/notification.schema';
import { CreateNotificationDto } from './dto/create-notification.dto';
import { BroadcastNotificationDto } from './dto/broadcast-notification.dto';
import { UsersService } from '../users/users.service';
import { FirebaseService } from '../firebase/firebase.service';
import type { Language } from '../i18n/language';
import { noticeText } from '../i18n/notification-text';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  public onFinancialStateChanged?: (event: {
    userId: string;
    kind: 'withdrawal' | 'earnings';
    withdrawalId?: string;
    status?: string;
    refreshWallet?: boolean;
  }) => void;

  // Callbacks hooked by ChatGateway
  public onNotificationCreated?: (notification: any) => void;
  public onAdminBroadcast?: (broadcast: any) => void;
  public onAdminAlert?: (alert: any) => void;

  constructor(
    @InjectModel(Notification.name)
    private readonly notificationModel: Model<NotificationDocument>,
    @Inject(forwardRef(() => UsersService))
    private readonly usersService: UsersService,
    private readonly firebaseService: FirebaseService,
  ) {}

  /**
   * Create, persist, and dispatch a notification both via Realtime Socket and Push (FCM)
   */
  async createAndSend(dto: CreateNotificationDto): Promise<NotificationDocument> {
    this.validateRecipient(dto);

    const saved = await new this.notificationModel({
      recipient: new Types.ObjectId(dto.recipientId),
      sender: dto.senderId ? new Types.ObjectId(dto.senderId) : null,
      type: dto.type || NotificationType.SYSTEM,
      title: dto.title,
      message: dto.message,
      data: dto.data || {},
      isRead: false,
    }).save();

    return this.dispatchCreatedNotification(saved, dto);
  }

  async createAndSendOnce(dto: CreateNotificationDto, dedupeKey: string): Promise<NotificationDocument> {
    this.validateRecipient(dto);
    if (!dedupeKey || dedupeKey.length > 200) throw new BadRequestException('Invalid notification key');

    let saved: NotificationDocument;
    try {
      saved = await new this.notificationModel({
        recipient: new Types.ObjectId(dto.recipientId),
        sender: dto.senderId ? new Types.ObjectId(dto.senderId) : null,
        type: dto.type || NotificationType.SYSTEM,
        title: dto.title,
        message: dto.message,
        data: dto.data || {},
        isRead: false,
        dedupeKey,
      }).save();
    } catch (error: any) {
      if (error?.code !== 11000) throw error;
      const existing = await this.notificationModel.findOne({ dedupeKey }).exec();
      if (existing) return existing;
      throw error;
    }

    return this.dispatchCreatedNotification(saved, dto);
  }

  async notifyWithdrawalStatus(userId: string, withdrawalId: string, status: string) {
    const messages: Record<string, { title: string; message: string }> = {
      pending: { title: 'Withdrawal requested', message: 'We received your withdrawal request.' },
      under_review: { title: 'Withdrawal under review', message: 'Your withdrawal request is being reviewed.' },
      approved: { title: 'Withdrawal approved', message: 'Your withdrawal was approved and is moving to payment.' },
      processing: { title: 'Payment started', message: 'Payment for your withdrawal is on its way.' },
      paid: { title: 'Withdrawal paid', message: 'Your withdrawal payment is confirmed.' },
      rejected: { title: 'Withdrawal rejected', message: 'Your withdrawal was rejected. Open the details to see its status.' },
      cancelled: { title: 'Withdrawal cancelled', message: 'Your withdrawal was cancelled and the diamonds are back in your balance.' },
      failed: { title: 'Withdrawal failed', message: 'The payment could not be completed and the diamonds are back in your balance.' },
      reconciliation_required: { title: 'Payment being checked', message: 'The payment result is not confirmed yet. Your request stays under review.' },
    };
    const content = messages[status];
    if (!content || !Types.ObjectId.isValid(userId) || !Types.ObjectId.isValid(withdrawalId)) return;
    try {
      await this.createAndSendOnce({
        recipientId: userId,
        type: NotificationType.WITHDRAWAL_UPDATED,
        title: content.title,
        message: content.message,
        data: { kind: 'withdrawal', withdrawalId, status },
      }, `withdrawal:${withdrawalId}:${status}`);
    } catch (error: any) {
      this.logger.warn(`Withdrawal notification deferred for ${withdrawalId}: ${error?.message ?? 'unknown error'}`);
    }
  }

  async notifyEarningsAvailable(userId: string, diamonds: number, batchKey: string) {
    if (!Types.ObjectId.isValid(userId) || !Number.isSafeInteger(diamonds) || diamonds <= 0) return;
    try {
      await this.createAndSendOnce({
        recipientId: userId,
        type: NotificationType.EARNINGS_AVAILABLE,
        title: 'New earnings available',
        message: `${diamonds.toLocaleString('en-US')} diamonds are now available to withdraw.`,
        data: { kind: 'earnings', route: 'income', eligibleDiamonds: diamonds },
      }, `earnings:${userId}:${batchKey}`);
    } catch (error: any) {
      this.logger.warn(`Earnings notification deferred for ${userId}: ${error?.message ?? 'unknown error'}`);
    }
  }

  emitFinancialStateChanged(event: {
    userId: string;
    kind: 'withdrawal' | 'earnings';
    withdrawalId?: string;
    status?: string;
    refreshWallet?: boolean;
  }) {
    if (!Types.ObjectId.isValid(event?.userId)) return;
    try {
      this.onFinancialStateChanged?.(event);
    } catch (error: any) {
      this.logger.warn(`Financial socket update deferred for ${event.userId}: ${error?.message ?? 'unknown error'}`);
    }
  }

  private validateRecipient(dto: CreateNotificationDto) {
    if (!Types.ObjectId.isValid(dto.recipientId)) {
      throw new BadRequestException('Invalid recipient ID');
    }

    if (dto.senderId && !Types.ObjectId.isValid(dto.senderId)) {
      throw new BadRequestException('Invalid sender ID');
    }
  }

  private async dispatchCreatedNotification(saved: NotificationDocument, dto: CreateNotificationDto): Promise<NotificationDocument> {
    const populated = await this.notificationModel
      .findById(saved._id)
      .populate('sender', 'username displayName avatarUrl')
      .exec();

    const recipientUser = await this.usersService.findById(dto.recipientId).catch(() => null);
    const text = noticeText(
      { type: dto.type, title: dto.title, message: dto.message, data: dto.data, sender: populated?.sender },
      recipientUser?.language,
    );

    // 1. Real-time emit via Socket
    try {
      if (this.onNotificationCreated && populated) {
        this.onNotificationCreated({ ...populated.toJSON(), ...text });
      }
    } catch (err) {
      this.logger.error('Failed to emit realtime notification:', err);
    }

    // 2. Push Notification via FCM
    try {
      if (recipientUser && recipientUser.pushToken) {
        const pushData: Record<string, string> = {
          type: dto.type || NotificationType.SYSTEM,
          notificationId: saved._id.toString(),
        };
        for (const [key, value] of Object.entries(dto.data ?? {})) {
          if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
            pushData[key] = String(value);
          }
        }
        if (dto.data) pushData.extra = JSON.stringify(dto.data);
        await this.firebaseService.sendPushNotification(
          recipientUser.pushToken,
          text.title,
          text.message,
          pushData,
        );
      }
    } catch (pushErr) {
      this.logger.error('Failed to send FCM push notification:', pushErr);
    }

    return (populated || saved) as NotificationDocument;
  }

  /**
   * Retrieve paginated notifications for a given user
   */
  async getUserNotifications(
    userId: string,
    page: number = 1,
    limit: number = 20,
    language?: Language,
  ): Promise<{
    notifications: Array<Record<string, any>>;
    total: number;
    unreadCount: number;
    page: number;
    pages: number;
  }> {
    if (!Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Invalid user ID');
    }

    const userObjectId = new Types.ObjectId(userId);
    const skip = Math.max(0, (page - 1) * limit);

    const [notifications, total, unreadCount] = await Promise.all([
      this.notificationModel
        .find({ recipient: userObjectId })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('sender', 'username displayName avatarUrl')
        .exec(),
      this.notificationModel.countDocuments({ recipient: userObjectId }).exec(),
      this.notificationModel
        .countDocuments({ recipient: userObjectId, isRead: false })
        .exec(),
    ]);

    return {
      notifications: notifications.map((item) => {
        const notice = item.toJSON();
        return { ...notice, ...noticeText(notice, language) };
      }),
      total,
      unreadCount,
      page,
      pages: Math.ceil(total / limit) || 1,
    };
  }

  /**
   * Get unread notifications count for a user
   */
  async getUnreadCount(userId: string): Promise<number> {
    if (!Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Invalid user ID');
    }
    return this.notificationModel
      .countDocuments({ recipient: new Types.ObjectId(userId), isRead: false })
      .exec();
  }

  /**
   * Mark a single notification as read
   */
  async markAsRead(
    notificationId: string,
    userId: string,
  ): Promise<NotificationDocument> {
    if (!Types.ObjectId.isValid(notificationId)) {
      throw new BadRequestException('Invalid notification ID');
    }
    if (!Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Invalid user ID');
    }

    const updated = await this.notificationModel
      .findOneAndUpdate(
        {
          _id: new Types.ObjectId(notificationId),
          recipient: new Types.ObjectId(userId),
        },
        { isRead: true, readAt: new Date() },
        { new: true },
      )
      .exec();

    if (!updated) {
      throw new NotFoundException('Notification not found');
    }

    return updated;
  }

  /**
   * Mark all notifications for a user as read
   */
  async markAllAsRead(userId: string): Promise<{ modifiedCount: number }> {
    if (!Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Invalid user ID');
    }

    const result = await this.notificationModel
      .updateMany(
        { recipient: new Types.ObjectId(userId), isRead: false },
        { isRead: true, readAt: new Date() },
      )
      .exec();

    return { modifiedCount: result.modifiedCount };
  }

  /**
   * Delete a notification
   */
  async deleteNotification(
    notificationId: string,
    userId: string,
  ): Promise<{ success: boolean }> {
    if (!Types.ObjectId.isValid(notificationId)) {
      throw new BadRequestException('Invalid notification ID');
    }
    if (!Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Invalid user ID');
    }

    const deleted = await this.notificationModel
      .findOneAndDelete({
        _id: new Types.ObjectId(notificationId),
        recipient: new Types.ObjectId(userId),
      })
      .exec();

    if (!deleted) {
      throw new NotFoundException('Notification not found');
    }

    return { success: true };
  }

  /**
   * Admin broadcast: Send global alert to all connected users and push
   */
  async broadcastAdminNotification(
    dto: BroadcastNotificationDto,
  ): Promise<{ success: boolean; sentCount: number }> {
    this.logger.log(`Broadcasting admin notification: ${dto.title}`);

    // 1. Emit realtime broadcast event
    if (this.onAdminBroadcast) {
      this.onAdminBroadcast({
        title: dto.title,
        message: dto.message,
        data: dto.data || {},
        createdAt: new Date(),
      });
    }

    // 2. Dispatch FCM Push Notification to all users via topic
    try {
      await this.firebaseService.sendTopicNotification(
        'all_users',
        dto.title,
        dto.message,
        {
          type: NotificationType.SYSTEM,
          ...(dto.data ? { extra: JSON.stringify(dto.data) } : {}),
        },
      );
    } catch (pushErr) {
      this.logger.error('Failed to send broadcast push notification:', pushErr);
    }

    return { success: true, sentCount: 1 };
  }

  /**
   * Send alert directly to admins / moderators (e.g. reports, stream flagged)
   */
  sendAdminAlert(alert: {
    type: string;
    title: string;
    message: string;
    data?: any;
  }): void {
    if (this.onAdminAlert) {
      this.onAdminAlert({
        ...alert,
        createdAt: new Date(),
      });
    }
  }
}
