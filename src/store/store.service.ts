import { StoreDisplay } from './store-display';
import { funding, saveFunding, spendCoins } from '../earnings/funding';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { createHash } from 'crypto';
import { ClientSession, Model, Types } from 'mongoose';
import { User } from '../users/schemas/user.schema';
import { Transaction } from '../transactions/schemas/transaction.schema';
import { PurchaseStoreItemDto } from './dto/purchase-store-item.dto';
import { CreateStoreItemDto } from './dto/create-store-item.dto';
import { UpdateStoreItemDto } from './dto/update-store-item.dto';
import { InventoryItem } from './schemas/inventory-item.schema';
import { StoreInventoryAdminAction } from './schemas/store-inventory-admin-action.schema';
import { StoreItem } from './schemas/store-item.schema';
import { AdminGrantInventoryDto, AdminRevokeInventoryDto, AdminResolveLegacyInventoryDto } from './dto/admin-inventory.dto';
import { currentInventory, grantTerm, hasPendingOwnership, legacyInventoryFingerprint, migrateLegacyStoreInventory, needsMigration, reconcileOwnership } from './inventory-migration';
import { UsersService } from '../users/users.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/schemas/notification.schema';
import { TransactionsService } from '../transactions/transactions.service';

const validRequestId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{12,128}$/.test(value);

@Injectable()
export class StoreService {
  private readonly logger = new Logger(StoreService.name);

  constructor(
    @InjectModel(StoreItem.name) private readonly storeItemModel: Model<StoreItem>,
    @InjectModel(InventoryItem.name) private readonly inventoryModel: Model<InventoryItem>,
    @InjectModel(Transaction.name) private readonly transactionModel: Model<Transaction>,
    @InjectModel(StoreInventoryAdminAction.name) private readonly inventoryAdminActionModel: Model<StoreInventoryAdminAction>,
    private readonly usersService: UsersService,
    private readonly notificationsService: NotificationsService,
    private readonly transactionsService: TransactionsService,
  ) {}

  private async validateCategory(id?: string | null) {
    if (id == null) return;
    if (!Types.ObjectId.isValid(id) || !await this.storeItemModel.db.model(StoreDisplay.name)
      .exists({ key: 'store', 'categories._id': new Types.ObjectId(id) }))
      throw new BadRequestException('Unknown store category');
  }

  async create(dto: CreateStoreItemDto, imageUrl: string, animationUrl?: string) {
    await this.validateCategory(dto.categoryId);
    this.validatePrice(dto.price);
    const permanent = dto.isPermanent === true;
    const durationDays = permanent ? 0 : dto.durationDays;
    this.validateDuration(durationDays, permanent);
    return new this.storeItemModel({
      ...dto, isPermanent: permanent, durationDays,
      imageUrl, animationUrl: animationUrl || dto.animationUrl || null,
    }).save();
  }

  async findAllForAdmin() { return this.storeItemModel.find().sort({ type: 1, price: 1 }).exec(); }
  async findAllActive() { return this.storeItemModel.find({ isActive: true, isArchived: { $ne: true } }).sort({ type: 1, price: 1 }).exec(); }

  async findById(id: string) {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Invalid store item ID');
    const item = await this.storeItemModel.findById(id).exec();
    if (!item) throw new NotFoundException('Store item not found');
    return item;
  }

  async findByName(name: string) { return this.storeItemModel.findOne({ name }).exec(); }

  private validateDuration(days: number, permanent: boolean) {
    if (permanent ? days !== 0 : !Number.isSafeInteger(days) || days < 1 || days > 3650) {
      throw new BadRequestException('Choose a valid product duration');
    }
  }

  private validatePrice(price: number) {
    if (!Number.isSafeInteger(price) || price < 1) throw new BadRequestException('Choose a valid whole coin price');
  }

  private operationId(userId: string, requestId: string) {
    if (!Types.ObjectId.isValid(userId) || !validRequestId(requestId)) {
      throw new BadRequestException('A valid purchase request ID is required');
    }
    return createHash('sha256').update('store:' + userId + ':' + requestId).digest('hex').slice(0, 24);
  }

  private async migrateLegacyInventory(userId: string, session: ClientSession) {
    const users = this.storeItemModel.db.model<User>(User.name);
    await migrateLegacyStoreInventory(userId, users, this.storeItemModel, this.inventoryModel, session);
  }

  private async ensureLegacyInventoryMigrated(userId: string) {
    const users = this.storeItemModel.db.model<User>(User.name);
    const user = await users.findById(userId).select('_id +inventoryVersion +inventoryRetryAt').lean();
    if (!user || !needsMigration(user)) return;
    await this.inventoryModel.db.transaction(session => this.migrateLegacyInventory(userId, session));
  }

