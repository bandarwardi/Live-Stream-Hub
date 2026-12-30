import {
  Injectable,
  ConflictException,
  BadRequestException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Cron } from '@nestjs/schedule';
import { User } from './schemas/user.schema';
import type { Language } from '../i18n/language';
import { FirebaseService } from '../firebase/firebase.service';
import { StoreItem } from '../store/schemas/store-item.schema';
import { InventoryItem } from '../store/schemas/inventory-item.schema';
import { currentInventory, grantTerm, hasPendingOwnership, migrateLegacyStoreInventory, needsMigration } from '../store/inventory-migration';
import { StorageService } from '../storage/storage.service';
import { assertAdult } from './age';
import type { UserRecord } from 'firebase-admin/auth';

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @InjectModel(User.name) private userModel: Model<User>,
    private firebaseService: FirebaseService,
    private storageService: StorageService,
  ) {}

  async findByEmail(email: string): Promise<User | null> {
    return this.userModel.findOne({ email, isDeleted: { $ne: true } }).exec();
  }

  async findByPhone(phone: string): Promise<User | null> {
    return this.userModel.findOne({ phone, isDeleted: { $ne: true } }).exec();
  }

  async findByUsername(username: string): Promise<User | null> {
    return this.userModel
      .findOne({ username, isDeleted: { $ne: true } })
      .exec();
  }

  async findById(id: string): Promise<User | null> {
    return this.userModel.findById(id).exec();
  }

  async getBlockStatus(viewerId: string, targetId: string) {
    if (!Types.ObjectId.isValid(viewerId) || !Types.ObjectId.isValid(targetId)) {
      throw new BadRequestException('Invalid user ID');
    }
    if (viewerId === targetId) throw new BadRequestException('Cannot block yourself');
    const [viewer, target] = await Promise.all([
      this.userModel.findById(viewerId).select('blockedUserIds').exec(),
      this.userModel.findById(targetId).select('blockedUserIds isDeleted isBanned').exec(),
    ]);
    if (!viewer || !target || target.isDeleted || target.isBanned) {
      throw new NotFoundException('User not found');
    }
    const hasId = (ids: string[] | undefined, id: string) => (ids ?? []).some((value) => value.toString() === id);
    return {
      blockedByMe: hasId(viewer.blockedUserIds, targetId),
      blockedByThem: hasId(target.blockedUserIds, viewerId),
    };
  }

  /** Newest first. Deleted and banned accounts are left out because they cannot be unblocked. */
  async getBlockedUsers(viewerId: string) {
    const viewer = await this.userModel.findById(viewerId).select('blockedUserIds').lean();
    if (!viewer) throw new NotFoundException('User not found');
    const ids = (viewer.blockedUserIds ?? []).map(String).filter((id) => Types.ObjectId.isValid(id)).reverse();
    if (!ids.length) return [];
    const users = await this.userModel
      .find({ _id: { $in: ids }, isDeleted: { $ne: true }, isBanned: { $ne: true } })
      .select('username displayName avatarUrl')
      .lean();
    const byId = new Map(users.map((user) => [String(user._id), user]));
    return ids.flatMap((id) => {
      const user = byId.get(id);
      return user ? [{ _id: id, username: user.username, displayName: user.displayName, avatarUrl: user.avatarUrl }] : [];
    });
  }

  async setBlockedUser(viewerId: string, targetId: string, blocked: boolean) {
    if (!Types.ObjectId.isValid(viewerId) || !Types.ObjectId.isValid(targetId)) {
      throw new BadRequestException('Invalid user ID');
    }
    if (viewerId === targetId) throw new BadRequestException('Cannot block yourself');
    const target = await this.userModel.findById(targetId).select('_id isDeleted isBanned').exec();
    if (!target || target.isDeleted || target.isBanned) throw new NotFoundException('User not found');
    await this.userModel.findByIdAndUpdate(viewerId, blocked
      ? { $addToSet: { blockedUserIds: targetId } }
      : { $pull: { blockedUserIds: targetId } }).exec();
    return this.getBlockStatus(viewerId, targetId);
  }

  async hasBlockRelationship(firstUserId: string, secondUserId: string): Promise<boolean> {
    if (!Types.ObjectId.isValid(firstUserId) || !Types.ObjectId.isValid(secondUserId)) return false;
    const relation = await this.userModel.exists({
      $or: [
        { _id: firstUserId, blockedUserIds: secondUserId },
        { _id: secondUserId, blockedUserIds: firstUserId },
      ],
    });
    return !!relation;
  }

  private async ensureStoreInventoryMigrated(userId: string) {
    const user = await this.userModel.findById(userId).select('_id +inventoryVersion +inventoryRetryAt').lean();
    if (!user || !needsMigration(user)) return;
    const storeItemModel = this.userModel.db.model<StoreItem>(StoreItem.name);
    const inventoryModel = this.userModel.db.model<InventoryItem>(InventoryItem.name);
    await this.userModel.db.transaction(session =>
      migrateLegacyStoreInventory(userId, this.userModel, storeItemModel, inventoryModel, session),
    );
  }

  async getInventorySnapshot(userId: string): Promise<any[]> {
    if (!Types.ObjectId.isValid(userId)) throw new BadRequestException('Invalid user ID');
    await this.ensureStoreInventoryMigrated(userId);
    const [legacyUser, storeItems] = await Promise.all([
      this.userModel.findById(userId).select('inventory').lean(),
      currentInventory(this.userModel.db.model<InventoryItem>(InventoryItem.name), userId),
    ]);
    const nonStoreRewards = (legacyUser?.inventory ?? []).filter(entry =>
      !['frame', 'entry_effect', 'chat_bubble'].includes(entry.type),
    );
    const now = Date.now();
    const normalizedStoreItems = storeItems.map((item: any) => {
      const expired = item.status === 'active' && !item.isPermanent &&
        (!item.expiresAt || new Date(item.expiresAt).getTime() <= now);
      return {
        _id: String(item._id),
        itemId: item.itemId,
        name: item.name,
        type: item.type,
        imageUrl: item.imageUrl,
        animationUrl: item.animationUrl,
        unlockedAt: item.unlockedAt,
        source: item.source,
        durationDays: item.durationDays,
        isPermanent: item.isPermanent,
        expiresAt: item.expiresAt,
        transactionId: item.transactionId,
        status: expired ? 'expired' : item.status,
      };
    });
    const snapshot: any[] = [...normalizedStoreItems, ...nonStoreRewards];
    return snapshot.sort((a, b) =>
      new Date(String(b.unlockedAt)).getTime() - new Date(String(a.unlockedAt)).getTime(),
    );
  }

  async getAppearance(user: User, inventorySnapshot?: any[]) {
    const appearance = { frameUrl: null as string | null, chatBubbleUrl: null as string | null, entryEffectUrl: null as string | null };
    const fields = { frame: user.activeFrame, chat_bubble: user.activeChatBubble, entry_effect: user.activeEntryEffect };
    const ids = Object.values(fields).filter((id): id is string => !!id && Types.ObjectId.isValid(id));
    if (!user._id || !Types.ObjectId.isValid(String(user._id))) return appearance;
    const inventory = inventorySnapshot ?? await this.getInventorySnapshot(String(user._id));
    if (!ids.length) return appearance;
    const now = new Date();
    const ownedIds = new Set(inventory.filter(entry =>
      ['frame', 'entry_effect', 'chat_bubble'].includes(entry.type) && entry.status === 'active' &&
      (entry.isPermanent || new Date(entry.expiresAt).getTime() > now.getTime()),
    ).map(entry => entry.itemId));
    const items = await this.userModel.db.model<StoreItem>(StoreItem.name)
      .find({ _id: { $in: ids.filter(id => ownedIds.has(id)) } });
    for (const item of items) {
      const id = item._id.toString();
      if (fields.frame === id && item.type === 'frame') appearance.frameUrl = item.imageUrl;
      if (fields.chat_bubble === id && item.type === 'chat_bubble') appearance.chatBubbleUrl = item.imageUrl;
      if (fields.entry_effect === id && item.type === 'entry_effect') appearance.entryEffectUrl = item.imageUrl;
    }
    return appearance;
  }

  async searchUsers(query: string) {
    if (!query) return [];
    // Searching by text index or regex
    return this.userModel
      .find({
        $or: [
          { displayName: { $regex: query, $options: 'i' } },
          { username: { $regex: query, $options: 'i' } },
        ],
        isDeleted: { $ne: true },
      })
      .limit(20)
      .select('username displayName avatarUrl bio')
      .exec();
  }

  async findByFirebaseUid(firebaseUid: string): Promise<User | null> {
    return this.userModel
      .findOne({ firebaseUid, isDeleted: { $ne: true } })
      .exec();
  }

  async findAnyByFirebaseUid(firebaseUid: string): Promise<User | null> {
    return this.userModel.findOne({ firebaseUid }).exec();
  }

  async create(user: Partial<User>): Promise<User> {
    const newUser = new this.userModel(user);
    return newUser.save();
  }

  async updateRefreshTokenFamily(
    userId: string,
    family: string | null,
    hashedToken: string | null,
  ): Promise<void> {
    await this.userModel
      .findByIdAndUpdate(userId, {
        refreshTokenFamily: family,
        hashedRefreshToken: hashedToken,
      })
      .exec();
  }

  async findOrCreateByFirebaseUid(
    uid: string,
    defaults: Partial<User>,
  ): Promise<User> {
    if (!defaults.username) {
      const randomString = Math.random().toString(36).substring(2, 10);
      defaults.username = `user_${randomString}`;
    }
    return this.userModel
      .findOneAndUpdate(
        { firebaseUid: uid },
        { $setOnInsert: { firebaseUid: uid, ...defaults } },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
      )
      .exec();
  }

  async findLinkableAccount(
    tokenEmail?: string,
    tokenPhone?: string,
  ): Promise<User | null> {
    if (tokenEmail) {
      const byEmail = await this.userModel.findOne({
        email: tokenEmail,
        emailVerified: true,
        isDeleted: { $ne: true },
      });
      if (byEmail) return byEmail;
    }
    if (tokenPhone) {
      const byPhone = await this.userModel.findOne({
        phone: tokenPhone,
        phoneVerified: true,
        isDeleted: { $ne: true },
      });
      if (byPhone) return byPhone;
    }
    return null;
  }

  async findAnyLinkableAccount(
    tokenEmail?: string,
    tokenPhone?: string,
  ): Promise<User | null> {
    if (tokenEmail) {
      const byEmail = await this.userModel.findOne({
        email: tokenEmail,
        emailVerified: true,
      });
      if (byEmail) return byEmail;
    }
    if (tokenPhone) {
      const byPhone = await this.userModel.findOne({
        phone: tokenPhone,
        phoneVerified: true,
      });
      if (byPhone) return byPhone;
    }
    return null;
  }

  /** A device token belongs to the account signed in on that device, and to no other. */
  async setPushToken(userId: string, pushToken: string): Promise<void> {
    await this.userModel.updateMany(
      { pushToken, _id: { $ne: userId } },
      { $set: { pushToken: null } },
    );
    await this.userModel.updateOne({ _id: userId }, { $set: { pushToken } });
  }

  async setLanguage(userId: string, language: Language): Promise<void> {
    await this.userModel.updateOne({ _id: userId }, { $set: { language } });
  }

  async clearPushToken(userId: string): Promise<void> {
    await this.userModel.updateOne({ _id: userId }, { $set: { pushToken: null } });
  }

  async updateProfile(userId: string, data: Partial<User>) {
    if (data.birthdate !== undefined) assertAdult(data.birthdate);
    try {
      const user = await this.userModel.findById(userId);
      if (!user) throw new NotFoundException('User not found');

      if (typeof data.username === 'string' && data.username !== user.username) {
        const reserved = await this.userModel.exists({
          _id: { $ne: user._id }, originalUsername: data.username,
          usernameReservedUntil: { $gt: new Date() },
        });
        if (reserved) throw new ConflictException('This username is temporarily reserved. Choose another one.');
      }

      const merged = { ...user.toObject(), ...data };
      if (merged.displayName && merged.gender && merged.birthdate) {
        data.isProfileComplete = true;
      }

      return await this.userModel
        .findByIdAndUpdate(userId, data, { returnDocument: 'after' })
        .exec();
    } catch (err: any) {
      if (err.code === 11000) {
        const field = Object.keys(err.keyPattern)[0];
        throw new ConflictException(
          `This ${field} is already used by another account.`,
        );
      }
      throw err;
    }
  }

  async softDeleteUser(userId: string): Promise<{ success: true }> {
    const user = await this.userModel.findById(userId);
    if (!user || user.isDeleted) {
      throw new NotFoundException('Account not found.');
    }

    user.isDeleted = true;
    user.deletedAt = new Date();

    // 7 days grace period
    const graceDate = new Date();
    graceDate.setDate(graceDate.getDate() + 7);
    user.deletionGracePeriodUntil = graceDate;

    // 30 days username reservation
    const reserveDate = new Date();
    reserveDate.setDate(reserveDate.getDate() + 30);
    user.usernameReservedUntil = reserveDate;
    user.originalUsername = user.username;

    // Clear active sessions
    user.hashedRefreshToken = null as any;
    user.refreshTokenFamily = null as any;
    user.pushToken = null as any;
    user.isOnline = false;
    user.lastSeen = new Date();

    await user.save();
    if (user.firebaseUid) {
      try {
        await this.firebaseService.getAuth().revokeRefreshTokens(user.firebaseUid);
      } catch {
        // The database flag and JWT guard still block access if Firebase revocation is unavailable.
      }
    }
    return { success: true };
  }

  @Cron('*/15 * * * *')
  async finalizeExpiredAccountDeletions() {
    const now = new Date();
    const pending = await this.userModel.find({
      isDeleted: true,
      deletionGracePeriodUntil: { $lte: now },
      deletionFinalizedAt: null,
    }).select('_id firebaseUid originalUsername usernameReservedUntil').sort({ deletionGracePeriodUntil: 1, _id: 1 }).limit(50).lean();

    for (const account of pending) {
      const userId = String(account._id);
      try {
        if (account.firebaseUid) {
          try {
            await this.firebaseService.getAuth().deleteUser(account.firebaseUid);
          } catch (error: any) {
            if (error?.code !== 'auth/user-not-found') throw error;
          }
        }

        const models = this.userModel.db.models as Record<string, Model<any>>;
        const directMessages = models.DirectMessage;
        // The addresses are erased below, so the files have to go first.
        await this.deleteUploads(account._id, models);
        const authoredMessageIds = directMessages
          ? await directMessages.find({ sender: account._id }).distinct('_id')
          : [];

        const anonymousUsername = `deleted_${userId}`;
        const anonymous = { username: anonymousUsername, displayName: 'Deleted account', avatarUrl: '' };
        const anonymousAt = (path: string) => Object.fromEntries(
          Object.entries(anonymous).map(([key, value]) => [`${path}.$[mine].${key}`, value]));
        const mine = { arrayFilters: [{ 'mine.userId': account._id }] };
        await Promise.all([
          models.Broadcast?.updateMany({ broadcaster: account._id }, { $set: { thumbnailUrl: null } }),
          models.Broadcast?.updateMany({ 'pk.topGifters.userId': account._id }, { $set: anonymousAt('pk.topGifters') }, mine),
          models.BroadcastPkBattle?.updateMany({ 'topGifters.userId': account._id }, { $set: anonymousAt('topGifters') }, mine),
          models.VoiceRoom?.updateMany({ host: account._id }, { $set: { coverUrl: null, musicTracks: [] } }),
          models.VoiceRoom?.updateMany({ 'seats.userId': account._id }, { $set: anonymousAt('seats') }, mine),
          models.InventoryItem?.deleteMany({ user: account._id }),
          // Withdrawals keep their own copy of the destination they were paid to.
          models.PayoutMethod?.deleteMany({ owner: account._id }),
          models.Follow?.deleteMany({ $or: [{ follower: account._id }, { following: account._id }] }),
          models.Notification?.deleteMany({ $or: [{ recipient: account._id }, { sender: account._id }] }),
          models.RoomInvitation?.deleteMany({ $or: [{ inviter: account._id }, { recipient: account._id }] }),
          models.SeatRequest?.deleteMany({ user: account._id }),
          directMessages?.deleteMany({ sender: account._id }),
          models.Message?.deleteMany({ sender: account._id }),
          models.Conversation?.updateMany(
            { participants: account._id },
            { $pull: { participants: account._id } },
          ),
          ...(authoredMessageIds.length ? [models.Conversation?.updateMany(
            { lastMessage: { $in: authoredMessageIds } }, { $unset: { lastMessage: 1 } },
          )] : []),
          models.Ticket?.deleteMany({ user: account._id }),
          models.Ticket?.updateMany(
            { 'replies.senderId': account._id },
            { $set: { 'replies.$[reply].message': 'This reply was removed.' } },
            { arrayFilters: [{ 'reply.senderId': account._id }] },
          ),
          this.userModel.updateMany({ blockedUserIds: String(account._id) }, { $pull: { blockedUserIds: String(account._id) } }),
        ].filter(Boolean));

        const finalizedAt = new Date();
        const result = await this.userModel.updateOne({
          _id: account._id, isDeleted: true,
          deletionGracePeriodUntil: { $lte: finalizedAt }, deletionFinalizedAt: null,
        }, {
          $set: {
            username: anonymousUsername, displayName: 'Deleted account', bio: null,
            avatarUrl: null, coverUrl: null, countryCode: null, gender: null, birthdate: null,
            emailVerified: false, phoneVerified: false, authProviders: [], authProvider: 'firebase',
            // Keep financial and XP balances aligned with the immutable ledger.
            currentLevel: 1, levelBadgeUrl: null,
            pkWins: 0, pkLosses: 0, pkDraws: 0, pkWinStreak: 0, pkBestStreak: 0, pkLastBattleAt: null,
            inventory: [], inventoryIssues: [], inventoryVersion: 2, isProfileComplete: false,
            isOnline: false, lastSeen: finalizedAt, pushToken: null,
            activeFrame: null, activeEntryEffect: null, activeChatBubble: null,
            hashedRefreshToken: null, refreshTokenFamily: null, deletionFinalizedAt: finalizedAt,
          },
          $unset: { email: 1, phone: 1, firebaseUid: 1, passwordHash: 1, inventoryRetryAt: 1,
            storeInventoryMigratedAt: 1 },
        }, { timestamps: false });
        if (!result.modifiedCount) this.logger.warn(`Deletion finalization raced for user ${userId}`);
      } catch (error) {
        this.logger.error(`Could not finalize account deletion for ${userId}: ${String(error)}`);
      }
    }

    await this.userModel.updateMany({ isDeleted: true, usernameReservedUntil: { $lte: now }, originalUsername: { $ne: null } }, {
      $unset: { originalUsername: 1, usernameReservedUntil: 1 },
    }, { timestamps: false });
  }

  /** Removes the files an account uploaded, except any that another account's record still shows. */
  private async deleteUploads(accountId: unknown, models: Record<string, Model<any>>) {
    const uploads: Array<[Model<any> | undefined, owner: string, field: string, folder: string]> = [
      [this.userModel, '_id', 'avatarUrl', 'avatars'],
      [this.userModel, '_id', 'coverUrl', 'covers'],
      [models.Broadcast, 'broadcaster', 'thumbnailUrl', 'broadcast-covers'],
      [models.VoiceRoom, 'host', 'coverUrl', 'room-covers'],
      [models.VoiceRoom, 'host', 'musicTracks.url', 'room-music'],
      [models.DirectMessage, 'sender', 'mediaUrl', 'chat-media'],
    ];
    for (const [model, owner, field, folder] of uploads) {
      if (!model) continue;
      const read = async (filter: Record<string, unknown>) => (await model.distinct(field, filter))
        .map(url => this.storageService.storedFileName(url, folder)).filter((name): name is string => !!name);
      const names = [...new Set(await read({ [owner]: accountId }))];
      for (let start = 0; start < names.length; start += 50) {
        const batch = names.slice(start, start + 50);
        const shared = new Set(await read({
          [owner]: { $ne: accountId }, [field]: { $regex: batch.map(name => name.replace('.', '\\.')).join('|') },
        }));
        await Promise.all(batch.filter(name => !shared.has(name)).map(name => this.storageService.deleteFile(folder, name)));
      }
    }
  }

  async syncFirebaseLinkedProviders(userId: string, firebaseUser: UserRecord): Promise<User> {
    const user = await this.userModel.findById(userId).exec();
    if (!user || user.isDeleted || user.isBanned) {
      throw new NotFoundException('Account not found.');
    }

    const email = firebaseUser.email?.trim().toLowerCase();
    const phone = firebaseUser.phoneNumber?.trim();
    if (email) {
      const existingEmail = await this.userModel.findOne({ email, _id: { $ne: user._id } }).select('_id').exec();
      if (existingEmail) throw new ConflictException('This email is already used by another account.');
    }
    if (phone) {
      const existingPhone = await this.userModel.findOne({ phone, _id: { $ne: user._id } }).select('_id').exec();
      if (existingPhone) throw new ConflictException('This phone number is already used by another account.');
    }

    user.authProviders = Array.from(new Set((firebaseUser.providerData || []).map((provider) => provider.providerId)));
    if (email) {
      user.email = email;
      user.emailVerified = Boolean(firebaseUser.emailVerified);
    }
    if (phone) {
      user.phone = phone;
      user.phoneVerified = true;
    }
    return user.save();
  }

  async verifyPhoneFromFirebaseToken(userId: string, token: string) {
    try {
      const decodedToken = await this.firebaseService
        .getAuth()
        .verifyIdToken(token);
      const user = await this.userModel.findById(userId).exec();
      if (!user || user.isDeleted || user.firebaseUid !== decodedToken.uid) {
        throw new BadRequestException('This verification code belongs to a different account.');
      }
      const phoneNumber = decodedToken.phone_number;

      if (!phoneNumber) {
        throw new BadRequestException('Token does not contain a phone number');
      }

      // Check if this phone number is already verified by ANOTHER user
      const existingUser = await this.userModel.findOne({
        phone: phoneNumber,
        phoneVerified: true,
        isDeleted: { $ne: true },
        _id: { $ne: userId },
      });

      if (existingUser) {
        throw new ConflictException('This phone number is already verified on another account.');
      }

      user.phone = phoneNumber;
      user.phoneVerified = true;
      user.authProviders = Array.from(new Set([...(user.authProviders || []), 'phone']));
      return await user.save();
    } catch (error: any) {
      if (
        error instanceof ConflictException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      throw new BadRequestException('The phone number could not be verified. Request a new code and try again.');
    }
  }

  async addXP(userId: string, amount: number): Promise<User | null> {
    if (!Types.ObjectId.isValid(userId)) return null;
    return this.userModel
      .findByIdAndUpdate(
        userId,
        { $inc: { xp: amount } },
        { returnDocument: 'after' },
      )
      .exec();
  }

  async updateLevel(
    userId: string,
    level: number,
    badgeUrl?: string,
  ): Promise<User | null> {
    if (!Types.ObjectId.isValid(userId)) return null;
    const updateData: any = { currentLevel: level };
    if (badgeUrl !== undefined) {
      updateData.levelBadgeUrl = badgeUrl;
    }
    return this.userModel
      .findByIdAndUpdate(userId, { $set: updateData }, { returnDocument: 'after' })
      .exec();
  }

  async addInventoryItem(userId: string, item: {
    itemId: string;
    name: string;
    type: string;
    imageUrl?: string;
    animationUrl?: string;
    source?: string;
  }): Promise<User | null> {
    if (!Types.ObjectId.isValid(userId)) return null;
    if (!Types.ObjectId.isValid(item.itemId)) return null;
    const updatedUser = await this.userModel.db.transaction(async session => {
      const storeItemModel = this.userModel.db.model<StoreItem>(StoreItem.name);
      const inventoryModel = this.userModel.db.model<InventoryItem>(InventoryItem.name);
      await migrateLegacyStoreInventory(userId, this.userModel, storeItemModel, inventoryModel, session);
      const user = await this.userModel.findOne({ _id: userId, isDeleted: { $ne: true }, isBanned: { $ne: true } }).session(session);
      if (!user) return null;
      const product = await storeItemModel
        .findOne({ _id: item.itemId, isArchived: { $ne: true } }).session(session);
      if (!product) return null;
      const durationDays = product.durationDays;
      const isPermanent = product.isPermanent === true || durationDays === 0;
      if (!isPermanent && (!Number.isSafeInteger(durationDays) || durationDays < 1 || durationDays > 3650)) {
        throw new BadRequestException('Store item has an invalid duration');
      }
      const source = (['gift', 'level_reward', 'pk_reward', 'admin_grant'] as string[]).includes(item.source ?? '')
        ? item.source as 'gift' | 'level_reward' | 'pk_reward' | 'admin_grant' : 'level_reward';
      const unlockedAt = new Date();
      const itemId = product._id.toString();
      if (await hasPendingOwnership(inventoryModel, userId, itemId, session)) {
        return null;
      }
      const term = await grantTerm(inventoryModel, userId, itemId, isPermanent, durationDays, unlockedAt, session);
      if (!term) return user;
      const { expiresAt } = term;
      const grantId = 'grant:' + new Types.ObjectId().toString();
      const inventoryRecord = new inventoryModel({
        user: userId, storeItem: product._id, itemId, name: product.name, type: product.type,
        imageUrl: product.imageUrl, animationUrl: product.animationUrl, durationDays, isPermanent,
        unlockedAt, expiresAt, source, grantId, status: 'active',
      });
      await inventoryRecord.save({ session });
      const updatedUser = await this.userModel.findOneAndUpdate(
        { _id: userId, isDeleted: { $ne: true }, isBanned: { $ne: true } },
        { $inc: { storeGiftVersion: 1 } },
        { session, returnDocument: 'after' },
      );
      if (!updatedUser) throw new ConflictException('Account changed while granting the item');
      return updatedUser;
    });
    if (!updatedUser) return null;
    (updatedUser as any).inventory = await this.getInventorySnapshot(userId);
    return updatedUser;
  }

  async updatePkStats(
    userId: string,
    update: {
      result: 'win' | 'loss' | 'draw';
      newStreak?: number;
      bestStreak?: number;
    },
  ): Promise<User | null> {
    if (!userId || !Types.ObjectId.isValid(userId)) return null;

    const incObj: any = {};
    const setObj: any = { pkLastBattleAt: new Date() };

    if (update.result === 'win') {
      incObj.pkWins = 1;
      if (update.newStreak !== undefined) {
        setObj.pkWinStreak = update.newStreak;
      }
      if (update.bestStreak !== undefined) {
        setObj.pkBestStreak = update.bestStreak;
      }
    } else if (update.result === 'loss') {
      incObj.pkLosses = 1;
      setObj.pkWinStreak = 0;
    } else if (update.result === 'draw') {
      incObj.pkDraws = 1;
      setObj.pkWinStreak = 0;
    }

    const mongoUpdate: any = { $set: setObj };
    if (Object.keys(incObj).length > 0) {
      mongoUpdate.$inc = incObj;
    }

    return this.userModel
      .findByIdAndUpdate(userId, mongoUpdate, { returnDocument: 'after' })
      .exec();
  }

  async findAllForAdmin(page: number = 1, limit: number = 20, search?: string): Promise<{ data: User[], total: number }> {
    const skip = (page - 1) * limit;
    const query: any = { isDeleted: { $ne: true } };
    
    if (search) {
      query.$or = [
        { displayName: { $regex: search, $options: 'i' } },
        { username: { $regex: search, $options: 'i' } },
      ];
    }
    
    const [data, total] = await Promise.all([
      this.userModel.find(query).select('_id username displayName email avatarUrl isDeleted isBanned role createdAt')
        .sort({ createdAt: -1 }).skip(skip).limit(limit).exec(),
      this.userModel.countDocuments(query).exec()
    ]);
    
    return { data, total };
  }

  async updateUserStatusByAdmin(userId: string, status: 'active' | 'banned'): Promise<User> {
    const user = await this.userModel.findById(userId);
    if (!user) throw new NotFoundException('User not found');
    
    user.isBanned = status === 'banned';
    return user.save();
  }
}