  @Cron('*/5 * * * *')
  async migrateLegacyInventoryBatch() {
    const users = this.storeItemModel.db.model<User>(User.name);
    const pending = await users.find({
      $or: [
        { inventoryVersion: { $ne: 2 }, inventoryRetryAt: null, $or: [{ storeInventoryMigratedAt: { $ne: null } }, { 'inventory.type': { $in: ['frame', 'entry_effect', 'chat_bubble'] } }] },
        { inventoryRetryAt: { $lte: new Date() } },
      ],
    }).select('_id').sort({ inventoryRetryAt: 1, _id: 1 }).limit(100).lean();
    for (const user of pending) {
      try {
        await this.ensureLegacyInventoryMigrated(String(user._id));
        await this.expireAccount(String(user._id));
      } catch (error: any) {
        await users.updateOne({ _id: user._id, inventoryVersion: { $ne: 2 } },
          { $set: { inventoryRetryAt: new Date(Date.now() + 3600000) } }, { timestamps: false })
          .catch(retryError => this.logger.error(String(retryError)));
        this.logger.error(`Could not migrate store inventory for user ${user._id}: ${error?.message || error}`);
      }
    }
  }

  private notifyChanges(...ids: string[]) {
    try {
      this.transactionsService.onWalletChange?.(ids);
    } catch (error) {
      this.logger.warn('Could not refresh store sessions: ' + String(error));
    }
  }

  async submitOrder(userId: string, itemId: string, dto: PurchaseStoreItemDto,
    kind: 'purchase' | 'renewal' | 'gift', recipientId?: string) {
    const gift = kind === 'gift';
    if (![userId, itemId, ...(gift ? [recipientId] : [])].every(id =>
      typeof id === 'string' && Types.ObjectId.isValid(id))) {
      throw new BadRequestException('Invalid store identifier');
    }
    userId = userId.toLowerCase();
    itemId = itemId.toLowerCase();
    const owner = gift ? recipientId!.toLowerCase() : userId;
    if (dto.accountId?.toLowerCase() !== userId) throw new ForbiddenException('Account changed. Reopen the store.');
    if (gift && owner === userId) throw new BadRequestException('Choose another recipient');
    const { requestId, expectedPrice, expectedName, expectedType, expectedDurationDays, expectedPermanent, expectedExpiry } = dto;
    const operationId = this.operationId(userId, requestId);
    const fingerprint = JSON.stringify([kind, itemId, owner, expectedPrice, expectedName,
      expectedType, expectedDurationDays, expectedPermanent, expectedExpiry]);
    const replay = async (session: ClientSession | null) => {
      const receipt = await this.transactionModel.findById(operationId).session(session);
      if (!receipt) return null;
      if (receipt.type !== 'store_purchase' || String(receipt.user) !== userId ||
          receipt.operationFingerprint !== fingerprint) throw new ConflictException('Store request ID already used');
      const inventory = await this.inventoryModel.findOne({ user: owner, grantId: operationId,
        transactionId: operationId, itemId }).session(session);
      if (!inventory) throw new ConflictException('Missing inventory record. Contact support.');
      return { receipt, inventory, replayed: true };
    };

    const commit = () => this.transactionModel.db.transaction(async session => {
      const prior = await replay(session);
      if (prior) return prior;
      const legacyId = createHash('sha256').update('store-gift:' + userId + ':' + requestId).digest('hex').slice(0, 24);
      if (await this.transactionModel.exists({ _id: legacyId, user: userId, source: 'gift' }).session(session)) {
        throw new ConflictException('Gift already processed. Check your wallet receipt.');
      }
      await this.migrateLegacyInventory(owner, session);
      if (await hasPendingOwnership(this.inventoryModel, owner, itemId, session)) {
        throw new ConflictException('Ownership is pending review. No charge was made.');
      }
      // Conflict with concurrent catalogue edits before debiting either account.
      const product = await this.storeItemModel.findOneAndUpdate({
        _id: itemId, isActive: true, isArchived: { $ne: true },
      }, { $inc: { __v: 1 } }, { session, timestamps: false, returnDocument: 'after' });
      if (!product) throw new NotFoundException('This item is no longer available');
      const permanent = product.isPermanent === true || product.durationDays === 0;
      this.validatePrice(product.price);
      this.validateDuration(product.durationDays, permanent);
      if (product.price !== expectedPrice || product.name !== expectedName || product.type !== expectedType ||
          product.durationDays !== expectedDurationDays || permanent !== expectedPermanent) {
        throw new ConflictException('Item details changed. Refresh and confirm again.');
      }

      const users = this.storeItemModel.db.model<User>(User.name);
      const available = { isDeleted: { $ne: true }, isBanned: { $ne: true } };
      // Write both accounts so a competing block or grant forces a fresh snapshot.
      const recipient = gift ? await users.findOneAndUpdate({
        _id: owner, ...available, blockedUserIds: { $ne: userId },
      }, { $inc: { storeGiftVersion: 1 } }, { session, returnDocument: 'after', timestamps: false })
        .select('username displayName') : null;
      if (gift && (!recipient || await users.exists({ _id: userId, blockedUserIds: owner }).session(session))) {
        throw new ForbiddenException('This recipient is unavailable');
      }
      const now = new Date();
      await this.inventoryModel.updateMany({ user: owner, itemId, status: 'active', isPermanent: { $ne: true }, expiresAt: { $lte: now } },
        { $set: { status: 'expired' } }, { session });
      const owned = await this.inventoryModel.find({ user: owner, itemId, status: 'active',
        $or: [{ isPermanent: true }, { expiresAt: { $gt: now } }],
      }).select('isPermanent expiresAt').session(session);
      let start = now.getTime();
      if (kind === 'renewal') {
        if (permanent || owned.some(row => row.isPermanent || !row.expiresAt)) {
          throw new ConflictException('Permanent items cannot be renewed');
        }
        const expiry = owned.reduce((latest, row) => Math.max(latest, row.expiresAt?.getTime() ?? 0), 0);
        if (expiry !== expectedExpiry || expiry > start + 7 * 86400000) {
          throw new ConflictException('Renewal period changed. Refresh your inventory.');
        }
        if (!expiry && !await this.inventoryModel.exists({ user: owner, itemId, isPermanent: { $ne: true },
          status: { $in: ['expired', 'active'] }, expiresAt: { $ne: null, $lte: now },
        }).session(session)) throw new ConflictException('No previous ownership to renew');
        start = Math.max(start, expiry);
        if (owned.length) await this.inventoryModel.updateMany({ _id: { $in: owned.map(row => row._id) } },
          { $set: { status: 'superseded' } }, { session });
      } else if (owned.length) {
        throw new ConflictException(gift ? 'Recipient already owns this item' : 'You already own this item');
      }

      const buyer = await users.findOneAndUpdate({
        _id: userId, ...available, ...(gift ? { blockedUserIds: { $ne: owner } } : {}),
        coins: { $gte: product.price, $lte: Number.MAX_SAFE_INTEGER },
      }, { $inc: { coins: -product.price } }, { session, returnDocument: 'before' }).select('coins diamonds +funding');
      if (!buyer || !Number.isSafeInteger(buyer.coins)) throw new ForbiddenException('Insufficient coins or account unavailable');
      const state = funding(buyer);
      const coinSources = spendCoins(state, product.price);
      await saveFunding(users.db, session, buyer, state, -product.price);
      const inventory = await new this.inventoryModel({
        user: owner, storeItem: product._id, itemId, name: product.name, type: product.type,
        imageUrl: product.imageUrl, animationUrl: product.animationUrl, durationDays: product.durationDays,
        isPermanent: permanent, unlockedAt: now, expiresAt: permanent ? null : new Date(start + product.durationDays * 86400000),
        source: gift ? 'gift' : 'purchase', grantId: operationId, transactionId: operationId, status: 'active',
      }).save({ session });
      const receipt = await new this.transactionModel({
        _id: operationId, operationId, coinSources, requestId, operationFingerprint: fingerprint, user: userId,
        type: 'store_purchase', source: kind, referenceId: itemId, giftId: itemId,
        ...(gift ? { senderId: userId, recipientId: owner } : {}),
        giftName: product.name, currency: 'coins', amount: -product.price, unitPrice: product.price,
        quantity: 1, totalCoins: product.price, balanceBefore: buyer.coins, balanceAfter: buyer.coins - product.price,
        status: 'completed', description: recipient
          ? ('Gifted ' + product.name + ' to ' + (recipient.username ? '@' + recipient.username : recipient.displayName || owner)).slice(0, 255)
          : (kind === 'renewal' ? 'Renewed ' : 'Purchased ') + product.name,
      }).save({ session });
      return { receipt, inventory, replayed: false };
    });
    const result = await commit().catch(async error => {
      const prior = await replay(null);
      if (!prior) throw error;
      return prior;
    });
    this.notifyChanges(...(gift ? [userId, owner] : [userId]));
    if (gift && !result.receipt.notificationSentAt) {
      void this.sendStoreGiftNotification(operationId).catch(error =>
        this.logger.warn('Pending store gift notification ' + operationId + ': ' + String(error)));
    }
    const { receipt, inventory, replayed } = result;
    return { receipt: { operationId, amount: receipt.amount, status: receipt.status,
      balanceBefore: receipt.balanceBefore, balanceAfter: receipt.balanceAfter },
      inventory: gift ? this.giftSummary(inventory) : inventory, replayed };
  }

  private giftSummary(item: Pick<InventoryItem, 'itemId' | 'name' | 'type' | 'durationDays' | 'isPermanent' | 'expiresAt' | 'unlockedAt'>) {
    const { itemId, name, type, durationDays, isPermanent, expiresAt, unlockedAt } = item;
    return { itemId, name, type, durationDays, isPermanent, expiresAt, unlockedAt, source: 'gift' };
  }

  @Cron('*/5 * * * *')
  async retryPendingStoreGiftNotifications() {
    const pending = this.transactionModel.find({
      type: 'store_purchase', source: 'gift', status: 'completed', notificationSentAt: { $exists: false },
    }).select('_id').sort({ createdAt: 1 }).limit(100).cursor();
    for await (const transaction of pending) {
      try {
        await this.sendStoreGiftNotification(String(transaction._id));
      } catch (error: any) {
        this.logger.error(`Could not deliver store gift notification ${transaction._id}: ${error?.message || error}`);
      }
    }
  }

  private async sendStoreGiftNotification(operationId: string, fallbackSenderName = 'Someone') {
    const transaction = await this.transactionModel.findOne({
      _id: operationId, type: 'store_purchase', source: 'gift', status: 'completed',
      notificationSentAt: { $exists: false },
    }).exec();
    if (!transaction?.recipientId) return;
    const recipientId = String(transaction.recipientId);
    const inventory = await this.inventoryModel.findOne({ user: recipientId, transactionId: operationId })
      .select('_id itemId name').lean();
    if (!inventory) throw new ConflictException('Gift inventory record is missing; notification was not sent');
    const sender = transaction.senderId ? await this.usersService.findById(transaction.senderId) : null;
    const senderName = sender?.displayName || sender?.username || fallbackSenderName;
    await this.notificationsService.createAndSendOnce({
      recipientId,
      senderId: transaction.senderId,
      type: NotificationType.STORE_ITEM_GIFTED,
      title: 'You received a store item',
      message: `${senderName} sent you ${transaction.giftName || inventory.name}. It is now in My items.`,
      data: {
        action: 'open_store_gift', itemName: transaction.giftName || inventory.name,
        itemId: String(transaction.referenceId || inventory.itemId),
        inventoryItemId: String(inventory._id),
      },
    }, `store-gift-notice:${operationId}`);
    await this.transactionModel.updateOne({ _id: operationId, notificationSentAt: { $exists: false } }, {
      $set: { notificationSentAt: new Date() },
    });
  }

  async purchaseReceipt(userId: string, requestId: string) {
    const operationId = this.operationId(userId, requestId);
    const legacyGift = createHash('sha256').update('store-gift:' + userId + ':' + requestId).digest('hex').slice(0, 24);
    const transaction = await this.transactionModel.findOne({
      _id: { $in: [operationId, legacyGift] }, user: userId, requestId, type: 'store_purchase',
    }).select('-operationFingerprint -adminId -notificationSentAt').lean();
    if (!transaction) return { receipt: null, inventory: null };
    const gift = transaction.source === 'gift';
    const inventory = await this.inventoryModel.findOne({
      user: gift ? transaction.recipientId : userId, grantId: transaction.operationId, transactionId: transaction.operationId,
    }).lean();
    return { receipt: transaction, inventory: gift && inventory ? this.giftSummary(inventory) : inventory };
  }

  private adminOperationId(actorId: string, action: 'grant' | 'revoke' | 'resolve_legacy', requestId: string) {
    if (!Types.ObjectId.isValid(actorId) || !validRequestId(requestId)) {
      throw new BadRequestException('A valid administrative request ID is required');
    }
    return createHash('sha256').update('store-inventory:' + actorId + ':' + action + ':' + requestId).digest('hex').slice(0, 24);
  }

  private async replayAdminInventoryAction(operationId: string, fingerprint: string, session: ClientSession | null = null) {
    const action = await this.inventoryAdminActionModel.findOne({ operationId }).session(session);
    if (!action) return null;
    if (action.fingerprint !== fingerprint) throw new ConflictException('Administrative request ID already used');
    const inventory = await this.inventoryModel.findById(action.inventoryItemId).session(session);
    return { action, inventory, replayed: true };
  }

  async getAdminInventory(userId: string, page = 1, limit = 100) {
    if (!Types.ObjectId.isValid(userId) || !Number.isSafeInteger(page) || page < 1 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('Invalid inventory query');
    const users = this.storeItemModel.db.model<User>(User.name);
    await this.ensureLegacyInventoryMigrated(userId);
    await this.expireAccount(userId);
    const user = await users.findById(userId).select('_id username displayName avatarUrl isDeleted isBanned +inventoryIssues +inventory +inventoryRetryAt').lean();
    if (!user) throw new NotFoundException('User not found');
    const [data, total, actions] = await Promise.all([
      this.inventoryModel.find({ user: userId }).sort({ unlockedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.inventoryModel.countDocuments({ user: userId }),
      this.inventoryAdminActionModel.find({ userId }).select('-fingerprint').sort({ createdAt: -1 }).limit(50).lean(),
    ]);
    const pendingLegacy = (user.inventory ?? []).flatMap((row, index) => row && ['frame', 'entry_effect', 'chat_bubble'].includes(row.type) ? [{
      inventoryIndex: index, fingerprint: legacyInventoryFingerprint(row), itemId: row.itemId, name: row.name,
      type: row.type, unlockedAt: row.unlockedAt, expiresAt: row.expiresAt ?? null,
      durationDays: row.durationDays ?? null, isPermanent: row.isPermanent ?? null, source: row.source,
      transactionId: row.transactionId ?? null,
    }] : []);
    const uncertainMigratedIds = new Set(data.filter(row => row.source === 'legacy' && !row.storeItem &&
      row.grantId?.startsWith('legacy:') && row.isPermanent && !row.expiresAt && !row.durationDays).map(row => String(row._id)));
    const reviewData = data.map(row => ({ ...row, durationReviewPending: uncertainMigratedIds.has(String(row._id)) }));
    const safeUser = {
      _id: user._id, username: user.username, displayName: user.displayName,
      avatarUrl: user.avatarUrl, isDeleted: user.isDeleted, isBanned: user.isBanned,
      inventoryIssues: user.inventoryIssues,
    };
    return { user: safeUser, data: reviewData, total, actions, pendingLegacy };
  }

  async adminResolveLegacyInventory(actorId: string, dto: AdminResolveLegacyInventoryDto) {
    if (!Types.ObjectId.isValid(dto.userId) || !validRequestId(dto.requestId)) {
      throw new BadRequestException('Invalid user or request ID');
    }
    const hasRawIndex = Number.isSafeInteger(dto.inventoryIndex);
    const hasMigratedId = !!dto.inventoryItemId;
    if (hasRawIndex === hasMigratedId || (hasRawIndex && !dto.fingerprint)) {
      throw new BadRequestException('Choose exactly one pending legacy record');
    }
    const permanent = dto.isPermanent === true;
    this.validateDuration(dto.durationDays, permanent);
    const reason = dto.reason.trim();
    if (!reason) throw new BadRequestException('A reason is required');
    const mode = hasRawIndex ? 'legacy_row' : 'legacy_duration';
    const operationId = this.adminOperationId(actorId, 'resolve_legacy', dto.requestId);
    const fingerprint = JSON.stringify([mode, dto.userId, dto.inventoryIndex ?? null, dto.inventoryItemId ?? null,
      dto.fingerprint ?? null, dto.storeItemId ?? null, dto.unlockedAt ?? null, permanent, dto.durationDays, reason]);
    try {
      const result = await this.inventoryModel.db.transaction(async session => {
        const duplicate = await this.replayAdminInventoryAction(operationId, fingerprint, session);
        if (duplicate) return duplicate;
        const users = this.inventoryModel.db.model<User>(User.name);
        const user = await users.findOneAndUpdate({ _id: dto.userId, isDeleted: { $ne: true }, isBanned: { $ne: true } },
          { $inc: { storeGiftVersion: 1 } }, { session, timestamps: false }).select('_id +inventory +inventoryVersion +inventoryRetryAt');
        if (!user) throw new NotFoundException('Active user not found');
        const now = new Date();
        let inventory: InventoryItem | null;
        let selectedProduct: StoreItem | null = null;

        if (hasRawIndex) {
          const legacy = user.inventory?.[dto.inventoryIndex!];
          if (!legacy || !['frame', 'entry_effect', 'chat_bubble'].includes(legacy.type) ||
              legacyInventoryFingerprint(legacy) !== dto.fingerprint) {
            throw new ConflictException('Legacy record changed. Refresh inventory before resolving it.');
          }
          if (dto.storeItemId) {
            selectedProduct = await this.storeItemModel.findById(dto.storeItemId).session(session);
            if (!selectedProduct) throw new NotFoundException('Store item not found');
            if (selectedProduct.type !== legacy.type) throw new BadRequestException('The selected item type does not match the legacy record');
          }
          const unlockedAt = dto.unlockedAt ? new Date(dto.unlockedAt) : new Date(NaN);
          if (!Number.isFinite(unlockedAt.getTime()) || unlockedAt > now) throw new BadRequestException('Choose a valid acquisition date');
          const itemId = selectedProduct ? String(selectedProduct._id) : String(legacy.itemId ?? '').trim();
          const itemName = typeof legacy.name === 'string' && legacy.name.trim() ? legacy.name.trim() : selectedProduct?.name;
          if (!itemId || !itemName || itemName.length > 100) throw new BadRequestException('The original record needs a valid item ID and name');
          const transactionId = legacy.transactionId ? String(legacy.transactionId) : null;
          const possibleDuplicate = await this.inventoryModel.exists({ user: dto.userId, itemId,
            ...(transactionId ? { transactionId } : { unlockedAt }),
          }).session(session);
          if (possibleDuplicate) throw new ConflictException('A matching ownership record already exists; review it before resolving this legacy row.');
          const expiresAt = permanent ? null : new Date(unlockedAt.getTime() + dto.durationDays * 86400000);
          inventory = await new this.inventoryModel({
            user: user._id, storeItem: selectedProduct?._id ?? null, itemId, name: itemName,
            type: legacy.type, imageUrl: legacy.imageUrl || selectedProduct?.imageUrl,
            animationUrl: legacy.animationUrl || selectedProduct?.animationUrl, durationDays: dto.durationDays,
            isPermanent: permanent, unlockedAt, expiresAt, source: 'legacy', grantId: operationId,
            transactionId, status: expiresAt && expiresAt <= now ? 'expired' : 'active',
          }).save({ session });
          const remaining = [...(user.inventory ?? [])];
          remaining.splice(dto.inventoryIndex!, 1);
          await users.updateOne({ _id: user._id }, { $set: { inventory: remaining, inventoryVersion: 1, inventoryRetryAt: now } }, { session, timestamps: false });
          await this.migrateLegacyInventory(dto.userId, session);
        } else {
          if (!Types.ObjectId.isValid(dto.inventoryItemId!)) throw new BadRequestException('Invalid inventory item ID');
          inventory = await this.inventoryModel.findOne({ _id: dto.inventoryItemId, user: dto.userId }).session(session);
          if (!inventory || inventory.status === 'revoked' || inventory.storeItem || !inventory.grantId?.startsWith('legacy:') ||
              !inventory.isPermanent || inventory.expiresAt || inventory.durationDays) {
            throw new ConflictException('This migrated ownership is not awaiting duration review. Refresh the inventory.');
          }
          if (dto.storeItemId) {
            selectedProduct = await this.storeItemModel.findById(dto.storeItemId).session(session);
            if (!selectedProduct) throw new NotFoundException('Store item not found');
            if (selectedProduct.type !== inventory.type || String(selectedProduct._id) !== inventory.itemId) {
              throw new BadRequestException('The selected item must match the original ownership record');
            }
            inventory.storeItem = selectedProduct._id;
          }
          const expiresAt = permanent ? null : new Date(inventory.unlockedAt.getTime() + dto.durationDays * 86400000);
          inventory.isPermanent = permanent;
          inventory.durationDays = dto.durationDays;
          inventory.expiresAt = expiresAt;
          inventory.status = expiresAt && expiresAt <= now ? 'expired' : 'active';
          inventory.grantId = 'legacy-reviewed:' + operationId;
          await inventory.save({ session });
          await users.updateOne({ _id: user._id }, { $set: { inventoryVersion: 1, inventoryRetryAt: now } }, { session, timestamps: false });
          await this.migrateLegacyInventory(dto.userId, session);
        }

        const action = await new this.inventoryAdminActionModel({
          operationId, requestId: dto.requestId, actorId, userId: user._id,
          storeItemId: String(selectedProduct?._id ?? inventory.storeItem ?? inventory.itemId),
          inventoryItemId: inventory._id, action: 'resolve_legacy', reason, fingerprint,
        }).save({ session });
        return { action, inventory, replayed: false };
      });
      this.notifyChanges(dto.userId.toLowerCase());
      return result;
    } catch (error) {
      const duplicate = await this.replayAdminInventoryAction(operationId, fingerprint);
      if (duplicate) return duplicate;
      throw error;
    }
  }

  async adminGrantInventory(actorId: string, dto: AdminGrantInventoryDto) {
    if (!Types.ObjectId.isValid(dto.userId) || !Types.ObjectId.isValid(dto.storeItemId)) {
      throw new BadRequestException('Invalid user or store item ID');
    }
    const reason = dto.reason.trim();
    if (!reason) throw new BadRequestException('A reason is required');
    const operationId = this.adminOperationId(actorId, 'grant', dto.requestId);
    const fingerprint = JSON.stringify(['grant', dto.userId, dto.storeItemId, reason]);
    try {
      const result = await this.inventoryModel.db.transaction(async session => {
        const duplicate = await this.replayAdminInventoryAction(operationId, fingerprint, session);
        if (duplicate) return duplicate;
        await this.migrateLegacyInventory(dto.userId, session);
        const users = this.inventoryModel.db.model<User>(User.name);
        const user = await users.findOneAndUpdate({ _id: dto.userId, isDeleted: { $ne: true }, isBanned: { $ne: true } },
          { $inc: { storeGiftVersion: 1 } }, { session, timestamps: false }).select('_id');
        if (!user) throw new NotFoundException('Active user not found');
        const product = await this.storeItemModel.findOne({ _id: dto.storeItemId, isArchived: { $ne: true } }).session(session);
        if (!product) throw new NotFoundException('Store item not found or archived');
        const permanent = product.isPermanent === true || product.durationDays === 0;
        this.validateDuration(product.durationDays, permanent);
        const unlockedAt = new Date();
        if (await hasPendingOwnership(this.inventoryModel, dto.userId, String(product._id), session)) {
          throw new ConflictException('ملكية العنصر قيد المراجعة');
        }
        const term = await grantTerm(this.inventoryModel, dto.userId, String(product._id), permanent, product.durationDays, unlockedAt, session);
        if (!term) throw new ConflictException('المستخدم يمتلك هذا العنصر بشكل دائم');
        const { expiresAt } = term;
        const inventory = await new this.inventoryModel({
          user: user._id, storeItem: product._id, itemId: String(product._id), name: product.name, type: product.type,
          imageUrl: product.imageUrl, animationUrl: product.animationUrl, durationDays: product.durationDays,
          isPermanent: permanent, unlockedAt, expiresAt, source: 'admin_grant', grantId: operationId,
          transactionId: operationId, status: 'active',
        }).save({ session });
        const action = await new this.inventoryAdminActionModel({
          operationId, requestId: dto.requestId, actorId, userId: user._id, storeItemId: String(product._id),
          inventoryItemId: inventory._id, action: 'grant', reason, fingerprint,
        }).save({ session });
        return { action, inventory, replayed: false };
      });
      this.notifyChanges(dto.userId.toLowerCase());
      return result;
    } catch (error) {
      const duplicate = await this.replayAdminInventoryAction(operationId, fingerprint);
      if (duplicate) return duplicate;
      throw error;
    }
  }

  async adminRevokeInventory(actorId: string, inventoryItemId: string, dto: AdminRevokeInventoryDto) {
    if (!Types.ObjectId.isValid(inventoryItemId) || !Types.ObjectId.isValid(dto.userId)) {
      throw new BadRequestException('Invalid inventory or user ID');
    }
    const reason = dto.reason.trim();
    if (!reason) throw new BadRequestException('A reason is required');
    const operationId = this.adminOperationId(actorId, 'revoke', dto.requestId);
    const fingerprint = JSON.stringify(['revoke', dto.userId, inventoryItemId, reason]);
    try {
      const result = await this.inventoryModel.db.transaction(async session => {
        const duplicate = await this.replayAdminInventoryAction(operationId, fingerprint, session);
        if (duplicate) return duplicate;
        await this.migrateLegacyInventory(dto.userId, session);
        const inventory = await this.inventoryModel.findOne({ _id: inventoryItemId, user: dto.userId }).session(session);
        if (!inventory) throw new NotFoundException('Inventory item not found');
        if (inventory.status !== 'active' || (!inventory.isPermanent && (!inventory.expiresAt || inventory.expiresAt <= new Date()))) throw new ConflictException('Inventory item is no longer active');
        inventory.status = 'revoked';
        await inventory.save({ session });
        const users = this.inventoryModel.db.model<User>(User.name);
        await users.updateOne({ _id: dto.userId }, { $inc: { storeGiftVersion: 1 } }, { session, timestamps: false });
        await reconcileOwnership(this.inventoryModel, dto.userId, session, inventory.itemId, true);
        const activeAlternative = await this.inventoryModel.exists({
          user: dto.userId, itemId: inventory.itemId, status: 'active',
          $or: [{ isPermanent: true }, { expiresAt: { $gt: new Date() } }],
        }).session(session);
        const field = ({ frame: 'activeFrame', entry_effect: 'activeEntryEffect', chat_bubble: 'activeChatBubble' } as Record<string, string>)[inventory.type];
        if (field && !activeAlternative) await users.updateOne({ _id: dto.userId, [field]: inventory.itemId }, { $set: { [field]: null } }, { session });
        const action = await new this.inventoryAdminActionModel({
          operationId, requestId: dto.requestId, actorId, userId: dto.userId,
          storeItemId: String(inventory.storeItem ?? inventory.itemId), inventoryItemId: inventory._id,
          action: 'revoke', reason, fingerprint,
        }).save({ session });
        return { action, inventory, replayed: false };
      });
      this.notifyChanges(dto.userId.toLowerCase());
      return result;
    } catch (error) {
      const duplicate = await this.replayAdminInventoryAction(operationId, fingerprint);
      if (duplicate) return duplicate;
      throw error;
    }
  }

  private async expireAccount(userId: string) {
    const changed = await this.inventoryModel.db.transaction(async session => {
      const now = new Date();
      const result = await this.inventoryModel.updateMany({
        user: userId, status: 'active', isPermanent: { $ne: true }, expiresAt: { $ne: null, $lte: now },
      }, { $set: { status: 'expired' } }, { session });
      const users = this.inventoryModel.db.model<User>(User.name);
      const user = await users.findById(userId).select('activeFrame activeEntryEffect activeChatBubble').session(session);
      if (!user) return !!result.modifiedCount;
      const clear: Record<string, null> = {};
      for (const field of ['activeFrame', 'activeEntryEffect', 'activeChatBubble'] as const) {
        const itemId = user[field];
        if (itemId && !await this.inventoryModel.exists({ user: userId, itemId, status: 'active',
          $or: [{ isPermanent: true }, { expiresAt: { $gt: now } }],
        }).session(session)) clear[field] = null;
      }
      if (Object.keys(clear).length) await users.updateOne({ _id: userId }, { $set: clear }, { session });
      return !!result.modifiedCount || !!Object.keys(clear).length;
    });
    if (changed) this.notifyChanges(userId);
  }

  async getInventory(userId: string) {
    if (!Types.ObjectId.isValid(userId)) throw new BadRequestException('Invalid user ID');
    await this.ensureLegacyInventoryMigrated(userId);
    await this.expireAccount(userId);
    // Keep one current or last expired term per product. Receipts retain all records.
    return currentInventory(this.inventoryModel, userId);
  }

  private expiring = false;
  @Cron('* * * * *')
  async expireInventory() {
    if (this.expiring) return;
    this.expiring = true;
    try {
      const accounts = this.inventoryModel.aggregate([
        { $match: { status: 'active', isPermanent: { $ne: true }, expiresAt: { $ne: null, $lte: new Date() } } },
        { $group: { _id: '$user' } },
      ]).allowDiskUse(true).cursor({ batchSize: 100 });
      for await (const account of accounts) {
        try { await this.expireAccount(String(account._id)); }
        catch (error) { this.logger.error('Inventory cleanup failed for ' + account._id + ': ' + String(error)); }
      }
    } finally { this.expiring = false; }
  }

  @Cron('*/15 * * * *')
  async notifyExpiringInventory() {
    const day = 86400000;
    const now = Date.now();
    const candidates = this.inventoryModel.find({ status: 'active', isPermanent: { $ne: true },
      expiresAt: { $gt: new Date(now), $lte: new Date(now + 7 * day) },
    }).select('user itemId name expiresAt notifiedExpirationDays').sort({ expiresAt: 1 }).cursor();
    for await (const item of candidates) {
      try {
        const expiry = item.expiresAt;
        if (!expiry || !Types.ObjectId.isValid(item.itemId)) continue;
        const remaining = Math.ceil((expiry.getTime() - Date.now()) / day);
        if (remaining < 1) continue;
        const milestone = remaining <= 1 ? 1 : remaining <= 3 ? 3 : 7;
        if (item.notifiedExpirationDays?.includes(milestone)) continue;
        if (!await this.storeItemModel.exists({ _id: item.itemId, isActive: true, isArchived: { $ne: true },
          isPermanent: { $ne: true }, durationDays: { $gt: 0 } })) continue;
        if (await this.inventoryModel.exists({ user: item.user, itemId: item.itemId, status: 'active',
          $or: [{ isPermanent: true }, { expiresAt: { $gt: expiry } }, { expiresAt: expiry, _id: { $gt: item._id } }],
        })) continue;
        const filter = { _id: item._id, expiresAt: expiry, status: 'active', notifiedExpirationDays: { $ne: milestone } };
        if (!await this.inventoryModel.exists(filter)) continue;
        // A crash before marking can retry safely using the original notification key.
        await this.notificationsService.createAndSendOnce({
          recipientId: String(item.user), type: NotificationType.STORE_ITEM_EXPIRING,
          title: 'Store item expiring soon',
          message: item.name + ' expires in ' + remaining + (remaining === 1 ? ' day.' : ' days.') + ' Renew it from My items.',
          data: { action: 'renew_store_item', itemName: item.name, itemId: item.itemId, inventoryItemId: String(item._id),
            expiresAt: expiry.toISOString(), daysRemaining: remaining },
        }, 'store-expiry:' + item._id + ':' + expiry.getTime() + ':' + milestone);
        await this.inventoryModel.updateOne(filter, { $addToSet: { notifiedExpirationDays: milestone } });
      } catch (error) { this.logger.error('Inventory reminder failed for ' + item._id + ': ' + String(error)); }
    }
  }


  async equipItem(userId: string, itemId: string) {
    if (!Types.ObjectId.isValid(userId) || !Types.ObjectId.isValid(itemId)) throw new BadRequestException('Invalid item or user ID');
    const result = await this.inventoryModel.db.transaction(async session => {
      await this.migrateLegacyInventory(userId, session);
      const now = new Date();
      const owned = await this.inventoryModel.findOne({ user: userId, itemId, status: 'active',
        $or: [{ isPermanent: true }, { expiresAt: { $gt: now } }] })
        .sort({ expiresAt: -1 }).session(session);
      if (!owned) throw new ForbiddenException('You do not own an active copy of this item');
      const fields: Record<string, string> = { frame: 'activeFrame', entry_effect: 'activeEntryEffect', chat_bubble: 'activeChatBubble' };
      const field = fields[owned.type];
      if (!field) throw new BadRequestException('Unknown store item type');
      const userModel = this.storeItemModel.db.model<User>(User.name);
      const user = await userModel.findOneAndUpdate({ _id: userId, isDeleted: { $ne: true } },
        { $set: { [field]: itemId } }, { session, returnDocument: 'after' });
      if (!user) throw new ConflictException('Account unavailable. Refresh the inventory.');
      return { success: true, equipped: owned.type, itemId, [field]: itemId, user };
    });
    this.notifyChanges(userId);
    (result.user as any).inventory = await this.usersService.getInventorySnapshot(userId);
    return result;
  }

  async unequipItem(userId: string, type: 'frame' | 'entry_effect' | 'chat_bubble') {
    const fields: Record<string, string> = { frame: 'activeFrame', entry_effect: 'activeEntryEffect', chat_bubble: 'activeChatBubble' };
    const field = fields[type];
    if (!field) throw new BadRequestException('Unknown store item type');
    const user = await this.storeItemModel.db.model<User>(User.name).findByIdAndUpdate(userId, { $set: { [field]: null } }, { returnDocument: 'after' });
    if (!user) throw new NotFoundException('User not found');
    this.notifyChanges(userId);
    return { success: true, unequipped: type };
  }

  async update(id: string, dto: UpdateStoreItemDto, imageUrl?: string, animationUrl?: string) {
    const item = await this.findById(id);
    const permanent = dto.isPermanent ?? item.isPermanent === true;
    const duration = dto.durationDays ?? item.durationDays;
    this.validateDuration(permanent ? 0 : duration, permanent);
    if (dto.name !== undefined) item.name = dto.name;
    if (dto.description !== undefined) item.description = dto.description;
    if (dto.price !== undefined) {
      this.validatePrice(dto.price);
      item.price = dto.price;
    }
    item.isPermanent = permanent;
    item.durationDays = permanent ? 0 : duration;
    if (dto.categoryId !== undefined) {
      await this.validateCategory(dto.categoryId);
      item.categoryId = dto.categoryId;
    }
    if (dto.type !== undefined) item.type = dto.type;
    if (dto.isActive !== undefined) item.isActive = dto.isActive;
    if (imageUrl !== undefined) item.imageUrl = imageUrl;
    if (animationUrl !== undefined) item.animationUrl = animationUrl;
    else if (dto.animationUrl !== undefined) item.animationUrl = dto.animationUrl;
    return item.save();
  }

  async remove(id: string) {
    const item = await this.findById(id);
    const users = this.storeItemModel.db.model<User>(User.name);
    if (await this.inventoryModel.exists({ itemId: String(item._id) }) ||
        await users.exists({ 'inventory.itemId': String(item._id) }) ||
        await this.transactionModel.exists({ type: 'store_purchase', referenceId: String(item._id) })) {
      item.isActive = false;
      item.isArchived = true;
      await item.save();
      return;
    }
    // A checkout increments the version, including the first sale of this item.
    const removed = await this.storeItemModel.deleteOne({ _id: item._id, __v: item.__v ?? null });
    if (!removed.deletedCount) throw new ConflictException('Product changed. Refresh before deleting.');
  }
}
