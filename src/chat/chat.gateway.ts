import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
  WsException,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { HttpException, UseGuards, UseInterceptors, Logger } from '@nestjs/common';
import { WsJwtGuard } from './guards/ws-jwt.guard';
import { ChatService } from './chat.service';
import { BroadcastsService } from '../broadcasts/broadcasts.service';
import { JwtService } from '@nestjs/jwt';
import { UsersService } from '../users/users.service';
import { ConversationsService } from './conversations.service';
import { FirebaseService } from '../firebase/firebase.service';
import { ConfigService } from '@nestjs/config';
import { VoiceRoomsService } from '../voice-rooms/voice-rooms.service';
import { comparePkContributions, TransactionsService } from '../transactions/transactions.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/schemas/notification.schema';
import { errorText } from '../i18n/error-text';
import { readLanguage } from '../i18n/language';
import { messagePreview } from '../i18n/notification-text';
import { SocketLanguageInterceptor } from '../i18n/socket-language.interceptor';
import { Types } from 'mongoose';
import { randomUUID } from 'crypto';

@UseInterceptors(SocketLanguageInterceptor)
@WebSocketGateway({ cors: { origin: '*' } })
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(ChatGateway.name);

  private emitError(client: Socket, message: string) {
    client.emit('error', errorText(message, readLanguage(client.handshake.auth?.language)));
  }

  // Keep track of rate limits: socketId -> lastMessageTimestamp
  private rateLimits = new Map<string, number>();

  // Maps socketId -> { broadcastId, userId }
  private broadcasterSockets = new Map<
    string,
    { broadcastId: string; userId: string }
  >();

  // Maps broadcastId -> active disconnect timer reference
  private disconnectTimers = new Map<string, NodeJS.Timeout>();

  // Voice rooms tracking
  private voiceHostSockets = new Map<
    string,
    { roomId: string; userId: string }
  >();
  private voiceDisconnectTimers = new Map<string, NodeJS.Timeout>();
  // roomId -> Map<userId, { user: any; totalCoins: number }>
  private voiceRoomLeaderboards = new Map<
    string,
    Map<string, { user: any; totalCoins: number }>
  >();

  // Maps userId -> socketId for direct real-time events (calls, DMs)
  private userSockets = new Map<string, string>();

  constructor(
    private readonly chatService: ChatService,
    private readonly broadcastsService: BroadcastsService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
    private readonly conversationsService: ConversationsService,
    private readonly firebaseService: FirebaseService,
    private readonly voiceRoomsService: VoiceRoomsService,
    private readonly transactionsService: TransactionsService,
    private readonly notificationsService: NotificationsService,
  ) {
    this.transactionsService.onWalletChange = (ids, gift) => {
      this.notifyWallets(...ids);
      if (!gift) return;
      const roomId = gift.referenceId;
      if (gift.source === 'dm') {
        for (const id of ids) this.server?.to('user-' + id).emit('giftRefunded', { conversationId: roomId });
      } else if (gift.source === 'voice') {
        const board = this.voiceRoomLeaderboards.get(roomId);
        const entry = board?.get(String(gift.senderId));
        if (entry) {
          entry.totalCoins -= gift.totalCoins ?? 0;
          if (entry.totalCoins <= 0) board?.delete(String(gift.senderId));
        }
        if (gift.pkId) void this.broadcastVoicePkState(roomId).catch(error => this.logger.warn(error.message));
      } else if (gift.source === 'broadcast' && gift.pkId) {
        const [a, b, start] = gift.pkId.split(':');
        void this.broadcastsService.findById(roomId).then(live => {
          const pk = live?.pk;
          if (!pk || pk.status !== 'active' || pk.startedAt?.getTime() !== Number(start)) return;
          const top = (side: string) => (pk.topGifters ?? []).filter(g => g.side === side)
            .sort(comparePkContributions).slice(0, 3);
          for (const id of [a, b]) {
            this.server?.to(id).emit('pkScoreUpdated', {
              battleId: pk.battleId?.toString(), revision: pk.revision, serverTime: new Date(),
              scores: pk.scores, side: pk.pkRole, addedScore: -(gift.totalCoins ?? 0),
            });
            this.server?.to(id).emit('pkTopGiftersUpdated', {
              battleId: pk.battleId?.toString(), revision: pk.revision, serverTime: new Date(),
              hostA: top('hostA'), hostB: top('hostB'),
            });
          }
        }).catch(error => this.logger.warn(error.message));
      }
    };
    this.conversationsService.onConversationRead = (conversationId, readerId) => {
      this.server?.to(`conv-${conversationId}`).emit('conversationRead', { conversationId, readerId });
    };
    this.broadcastsService.onZombieCleanup = (broadcastIds) => {
      broadcastIds.forEach((id) => {
        this.server?.to(id).emit('broadcastEnded', { reason: 'timeout' });
      });
    };
    this.broadcastsService.onPkInvitationClosed = (closed) => this.emitPkInvitationClosed(closed);

    this.broadcastsService.onBroadcastEnded = (
      broadcastId,
      reason,
      broadcasterId,
    ) => {
      if (this.disconnectTimers.has(broadcastId)) {
        clearTimeout(this.disconnectTimers.get(broadcastId));
        this.disconnectTimers.delete(broadcastId);
      }

      this.logger.log(
        `Emitting broadcastEnded for ${broadcastId} (reason: ${reason})`,
      );

      // 1. Emit to all room participants (viewers & host)
      this.server?.to(broadcastId).emit('broadcastEnded', {
        broadcastId,
        reason: reason || 'ended',
      });

      // 2. Also directly inform the broadcaster socket if connected
      if (broadcasterId) {
        const broadcasterSocketId = this.userSockets.get(broadcasterId);
        if (broadcasterSocketId) {
          this.server?.to(broadcasterSocketId).emit('broadcastEnded', {
            broadcastId,
            reason: reason || 'ended',
          });
        }
      }
    };

    // PK Battle Global Callback: emits pkEnded to both broadcast rooms
    this.broadcastsService.onPkEnded = (endResult, creditedUsers) => {
      this.notifyWallets(...creditedUsers);
      if (endResult) {
        this.server?.to(endResult.broadcastIdA).emit('pkEnded', endResult);
        this.server?.to(endResult.broadcastIdB).emit('pkEnded', endResult);
      }
    };
    this.broadcastsService.onPkRewardsPaid = (battle, creditedUsers) => {
      this.notifyWallets(...creditedUsers);
      if (battle.battleId && battle.broadcastIdA && battle.broadcastIdB) {
        const status = { battleId: battle.battleId, rewardStatus: 'paid' };
        this.server?.to(battle.broadcastIdA).emit('pkRewardStatus', status);
        this.server?.to(battle.broadcastIdB).emit('pkRewardStatus', status);
      }
    };

    // Voice Room Callbacks
    this.voiceRoomsService.onZombieCleanup = (roomIds) => {
      roomIds.forEach((id) => {
        this.server?.to(`voice-${id}`).emit('voiceRoomEnded', {
          roomId: id,
          reason: 'timeout',
        });
      });
    };

    this.voiceRoomsService.onVoiceRoomEnded = (roomId, reason, hostId) => {
      if (this.voiceDisconnectTimers.has(roomId)) {
        clearTimeout(this.voiceDisconnectTimers.get(roomId));
        this.voiceDisconnectTimers.delete(roomId);
      }
      this.logger.log(`Emitting voiceRoomEnded for ${roomId} (${reason})`);
      this.server?.to(`voice-${roomId}`).emit('voiceRoomEnded', {
        roomId,
        reason: reason || 'ended',
      });
      if (hostId) {
        const hostSocketId = this.userSockets.get(hostId);
        if (hostSocketId) {
          this.server?.to(hostSocketId).emit('voiceRoomEnded', {
            roomId,
            reason: reason || 'ended',
          });
        }
      }
      this.voiceRoomLeaderboards.delete(roomId);
    };

    this.voiceRoomsService.onSeatsUpdated = (roomId, seats) => {
      void this.broadcastVoicePkState(roomId).catch(error => this.logger.warn(error.message));
      this.server?.to(`voice-${roomId}`).emit('seatsUpdated', {
        roomId,
        seats,
      });
    };

    this.voiceRoomsService.onRoomSettingsUpdated = (roomId, settings) => {
      this.server?.to(`voice-${roomId}`).emit('voiceRoomSettingsUpdated', { roomId, settings });
    };
    this.voiceRoomsService.onRoomMusicUpdated = (roomId, music, musicRevision) => {
      this.server?.to(`voice-${roomId}`).emit('voiceRoomMusicUpdated', { roomId, music, musicRevision });
    };
    this.voiceRoomsService.onRoomModeratorsUpdated = (roomId, moderators) => {
      this.server?.to(`voice-${roomId}`).emit('voiceRoomModeratorsUpdated', { roomId, moderators });
    };
    this.voiceRoomsService.onRoomAccessChanged = (roomId, bannedUserId) => {
      this.server?.to(`voice-${roomId}`).emit('voiceRoomSettingsUpdated', { roomId });
      void (async () => {
        const sockets = await this.server.in(`voice-${roomId}`).fetchSockets();
        for (const socket of sockets) {
          const userId = socket.data.user?.userId;
          if (!userId) continue;
          if (bannedUserId && userId !== bannedUserId) continue;
          try { await this.voiceRoomsService.assertCanEnter(roomId, userId); }
          catch {
            socket.emit('voiceRoomAccessRevoked', { roomId });
            socket.leave(`voice-${roomId}`);
          }
        }
        this.updateVoiceRoomViewerCount(roomId);
      })().catch(error => this.logger.warn(`Room access refresh failed: ${error.message}`));
    };
    this.voiceRoomsService.onRoomPkUpdated = (pk) => {
      const payload = this.toVoiceRoomPkPayload(pk);
      for (const roomId of [payload.roomA?._id, payload.roomB?._id]) {
        if (roomId) this.server?.to(`voice-${roomId}`).emit('voiceRoomPkUpdated', payload);
      }
    };
    this.voiceRoomsService.onRoomPkInvitation = (pk) => {
      const payload = this.toVoiceRoomPkPayload(pk);
      const roomId = payload.roomB?._id;
      if (roomId) this.server?.to(`voice-${roomId}`).emit('voiceRoomPkInviteReceived', payload);
      const hostId = payload.hostB?._id;
      const socketId = hostId ? this.userSockets.get(hostId) : undefined;
      if (socketId) this.server?.to(socketId).emit('voiceRoomPkInviteReceived', payload);
    };

    // Realtime Notifications Callback Hooks
    this.notificationsService.onNotificationCreated = (notification) => {
      const recipientId =
        notification.recipient?._id?.toString() ||
        notification.recipient?.toString();
      if (recipientId) {
        // Emitting to the room 'user-${recipientId}' ensures delivery to all of the user's active devices without duplicates
        this.server?.to(`user-${recipientId}`).emit('newNotification', notification);
      }
    };

    this.notificationsService.onFinancialStateChanged = (event) => {
      try {
        this.server?.to(`user-${event.userId}`).emit('financialStateChanged', event);
        if (event.refreshWallet) this.notifyWallets(event.userId);
      } catch (error: any) {
        this.logger.warn('Financial socket update failed: ' + error.message);
      }
    };

    this.notificationsService.onAdminBroadcast = (broadcast) => {
      this.server?.emit('adminBroadcast', broadcast);
    };

    this.notificationsService.onAdminAlert = (alert) => {
      this.server?.to('admin_room').emit('newAdminAlert', alert);
    };
  }

  async handleConnection(client: Socket) {
    try {
      // Manual verification on connection to drop unauthorized sockets immediately
      const authHeader =
        client.handshake.auth?.token || client.handshake.headers?.authorization;
      if (!authHeader) {
        client.disconnect();
        return;
      }
      const token =
        authHeader.split(' ').length === 2
          ? authHeader.split(' ')[1]
          : authHeader;
      const secret = this.configService.get<string>('JWT_ACCESS_SECRET');
      const payload = this.jwtService.verify(token, { secret });
      const user = await this.usersService.findById(payload.sub);
      if (!user || user.isDeleted || user.isBanned) {
        client.disconnect();
        return;
      }
      client.data.user = {
        userId: payload.sub,
        username: user.username,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
      };
      this.userSockets.set(payload.sub, client.id);
      client.join(`user-${payload.sub}`);
      this.logger.log(`Client connected: ${client.id} (${user.username})`);
    } catch (error) {
      this.logger.error(
        `Connection failed for client ${client.id}: ${error.message}`,
      );
      client.disconnect();
    }
  }

  async handleDisconnect(client: Socket) {
    this.logger.log(`Client disconnected: ${client.id}`);
    this.rateLimits.delete(client.id);

    const disconnectedRoomId = client.data?.currentRoom as string | undefined;
    if (disconnectedRoomId) {
      client.data.currentRoom = null;
      this.updateViewerCount(disconnectedRoomId);
    }

    if (client.data?.user?.userId) {
      this.userSockets.delete(client.data.user.userId);
    }

    // Handle regular broadcaster disconnect
    const broadcasterInfo = this.broadcasterSockets.get(client.id);
    if (broadcasterInfo) {
      this.broadcasterSockets.delete(client.id);
      const { broadcastId } = broadcasterInfo;
      const TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes

      const disconnectedBroadcast = await this.broadcastsService.markDisconnected(broadcastId);
      if (!disconnectedBroadcast?.disconnectedAt) return;
      const disconnectedAt = disconnectedBroadcast.disconnectedAt;
      this.emitPkHostConnection(disconnectedBroadcast);
      this.server
        .to(broadcastId)
        .emit('broadcasterDisconnected', { timeoutMs: TIMEOUT_MS });

      let timer: NodeJS.Timeout;
      timer = setTimeout(async () => {
        if (this.disconnectTimers.get(broadcastId) !== timer) return;
        this.disconnectTimers.delete(broadcastId);
        const ended = await this.broadcastsService.endBroadcast(broadcastId, undefined, disconnectedAt);
        if (!ended) return;
        this.server
          .to(broadcastId)
          .emit('broadcastEnded', { reason: 'broadcaster_timeout' });
      }, TIMEOUT_MS);

      this.disconnectTimers.set(broadcastId, timer);
    }

    // Handle voice room host disconnect
    const voiceHostInfo = this.voiceHostSockets.get(client.id);
    if (voiceHostInfo) {
      this.voiceHostSockets.delete(client.id);
      const { roomId } = voiceHostInfo;
      const TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes

      const disconnected = await this.voiceRoomsService.markDisconnected(roomId, client.id);
      if (disconnected?.disconnectedAt) {
        const disconnectedAt = disconnected.disconnectedAt;
        void this.broadcastVoicePkState(roomId).catch(error => this.logger.warn(error.message));
        this.server.to(`voice-${roomId}`).emit('voiceHostDisconnected', { roomId, timeoutMs: TIMEOUT_MS, disconnectedAt: disconnectedAt.toISOString(), reconnectDeadline: new Date(disconnectedAt.getTime() + TIMEOUT_MS).toISOString() });
        const previousTimer = this.voiceDisconnectTimers.get(roomId);
        if (previousTimer) clearTimeout(previousTimer);
        const timer = setTimeout(async () => {
          if (this.voiceDisconnectTimers.get(roomId) !== timer) return;
          this.voiceDisconnectTimers.delete(roomId);
          try { await this.voiceRoomsService.endRoom(roomId, undefined, 'host_timeout', undefined, disconnectedAt); }
          catch (error) { this.logger.warn(`Voice room timeout failed: ${error.message}`); }
        }, TIMEOUT_MS);
        this.voiceDisconnectTimers.set(roomId, timer);
      }
    }

    // Handle voice room guest leaving seat on disconnect
    if (client.data?.currentVoiceRoom && client.data?.user?.userId) {
      const vRoomId = client.data.currentVoiceRoom;
      const vUserId = client.data.user.userId;
      this.voiceRoomsService.findById(vRoomId).then((vRoom) => {
        if (vRoom && vRoom.isLive) {
          const seat = vRoom.seats.find(
            (s) => s.userId && s.userId.toString() === vUserId,
          );
          if (seat && seat.index !== 0) {
            this.voiceRoomsService.leaveSeat(vRoomId, seat.index, vUserId);
          }
        }
      }).catch(() => {});
      this.updateVoiceRoomViewerCount(vRoomId);
    }
  }

  @SubscribeMessage('joinAdminRoom')
  handleJoinAdminRoom(@ConnectedSocket() client: Socket) {
    client.join('admin_room');
    return { status: 'joined_admin_room' };
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('joinRoom')
  async handleJoinRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody('broadcastId') broadcastId: string,
  ) {
    try {
      const broadcast = await this.broadcastsService.findById(broadcastId);
      if (!broadcast) {
        throw new WsException('Broadcast not found');
      }
      if (!broadcast.isLive) {
        throw new WsException('Broadcast is ended');
      }

      client.join(broadcastId);

      // Store the current room in socket data so we know where they are
      client.data.currentRoom = broadcastId;

      const user = client.data.user;

      const broadcasterId =
        (broadcast.broadcaster as any)._id?.toString() ||
        broadcast.broadcaster.toString();
      const isBroadcaster = user.userId === broadcasterId;
      client.data.broadcastIsHost = isBroadcaster;
      client.data.broadcastUserId = user.userId;

      if (isBroadcaster) {
        this.broadcasterSockets.set(client.id, {
          broadcastId,
          userId: user.userId,
        });

        const timer = this.disconnectTimers.get(broadcastId);
        if (timer) clearTimeout(timer);
        if (timer) this.disconnectTimers.delete(broadcastId);
        if (broadcast.status === 'disconnected') {
          const resumed = await this.broadcastsService.updateStatus(broadcastId, 'live');
          if (resumed) {
            this.server.to(broadcastId).emit('broadcasterReconnected');
            this.emitPkHostConnection(resumed);
          }
        } else if (timer) {
          // startBroadcast may have restored the DB state before the host's
          // socket rejoins; the pending grace timer proves this was a reconnect.
          this.server.to(broadcastId).emit('broadcasterReconnected');
          this.emitPkHostConnection(broadcast);
        }
      }

      // Send recent messages to the newly joined client
      const recentMessages =
        await this.chatService.getRecentMessages(broadcastId);
      client.emit('recentMessages', recentMessages);

      // Fetch full user profile to get activeEntryEffect
      const fullUser = await this.usersService.findById(user.userId);

      // Create a system message (not saved to DB to save space, just emitted)
      const joinMessage = {
        _id: `sys-${Date.now()}-${client.id}`,
        sender: {
          ...user,
          levelBadgeUrl: fullUser?.levelBadgeUrl || null,
          currentLevel: fullUser?.currentLevel || 1,
          activeFrame: fullUser?.activeFrame || null,
        },
        text: `${user.displayName} joined the stream`,
        type: 'system',
        createdAt: new Date().toISOString(),
      };

      // Broadcast system message to everyone in the room EXCEPT the sender
      client.to(broadcastId).emit('newMessage', joinMessage);

      // Fire entry effect if the user has one equipped
      if (fullUser?.activeEntryEffect) {
        client.to(broadcastId).emit('userEntryEffect', {
          user: {
            _id: user.userId,
            displayName: user.displayName,
            avatarUrl: user.avatarUrl,
            currentLevel: fullUser.currentLevel || 1,
            levelBadgeUrl: fullUser.levelBadgeUrl || null,
          },
          entryEffectId: fullUser.activeEntryEffect,
          timestamp: new Date().toISOString(),
        });
      }

      // Update viewer count (socket.io adapter rooms)
      this.updateViewerCount(broadcastId);

      return { status: 'joined', broadcastId };
    } catch (error) {
      this.logger.error(`Join room failed: ${error.message}`);
      this.emitError(client, error.message);
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('leaveRoom')
  async handleLeaveRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody('broadcastId') broadcastId: string,
  ) {
    client.leave(broadcastId);
    if (client.data.currentRoom === broadcastId) {
      client.data.currentRoom = null;
    }
    this.updateViewerCount(broadcastId);

    // Optional: send leave system message
    const leaveMessage = {
      _id: `sys-${Date.now()}-${client.id}`,
      sender: client.data.user,
      text: `${client.data.user.displayName} left the stream`,
      type: 'system',
      createdAt: new Date().toISOString(),
    };
    this.server.to(broadcastId).emit('newMessage', leaveMessage);
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('sendMessage')
  async handleSendMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody('broadcastId') broadcastId: string,
    @MessageBody('text') text: string,
  ) {
    try {
      // 1. Rate Limiting: 1 message per second
      const now = Date.now();
      const lastMsgTime = this.rateLimits.get(client.id) || 0;
      if (now - lastMsgTime < 1000) {
        throw new WsException(
          'You are sending messages too fast. Please wait.',
        );
      }
      this.rateLimits.set(client.id, now);

      // 2. Validate Room & Broadcast Status
      const broadcast = await this.broadcastsService.findById(broadcastId);
      if (!broadcast || !broadcast.isLive) {
        throw new WsException(
          'Cannot send message: Broadcast is ended or not found',
        );
      }

      // 3. Save Message
      const user = client.data.user;
      const savedMessage = await this.chatService.saveMessage(
        broadcastId,
        user.userId,
        text,
      );

      // 4. Broadcast to Room
      this.server.to(broadcastId).emit('newMessage', savedMessage);

      return { status: 'sent' };
    } catch (error) {
      this.logger.error(`Send message failed: ${error.message}`);
      this.emitError(client, error.message);
    }
  }

  // Only signal committed changes. Each device fetches its own authenticated balances.
  private emitPkHostConnection(broadcast: any) {
    const pk = broadcast.pk;
    if (pk?.status !== 'active' || !pk.battleId || !pk.opponentBroadcastId) return;
    const broadcastId = String(broadcast._id);
    const payload = { battleId: String(pk.battleId), broadcastId, status: broadcast.status,
      reconnectDeadline: broadcast.disconnectedAt ? new Date(broadcast.disconnectedAt.getTime() + 180000).toISOString() : null };
    this.server.to(broadcastId).to(String(pk.opponentBroadcastId)).emit('pkHostConnection', payload);
  }

  private notifyWallets(...userIds: string[]) {
    for (const userId of new Set(userIds)) {
      try {
        this.server?.to('user-' + userId).emit('walletChanged', { userId });
      } catch (error) {
        this.logger.warn('Wallet notification failed: ' + error.message);
      }
    }
  }

  private giftError(error: unknown) {
    if (error instanceof HttpException && error.getStatus() < 500) {
      return { status: 'error', message: error.message };
    }
    return { status: 'unknown', message: 'Gift status pending. Retry the same gift to check.' };
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('sendGift')
  async handleSendGift(
    @ConnectedSocket() client: Socket,
    @MessageBody('broadcastId') broadcastId: string,
    @MessageBody('gift') gift: { id: string; count?: number; price?: number },
    @MessageBody('requestId') requestId: string,
    @MessageBody('expectedRecipientId') expectedRecipientId?: string,
    @MessageBody('expectedBattleId') expectedBattleId?: string | null,
    @MessageBody('expectedLegacyPkStartedAt') expectedLegacyPkStartedAt?: string | null,
  ) {
    let committed;
    try {
      const user = client.data.user;
      const result = await this.transactionsService.transferGift({
        source: 'broadcast', sourceId: broadcastId, senderId: user.userId, giftId: gift?.id,
        quantity: gift?.count, expectedPrice: gift?.price, requestId, joined: client.rooms.has(broadcastId),
        expectedRecipientId, expectedBattleId, expectedLegacyPkStartedAt,
      });
      committed = { status: 'sent', replayed: result.replayed, requestId,
        operationId: result.receipt?.operationId, battleId: result.receipt?.pkBattleId ?? null };
      if (result.replayed) {
        this.notifyWallets(user.userId, ...(result.receipt?.recipientId ? [result.receipt.recipientId] : []));
        return committed;
      }
      this.notifyWallets(user.userId, result.recipientId);
      const { gift: verifiedGift, recipientId: broadcasterId, hostXPResult, senderXPResult, pkResult } = result;
      const verifiedPrice = verifiedGift.totalPrice;
      try {
        if (hostXPResult?.leveledUp && hostXPResult.newLevel) {
          const hostSocketId = this.userSockets.get(broadcasterId);
          if (hostSocketId) {
            this.server.to(hostSocketId).emit('levelUp', {
              userId: broadcasterId,
              newLevel: hostXPResult.newLevel,
              rewards: hostXPResult.rewards,
            });
          }
          this.server.to(broadcastId).emit('userLevelUp', {
            user: {
              _id: broadcasterId,
              level: hostXPResult.newLevel.level,
              badgeUrl: hostXPResult.newLevel.badgeUrl,
            },
            newLevel: hostXPResult.newLevel,
          });

          this.notificationsService
            .createAndSend({
              recipientId: broadcasterId,
              type: NotificationType.LEVEL_UP,
              title: 'Level up! 🌟',
              message: `Congratulations! You reached level ${hostXPResult.newLevel.level}.`,
              data: { level: hostXPResult.newLevel.level },
            })
            .catch((e) =>
              this.logger.error('Failed to send level up notification:', e),
            );
        }
      } catch (xpErr) {
        this.logger.warn(`Broadcaster XP gain failed: ${xpErr.message}`);
      }

      // Grant XP to sender (1 XP per coin spent)
      try {

        if (senderXPResult?.leveledUp && senderXPResult.newLevel) {
          client.emit('levelUp', {
            userId: user.userId,
            newLevel: senderXPResult.newLevel,
            rewards: senderXPResult.rewards,
          });
          this.server.to(broadcastId).emit('userLevelUp', {
            user: {
              ...user,
              level: senderXPResult.newLevel.level,
              badgeUrl: senderXPResult.newLevel.badgeUrl,
            },
            newLevel: senderXPResult.newLevel,
          });

          this.notificationsService
            .createAndSend({
              recipientId: user.userId,
              type: NotificationType.LEVEL_UP,
              title: 'Level up! 🌟',
              message: `Congratulations! You reached level ${senderXPResult.newLevel.level}.`,
              data: { level: senderXPResult.newLevel.level },
            })
            .catch((e) =>
              this.logger.error('Failed to send level up notification:', e),
            );
        }
      } catch (xpErr) {
        this.logger.warn(`Sender XP gain failed: ${xpErr.message}`);
      }

      // Emit gift event to everyone in the room (including the sender, so they see the animation)
      this.server.to(broadcastId).emit('giftReceived', {
        sender: user,
        gift: verifiedGift,
        broadcastId,
        recipientId: broadcasterId,
        battleId: pkResult?.battleId ?? null,
        operationId: result.receipt.operationId,
        timestamp: new Date().toISOString(),
      });

      // Dispatch in-app and push notification for gift to broadcaster
      this.notificationsService
        .createAndSend({
          recipientId: broadcasterId,
          senderId: user.userId,
          type: NotificationType.GIFT_RECEIVED,
          title: 'New gift 🎁',
          message: `${user.displayName || user.username} sent you ${verifiedGift.name}.`,
          data: {
            broadcastId,
            giftId: verifiedGift.id,
            giftName: verifiedGift.name,
            coins: verifiedPrice,
          },
        })
        .catch((e) =>
          this.logger.error('Failed to create gift notification:', e),
        );

      if (pkResult) {
        const stateMeta = {
          battleId: pkResult.battleId,
          revision: pkResult.revision,
          serverTime: new Date(),
        };
        this.server.to(pkResult.broadcastIdA).emit('pkTopGiftersUpdated', { ...pkResult.topGifters, ...stateMeta });
        this.server.to(pkResult.broadcastIdB).emit('pkTopGiftersUpdated', { ...pkResult.topGifters, ...stateMeta });

        const scorePayload = {
          ...stateMeta,
          scores: pkResult.scores,
          addedScore: verifiedPrice,
          side: pkResult.side,
          sender: user,
        };
        this.server.to(pkResult.broadcastIdA).emit('pkScoreUpdated', scorePayload);
        this.server.to(pkResult.broadcastIdB).emit('pkScoreUpdated', scorePayload);
      }

      // Optionally send a system message to chat
      const giftMessage = {
        _id: 'gift-' + result.receipt.operationId,
        sender: user,
        text: 'Sent ' + verifiedGift.name + ' × ' + verifiedGift.count,
        type: 'gift',
        gift: verifiedGift,
        createdAt: new Date().toISOString(),
      };
      this.server.to(broadcastId).emit('newMessage', giftMessage);

      return committed;
    } catch (error) {
      this.logger.error('Send gift failed: ' + error.message);
      if (committed) return committed;
      return this.giftError(error);
    }
  }


  @UseGuards(WsJwtGuard)
  @SubscribeMessage('sendReaction')
  async handleSendReaction(
    @ConnectedSocket() client: Socket,
    @MessageBody('broadcastId') broadcastId: string,
  ) {
    // We don't need strict validation here to keep reactions fast
    // We can just emit to the room (excluding sender, or including sender - usually excluding to let local UI handle its own)
    client.to(broadcastId).emit('reactionReceived', {
      senderId: client.data.user?.userId,
      timestamp: Date.now(),
    });
  }

  private updateViewerCount(broadcastId: string) {
    const room = this.server.sockets.adapter.rooms.get(broadcastId);
    const uniqueViewers = new Set<string>();
    for (const socketId of room ?? []) {
      const participant = this.server.sockets.sockets.get(socketId);
      const userId = participant?.data?.user?.userId?.toString();
      if (userId && !participant?.data?.broadcastIsHost) uniqueViewers.add(userId);
    }
    const viewerCount = uniqueViewers.size;
    this.server.to(broadcastId).emit('viewerCount', viewerCount);
    this.broadcastsService.updateViewerCount(broadcastId, viewerCount).catch(() => {});
  }

  // ==========================================
  //            PK BATTLE EVENTS
  // ==========================================

  private emitPkInvitationClosed(closed: any) {
    const payload = {
      ...closed,
      serverTime: closed.serverTime ?? new Date(),
    };
    const hostIds = [closed.hostA, closed.hostB].filter(Boolean).map(String);
    for (const hostId of new Set(hostIds)) {
      this.server?.to(`user-${hostId}`).emit('pkInvitationClosed', payload);
    }
  }

  private pkCommandError(error: any) {
    const message = error?.message || 'PK command failed';
    const statusCode = typeof error?.getStatus === 'function' ? error.getStatus() : undefined;
    return { status: 'error', code: statusCode, message };
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('pkInvite')
  async handlePkInvite(
    @ConnectedSocket() client: Socket,
    @MessageBody('broadcastId') broadcastId: string,
    @MessageBody('opponentBroadcastId') opponentBroadcastId: string,
    @MessageBody('requestId') requestId: string,
  ) {
    try {
      const user = client.data.user;
      if (!requestId) throw new WsException('PK request ID is required');
      if (!Types.ObjectId.isValid(broadcastId) || !Types.ObjectId.isValid(opponentBroadcastId)) {
        throw new WsException('Invalid broadcast ID');
      }

      const result = await this.broadcastsService.invitePk(
        broadcastId,
        opponentBroadcastId,
        user.userId,
        requestId,
      );

      const invitePayload = {
        fromBroadcast: result.broadcastA,
        toBroadcast: result.broadcastB,
        fromUser: result.broadcastA.broadcaster,
        toUser: result.broadcastB.broadcaster,
        durationSeconds: 600,
        expiresAt: result.battle.inviteExpiresAt,
        battleId: result.battle._id.toString(),
        revision: result.battle.revision,
        serverTime: result.battle.invitedAt,
      };

      const opponentBroadcasterId =
        (result.broadcastB.broadcaster as any)?._id?.toString() ||
        result.broadcastB.broadcaster?.toString();
      if (opponentBroadcasterId) {
        if (!result.idempotent) this.server.to(`user-${opponentBroadcasterId}`).emit('pkInviteReceived', invitePayload);

        // Dispatch PK Invite notification
        if (!result.idempotent) this.notificationsService
          .createAndSend({
            recipientId: opponentBroadcasterId,
            senderId: user.userId,
            type: NotificationType.PK_INVITE,
            title: 'PK battle invite ⚔️',
            message: `${user.displayName || user.username} invited you to a live PK battle.`,
            data: {
              fromBroadcastId: broadcastId,
              toBroadcastId: opponentBroadcastId,
            },
          })
          .catch((e) =>
            this.logger.error('Failed to create PK notification:', e),
          );
      }

      return {
        status: result.battle.status === 'invited' ? 'invited' : result.battle.status,
        battleId: result.battle._id.toString(),
        revision: result.battle.revision,
        expiresAt: result.battle.inviteExpiresAt,
        serverTime: result.battle.invitedAt,
        requestId,
      };
    } catch (err) {
      this.logger.error(`pkInvite error: ${err.message}`);
      return this.pkCommandError(err);
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('pkAccept')
  async handlePkAccept(
    @ConnectedSocket() client: Socket,
    @MessageBody('broadcastId') broadcastId: string,
    @MessageBody('battleId') battleId?: string,
    @MessageBody('requestId') requestId?: string,
  ) {
    try {
      const user = client.data.user;
      if (!requestId) throw new WsException('PK request ID is required');
      if (!Types.ObjectId.isValid(broadcastId)) {
        throw new WsException('Invalid broadcast ID');
      }
      if (battleId && !Types.ObjectId.isValid(battleId)) throw new WsException('Invalid PK battle ID');

      const result = await this.broadcastsService.acceptPk(
        broadcastId,
        user.userId,
        battleId,
        requestId,
      );

      const broadcastIdA = result.broadcastA._id.toString();
      const broadcastIdB = result.broadcastB._id.toString();

      const pkStartedPayload = {
        broadcastA: result.broadcastA,
        broadcastB: result.broadcastB,
        hostA: result.broadcastA.broadcaster,
        hostB: result.broadcastB.broadcaster,
        startedAt: result.startedAt,
        endsAt: result.endsAt,
        durationSeconds: result.durationSeconds,
        scores: { hostA: 0, hostB: 0 },
        battleId: result.battle._id.toString(),
        revision: result.battle.revision,
        serverTime: result.startedAt,
      };

      if (!result.idempotent) {
        this.server.to(broadcastIdA).emit('pkStarted', pkStartedPayload);
        this.server.to(broadcastIdB).emit('pkStarted', pkStartedPayload);
      }

      return { status: 'started', battleId: result.battle._id.toString(), revision: result.battle.revision, requestId };
    } catch (err) {
      this.logger.error(`pkAccept error: ${err.message}`);
      return this.pkCommandError(err);
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('pkDecline')
  async handlePkDecline(
    @ConnectedSocket() client: Socket,
    @MessageBody('broadcastId') broadcastId: string,
    @MessageBody('battleId') battleId?: string,
    @MessageBody('requestId') requestId?: string,
  ) {
    try {
      const user = client.data.user;
      if (!requestId) throw new WsException('PK request ID is required');
      if (!Types.ObjectId.isValid(broadcastId)) {
        throw new WsException('Invalid broadcast ID');
      }
      if (battleId && !Types.ObjectId.isValid(battleId)) throw new WsException('Invalid PK battle ID');

      const res = await this.broadcastsService.declinePk(
        broadcastId,
        user.userId,
        battleId,
        requestId,
      );
      if (res && !res.idempotent) this.emitPkInvitationClosed({
        status: 'declined', broadcastA: res.opponentBroadcastId, broadcastB: broadcastId,
        hostA: res.inviterBroadcasterId, hostB: res.invitedBroadcasterId,
        battleId: res.battleId, revision: res.revision, serverTime: res.serverTime,
      });
      return { status: res?.status ?? 'declined', battleId: res?.battleId, revision: res?.revision, requestId };
    } catch (err) {
      this.logger.error(`pkDecline error: ${err.message}`);
      return this.pkCommandError(err);
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('pkCancelInvite')
  async handlePkCancelInvite(
    @ConnectedSocket() client: Socket,
    @MessageBody('broadcastId') broadcastId: string,
    @MessageBody('battleId') battleId?: string,
    @MessageBody('requestId') requestId?: string,
  ) {
    try {
      const user = client.data.user;
      if (!requestId) throw new WsException('PK request ID is required');
      if (!Types.ObjectId.isValid(broadcastId)) throw new WsException('Invalid broadcast ID');
      if (battleId && !Types.ObjectId.isValid(battleId)) throw new WsException('Invalid PK battle ID');
      const result = await this.broadcastsService.cancelPkInvite(broadcastId, user.userId, battleId, requestId);
      if (!result.idempotent) this.emitPkInvitationClosed(result);
      return { status: result.status, battleId: result.battleId, revision: result.revision, requestId };
    } catch (err) {
      this.logger.error(`pkCancelInvite error: ${err.message}`);
      return this.pkCommandError(err);
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('pkEndEarly')
  async handlePkEndEarly(
    @ConnectedSocket() client: Socket,
    @MessageBody('broadcastId') broadcastId: string,
    @MessageBody('battleId') battleId?: string,
    @MessageBody('requestId') requestId?: string,
  ) {
    try {
      const user = client.data.user;
      if (!requestId) throw new WsException('PK request ID is required');
      if (!Types.ObjectId.isValid(broadcastId)) {
        throw new WsException('Invalid broadcast ID');
      }

      const broadcast = await this.broadcastsService.findById(broadcastId);
      if (!broadcast || !['active', 'ended'].includes(broadcast.pk?.status || '')) {
        return { status: 'no_active_pk' };
      }
      const currentBattleId = broadcast.pk.battleId?.toString();
      if ((currentBattleId && battleId !== currentBattleId) || (battleId && !Types.ObjectId.isValid(battleId))) {
        return { status: 'no_active_pk' };
      }

      const broadcasterId =
        (broadcast.broadcaster as any)?._id?.toString() ||
        broadcast.broadcaster?.toString();
      const opponentBroadcasterId = (broadcast.pk.opponentUserId?._id ?? broadcast.pk.opponentUserId)?.toString();

      // Auth check: Verify requester is one of the participating broadcasters
      if (user.userId !== broadcasterId && user.userId !== opponentBroadcasterId) {
        throw new WsException('Only participating broadcasters can end the PK battle');
      }

      const opponentBroadcastId = (broadcast.pk.opponentBroadcastId?._id ?? broadcast.pk.opponentBroadcastId)?.toString();
      if (!opponentBroadcastId || !Types.ObjectId.isValid(opponentBroadcastId)) {
        return { status: 'invalid_opponent' };
      }

      const broadcastIdA =
        broadcast.pk.pkRole === 'hostA' ? broadcastId : opponentBroadcastId;
      const broadcastIdB =
        broadcast.pk.pkRole === 'hostA' ? opponentBroadcastId : broadcastId;

      const settled = await this.broadcastsService.endPk(
        broadcastIdA,
        broadcastIdB,
        'early_end',
        broadcast.pk.startedAt,
        battleId,
        user.userId,
        requestId,
      );

      return { status: settled ? 'ended' : 'no_active_pk', battleId: settled?.battleId, revision: settled?.revision, requestId };
    } catch (err) {
      this.logger.error(`pkEndEarly error: ${err.message}`);
      return this.pkCommandError(err);
    }
  }

  // --- DIRECT MESSAGING EVENTS ---

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('joinConversation')
  async handleJoinConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody('conversationId') conversationId: string,
  ) {
    try {
      const user = client.data.user;
      const conversation = await (
        this.conversationsService as any
      ).conversationModel.findById(conversationId);
      if (!conversation) {
        this.emitError(client, 'Conversation not found');
        return { status: 'error', message: 'Conversation not found' };
      }

      const isParticipant = conversation.participants.some(
        (p) => p.toString() === user.userId,
      );
      if (!isParticipant) {
        this.emitError(client, 'Unauthorized to join this conversation');
        return { status: 'error', message: 'Unauthorized' };
      }

      const roomName = `conv-${conversationId}`;
      client.join(roomName);

      // Store current DM room
      client.data.currentDmRoom = roomName;

      return { status: 'joined', conversationId };
    } catch (error) {
      this.emitError(client, error.message);
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('leaveConversation')
  async handleLeaveConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody('conversationId') conversationId: string,
  ) {
    const roomName = `conv-${conversationId}`;
    client.leave(roomName);
    if (client.data.currentDmRoom === roomName) {
      client.data.currentDmRoom = null;
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('sendDirectMessage')
  async handleSendDirectMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      conversationId: string;
      type: string;
      text?: string;
      mediaUrl?: string;
      giftData?: any;
      requestId?: string;
    },
  ) {
    let committed;
    try {
      const user = client.data.user;
      if (!['text', 'image', 'video', 'audio', 'gift'].includes(payload.type)) {
        return { status: 'error', message: 'Invalid message type' };
      }

      if (!payload.conversationId || !Types.ObjectId.isValid(payload.conversationId)) {
        this.emitError(client, 'Invalid conversation ID');
        return { status: 'error', message: 'Invalid conversation ID' };
      }

      // Pre-validate conversation and participant
      const conversation = await (
        this.conversationsService as any
      ).conversationModel.findById(payload.conversationId);
      if (!conversation) {
        this.emitError(client, 'Conversation not found');
        return { status: 'error', message: 'Conversation not found' };
      }

      const isParticipant = conversation.participants.some(
        (p) => p.toString() === user.userId,
      );
      if (!isParticipant) {
        this.emitError(client, 'You are not a participant of this conversation');
        return { status: 'error', message: 'Not a participant' };
      }

      if (payload.requestId != null && (typeof payload.requestId !== 'string' || payload.requestId.length > 128 || !/^[A-Za-z0-9_-]+$/.test(payload.requestId))) {
        return { status: 'error', message: 'Invalid message request ID' };
      }
      if (payload.requestId && payload.type !== 'gift') {
        const existing = await this.conversationsService.findMessageByRequestId(
          payload.conversationId,
          user.userId,
          payload.requestId,
        );
        if (existing) return { status: 'sent', message: existing };
      }

      const recipientId = conversation.participants
        .find((p) => p.toString() !== user.userId)
        ?.toString();

      if (payload.type !== 'gift' && recipientId && await this.usersService.hasBlockRelationship(user.userId, recipientId)) {
        return { status: 'error', message: 'This conversation is blocked' };
      }

      let savedMessage;
      if (payload.type === 'gift') {
        const result = await this.transactionsService.transferGift({
          source: 'dm', sourceId: payload.conversationId, senderId: user.userId,
          giftId: payload.giftData?.id || payload.giftData?._id, quantity: payload.giftData?.count,
          expectedPrice: payload.giftData?.price, requestId: payload.requestId,
          saveMessage: (giftData, session) => this.conversationsService.saveMessage({
            conversationId: payload.conversationId, senderId: user.userId,
            type: 'gift', giftData, requestId: payload.requestId,
          }, session),
        });
        savedMessage = result.message;
        committed = { status: 'sent', message: savedMessage, receipt: result.receipt, replayed: result.replayed };
        if (result.replayed) return committed;
        this.notifyWallets(user.userId, result.recipientId);
        payload.giftData = result.gift;
        if (result.senderXPResult.leveledUp) client.emit('levelUp', { userId: user.userId, ...result.senderXPResult });
      } else {
        try {
          savedMessage = await this.conversationsService.saveMessage({
            conversationId: payload.conversationId, senderId: user.userId, type: payload.type,
            text: payload.text, mediaUrl: payload.mediaUrl, requestId: payload.requestId,
          });
        } catch (error) {
          if (error.code === 11000 && payload.requestId) {
            const prior = await this.conversationsService.findMessageByRequestId(payload.conversationId, user.userId, payload.requestId);
            if (prior && prior.type === payload.type) return { status: 'sent', message: prior };
          }
          throw error;
        }
      }

      const roomName = `conv-${payload.conversationId}`;

      // Emit to the sender and recipient if they are in the room
      this.server.to(roomName).emit('newDirectMessage', savedMessage);

      // Send Push Notification to the OTHER participant
      if (recipientId) {
        const recipient = await this.usersService.findById(recipientId);
        if (recipient && recipient.pushToken) {
          // Check if recipient is currently in the room using socket.io adapter
          const socketsInRoom = await this.server.in(roomName).fetchSockets();
          const isRecipientInRoom = socketsInRoom.some(
            (s) => s.data.user?.userId === recipientId,
          );

          if (!isRecipientInRoom) {
            // Send push notification
            const body = messagePreview(payload.type, payload.text || '', payload.giftData?.name, recipient.language);

            await this.firebaseService.sendPushNotification(
              recipient.pushToken,
              user.displayName,
              body,
              {
                type: 'direct_message',
                conversationId: payload.conversationId,
              },
            );
          }
        }
      }

      return committed ?? { status: 'sent', message: savedMessage };
    } catch (error) {
      this.logger.error(`Send DM failed: ${error.message}`);
      if (committed) return committed;
      if (payload?.type === 'gift') return this.giftError(error);
      this.emitError(client, error.message);
      return { status: 'error', message: error.message };
    }
  }

  // --- VOICE ROOM EVENTS ---

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('joinVoiceRoom')
  async handleJoinVoiceRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody('roomId') roomId: string,
  ) {
    try {
      const entry = randomUUID();
      client.data.voiceEntry = entry;
      client.data.requestedVoiceRoom = roomId;
      const room = await this.voiceRoomsService.assertCanEnter(roomId, client.data.user.userId);
      if (!client.connected || client.data.voiceEntry !== entry) return { status: 'cancelled' };
      if (!room || !room.isLive) {
        throw new WsException('Voice room not found or ended');
      }

      const roomChannel = `voice-${roomId}`;
      const alreadyJoined = client.rooms.has(roomChannel);
      await client.join(roomChannel);
      if (client.data.voiceEntry !== entry) {
        if (client.data.requestedVoiceRoom !== roomId) await client.leave(roomChannel);
        return { status: 'cancelled' };
      }
      client.data.currentVoiceRoom = roomId;

      const user = client.data.user;
      const hostId =
        (room.host as any)?._id?.toString() || room.host?.toString();
      const isHost = user.userId === hostId;

      if (isHost) {
        this.voiceHostSockets.set(client.id, {
          roomId,
          userId: user.userId,
        });

        const resumed = await this.voiceRoomsService.bindHostConnection(roomId, user.userId, client.id);
        if (client.data.voiceEntry !== entry) return { status: 'cancelled' };
        if (!resumed) throw new WsException('Voice room has ended');
        const timer = this.voiceDisconnectTimers.get(roomId);
        if (timer) clearTimeout(timer);
        this.voiceDisconnectTimers.delete(roomId);
        if (room.status === 'disconnected' || timer) this.server.to(roomChannel).emit('voiceHostReconnected', { roomId });
        void this.broadcastVoicePkState(roomId).catch(error => this.logger.warn(error.message));
        room.status = resumed.status;
        room.disconnectedAt = resumed.disconnectedAt;
      }

      // Update viewer count
      this.updateVoiceRoomViewerCount(roomId);

      // Get current leaderboard
      const roomLb = this.voiceRoomLeaderboards.get(roomId);
      const topGifters = roomLb
        ? Array.from(roomLb.values())
            .sort((a, b) => b.totalCoins - a.totalCoins)
            .slice(0, 10)
        : [];

      // Send initial room state to newly joined client
      client.emit('voiceRoomState', {
        room,
        seats: room.seats,
        topGifters,
      });

      if (alreadyJoined) return { status: 'joined', roomId };
      // Entry effect & System message
      const fullUser = await this.usersService.findById(user.userId);
      if (client.data.voiceEntry !== entry) return { status: 'cancelled' };
      if (fullUser?.activeEntryEffect) {
        client.to(roomChannel).emit('userEntryEffect', {
          roomId,
          user: {
            _id: user.userId,
            displayName: user.displayName,
            avatarUrl: user.avatarUrl,
            currentLevel: fullUser.currentLevel || 1,
            levelBadgeUrl: fullUser.levelBadgeUrl || null,
          },
          entryEffectId: fullUser.activeEntryEffect,
          timestamp: new Date().toISOString(),
        });
      }

      // System join announcement to other viewers
      client.to(roomChannel).emit('voiceRoomMessage', {
        _id: `sys-${Date.now()}-${client.id}`,
        sender: {
          ...user,
          currentLevel: fullUser?.currentLevel || 1,
          levelBadgeUrl: fullUser?.levelBadgeUrl || null,
        },
        text: `${user.displayName} joined the room`,
        type: 'system',
        createdAt: new Date().toISOString(),
      });

      return { status: 'joined', roomId };
    } catch (error) {
      this.logger.error(`Join voice room failed: ${error.message}`);
      this.emitError(client, error.message);
      return { status: 'error', message: error.message };
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('leaveVoiceRoom')
  async handleLeaveVoiceRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody('roomId') roomId: string,
  ) {
    const roomChannel = `voice-${roomId}`;
    if (client.data.requestedVoiceRoom === roomId) {
      client.data.voiceEntry = undefined;
      client.data.requestedVoiceRoom = undefined;
    }
    client.leave(roomChannel);
    if (client.data.currentVoiceRoom === roomId) {
      client.data.currentVoiceRoom = null;
    }

    // If leaving user is occupying a guest seat (index !== 0), vacate the seat immediately
    if (client.data?.user?.userId) {
      const vUserId = client.data.user.userId;
      this.voiceRoomsService.findById(roomId).then((vRoom) => {
        if (vRoom && vRoom.isLive) {
          const seat = vRoom.seats.find(
            (s) => s.userId && s.userId.toString() === vUserId,
          );
          if (seat && seat.index !== 0) {
            this.voiceRoomsService.leaveSeat(roomId, seat.index, vUserId);
          }
        }
      }).catch(() => {});
    }

    this.updateVoiceRoomViewerCount(roomId);
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('requestSeat')
  async handleRequestSeat(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { roomId: string; seatIndex?: number },
  ) {
    try {
      const user = client.data.user;
      const request = await this.voiceRoomsService.createSeatRequest(
        data.roomId,
        user.userId,
        data.seatIndex ?? -1,
      );

      const room = await this.voiceRoomsService.findById(data.roomId);
      const hostId = (room.host as any)?._id?.toString() || room.host?.toString();
      const managers = [hostId, ...(room.moderators || []).map((person: any) => person?._id?.toString() || person.toString())];
      for (const id of new Set(managers)) this.server.to(`user-${id}`).emit('seatRequestReceived', { roomId: data.roomId, request, user });
      this.server.to(`voice-${data.roomId}`).emit('voiceRoomSeatRequestsUpdated', { roomId: data.roomId });
      return { status: 'requested', request };
    } catch (error) {
      this.logger.error(`Request seat failed: ${error.message}`);
      this.emitError(client, error.message);
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('cancelSeatRequest')
  async handleCancelSeatRequest(
    @ConnectedSocket() client: Socket,
    @MessageBody('roomId') roomId: string,
  ) {
    try {
      const user = client.data.user;
      await this.voiceRoomsService.cancelSeatRequest(roomId, user.userId);

      const room = await this.voiceRoomsService.findById(roomId);
      const hostId =
        (room.host as any)?._id?.toString() || room.host?.toString();
      const hostSocketId = this.userSockets.get(hostId);
      if (hostSocketId) {
        this.server.to(hostSocketId).emit('seatRequestCancelled', {
          roomId,
          userId: user.userId,
        });
      }

      return { status: 'cancelled' };
    } catch (error) {
      this.emitError(client, error.message);
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('acceptSeatRequest')
  async handleAcceptSeatRequest(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    data: {
      roomId: string;
      requestId: string;
      targetUserId: string;
      seatIndex: number;
    },
  ) {
    try {
      const updatedSeats = await this.voiceRoomsService.manageSeatRequest(data.roomId, client.data.user.userId, data.requestId, data.targetUserId, 'accepted', data.seatIndex);
      this.server.to(`voice-${data.roomId}`).emit('voiceRoomSeatRequestsUpdated', { roomId: data.roomId });
      // Notify target user
      const targetSocketId = this.userSockets.get(data.targetUserId);
      if (targetSocketId) {
        this.server.to(targetSocketId).emit('seatRequestAccepted', {
          roomId: data.roomId,
          seatIndex: data.seatIndex,
        });
      }

      return { status: 'accepted', seats: updatedSeats };
    } catch (error) {
      this.logger.error(`Accept seat request failed: ${error.message}`);
      return { status: 'error', message: error.message };
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('rejectSeatRequest')
  async handleRejectSeatRequest(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    data: { roomId: string; requestId: string; targetUserId: string },
  ) {
    try {
      await this.voiceRoomsService.manageSeatRequest(data.roomId, client.data.user.userId, data.requestId, data.targetUserId, 'rejected');
      this.server.to(`voice-${data.roomId}`).emit('voiceRoomSeatRequestsUpdated', { roomId: data.roomId });
      const targetSocketId = this.userSockets.get(data.targetUserId);
      if (targetSocketId) {
        this.server.to(targetSocketId).emit('seatRequestRejected', {
          roomId: data.roomId,
        });
      }

      return { status: 'rejected' };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('inviteToSeat')
  async handleInviteToSeat(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    data: { roomId: string; targetUserId: string; seatIndex: number },
  ) {
    try {
      const hostUser = client.data.user;
      const invitation = await this.voiceRoomsService.createInvitation({
        roomId: data.roomId,
        inviterId: hostUser.userId,
        recipientId: data.targetUserId,
        type: 'seat',
        seatIndex: data.seatIndex,
      });
      const targetSocketId = this.userSockets.get(data.targetUserId);
      if (targetSocketId) {
        this.server.to(targetSocketId).emit('seatInviteReceived', {
          invitation,
        });
      }

      return { status: 'invited', invitation };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('inviteToRoom')
  async handleInviteToRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { roomId: string; targetUserId: string },
  ) {
    try {
      const inviter = client.data.user;
      const invitation = await this.voiceRoomsService.createInvitation({
        roomId: data.roomId,
        inviterId: inviter.userId,
        recipientId: data.targetUserId,
        type: 'room',
      });
      const targetSocketId = this.userSockets.get(data.targetUserId);
      if (targetSocketId) this.server.to(targetSocketId).emit('roomInviteReceived', { invitation });
      return { status: 'invited', invitation };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('acceptSeatInvite')
  async handleAcceptSeatInvite(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { invitationId: string },
  ) {
    try {
      const user = client.data.user;
      const invitation = await this.voiceRoomsService.acceptInvitation(data.invitationId, user.userId);
      return { status: 'accepted', invitation };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('rejectSeatInvite')
  async handleRejectSeatInvite(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { invitationId: string },
  ) {
    try {
      const user = client.data.user;
      const invitation = await this.voiceRoomsService.rejectInvitation(data.invitationId, user.userId);
      const inviterId = (invitation.inviter as any)?._id?.toString() || invitation.inviter?.toString();
      const hostSocketId = this.userSockets.get(inviterId);
      if (hostSocketId) {
        this.server.to(hostSocketId).emit('seatInviteRejected', {
          invitationId: data.invitationId,
          roomId: invitation.roomId?.toString(),
          seatIndex: invitation.seatIndex,
          user,
        });
      }
      return { status: 'rejected' };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('getVoiceRoomViewers')
  async handleGetVoiceRoomViewers(
    @ConnectedSocket() client: Socket,
    @MessageBody('roomId') roomId: string,
  ) {
    try {
      await this.voiceRoomsService.assertCanEnter(roomId, client.data.user.userId);
      const roomChannel = `voice-${roomId}`;
      const socketIds = this.server.sockets.adapter.rooms.get(roomChannel);
      const viewers: any[] = [];
      if (socketIds) {
        for (const socketId of socketIds) {
          const s = this.server.sockets.sockets.get(socketId);
          if (s?.data?.user) {
            viewers.push(s.data.user);
          }
        }
      }
      return { status: 'success', viewers };
    } catch (error) {
      return { status: 'error', viewers: [] };
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('leaveSeat')
  async handleLeaveSeat(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { roomId: string; seatIndex: number },
  ) {
    try {
      const user = client.data.user;
      const updatedSeats = await this.voiceRoomsService.leaveSeat(
        data.roomId,
        data.seatIndex,
        user.userId,
      );
      return { status: 'left', seats: updatedSeats };
    } catch (error) {
      this.emitError(client, error.message);
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('muteSeat')
  async handleMuteSeat(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    data: { roomId: string; seatIndex: number; isMuted: boolean; expectedUserId: string },
  ) {
    try {
      const hostUser = client.data.user;
      if (!Types.ObjectId.isValid(data.roomId)) throw new WsException('Invalid room ID');
      const room = await this.voiceRoomsService.assertCanEnter(data.roomId, hostUser.userId);
      const hostId =
        (room.host as any)?._id?.toString() || room.host?.toString();
      if (!Number.isInteger(data.seatIndex) || data.seatIndex < 0 || data.seatIndex >= room.seats.length) throw new WsException('Invalid seat index');
      const targetSeat = room.seats.find((s) => s.index === data.seatIndex);
      if (!targetSeat?.userId || !data.expectedUserId || targetSeat.userId.toString() !== data.expectedUserId) {
        throw new WsException('Seat occupant changed. Refresh and try again.');
      }
      const isHost = hostId === hostUser.userId;
      const isModerator = this.isVoiceRoomModerator(room, hostUser.userId);
      const isSelfMute = targetSeat?.userId?.toString() === hostUser.userId;
      if (!isHost && !isModerator && !isSelfMute) throw new WsException('Moderator permission required');
      if (!isHost && data.seatIndex === 0 && !isSelfMute) throw new WsException('Moderators cannot control the host microphone');
      if (!isHost && targetSeat?.userId && this.isVoiceRoomModerator(room, targetSeat.userId.toString()) && !isSelfMute) {
        throw new WsException('Moderators cannot mute another moderator');
      }
      if (isSelfMute && !data.isMuted && targetSeat?.moderatorMuted) throw new WsException('A moderator must release this microphone first');
      if (typeof data.isMuted !== 'boolean') throw new WsException('Invalid mute state');

      const updatedSeats = await this.voiceRoomsService.muteSeat(
        data.roomId,
        data.seatIndex,
        data.isMuted,
        data.expectedUserId,
      );

      const seat = targetSeat;
      if (seat?.userId) {
        const targetSocketId = this.userSockets.get(seat.userId.toString());
        if (targetSocketId) {
          this.server.to(targetSocketId).emit('seatMuteChanged', {
            roomId: data.roomId,
            seatIndex: data.seatIndex,
            isMuted: data.isMuted,
          });
        }
      }

      return { status: 'success', seats: updatedSeats };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('lockSeat')
  async handleLockSeat(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    data: { roomId: string; seatIndex: number; isLocked: boolean },
  ) {
    try {
      const hostUser = client.data.user;
      if (!Types.ObjectId.isValid(data.roomId)) throw new WsException('Invalid room ID');
      const room = await this.voiceRoomsService.findById(data.roomId);
      const hostId =
        (room.host as any)?._id?.toString() || room.host?.toString();
      const isHost = hostId === hostUser.userId;
      if (!isHost && !this.isVoiceRoomModerator(room, hostUser.userId)) throw new WsException('Moderator permission required');
      if (!Number.isInteger(data.seatIndex) || data.seatIndex <= 0 || data.seatIndex >= room.seats.length) throw new WsException('Invalid guest seat');

      const updatedSeats = await this.voiceRoomsService.lockSeat(
        data.roomId,
        data.seatIndex,
        data.isLocked,
      );
      this.server.to(`voice-${data.roomId}`).emit('seatsUpdated', {
        roomId: data.roomId,
        seats: updatedSeats,
      });
      return { status: 'success', seats: updatedSeats };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('kickSeat')
  async handleKickSeat(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { roomId: string; seatIndex: number; expectedUserId: string },
  ) {
    try {
      const hostUser = client.data.user;
      if (!Types.ObjectId.isValid(data.roomId)) throw new WsException('Invalid room ID');
      const room = await this.voiceRoomsService.findById(data.roomId);
      const hostId =
        (room.host as any)?._id?.toString() || room.host?.toString();
      const isHost = hostId === hostUser.userId;
      if (!isHost && !this.isVoiceRoomModerator(room, hostUser.userId)) throw new WsException('Moderator permission required');
      if (!Number.isInteger(data.seatIndex) || data.seatIndex <= 0 || data.seatIndex >= room.seats.length) throw new WsException('Invalid guest seat');
      const targetSeat = room.seats.find(seat => seat.index === data.seatIndex);
      if (!targetSeat?.userId || !data.expectedUserId || targetSeat.userId.toString() !== data.expectedUserId) {
        throw new WsException('Seat occupant changed. Refresh and try again.');
      }
      if (!isHost && targetSeat?.userId && this.isVoiceRoomModerator(room, targetSeat.userId.toString())) {
        throw new WsException('Moderators cannot remove another moderator');
      }

      const { seats, kickedUserId } = await this.voiceRoomsService.kickSeat(
        data.roomId,
        data.seatIndex,
        data.expectedUserId,
      );

      if (kickedUserId) {
        const targetSocketId = this.userSockets.get(kickedUserId);
        if (targetSocketId) {
          this.server.to(targetSocketId).emit('seatKicked', {
            roomId: data.roomId,
            seatIndex: data.seatIndex,
            targetUserId: kickedUserId,
          });
        }
      }

      return { status: 'kicked', seats };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('sendVoiceRoomGift')
  async handleSendVoiceRoomGift(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    data: {
      roomId: string;
      gift: {
        id: string;
        name: string;
        price: number;
        icon: string;
        animationUrl?: string;
      };
      targetSeatIndex: number;
      expectedRecipientId?: string;
      requestId?: string;
      quantity?: number;
    },
  ) {
    let committed;
    try {
      const user = client.data.user;
      const result = await this.transactionsService.transferGift({
        source: 'voice', sourceId: data.roomId, senderId: user.userId, giftId: data.gift?.id,
        quantity: data.quantity, expectedPrice: data.gift?.price, requestId: data.requestId,
        recipientId: data.expectedRecipientId, seatIndex: data.targetSeatIndex,
        joined: client.rooms.has('voice-' + data.roomId),
        joinedVoiceId: client.rooms.has('voice-' + client.data.currentVoiceRoom) ? client.data.currentVoiceRoom : undefined,
      });
      committed = { status: 'sent', receipt: result.receipt, replayed: result.replayed };
      if (result.replayed) return committed;
      this.notifyWallets(user.userId, result.recipientId);
      const { recipientId, recipientName, recipientAvatar, gift: verifiedGift, senderXPResult, hostXPResult } = result;
      const verifiedPrice = verifiedGift.totalPrice;
      if (result.receipt.pkId) {
        const activePk = await this.voiceRoomsService.getVoiceRoomPk(data.roomId, true)
          .catch(error => { this.logger.warn(error.message); return null; });
        if (activePk?.status === 'active') {
          const pkPayload = this.toVoiceRoomPkPayload(activePk);
          for (const roomId of [pkPayload.roomA?._id, pkPayload.roomB?._id]) {
            if (roomId) this.server.to(`voice-${roomId}`).emit('voiceRoomPkUpdated', pkPayload);
          }
        }
      }

      // 6. Grant XP to recipient (3 XP per coin) & sender (1 XP per coin)
      try {

        if (hostXPResult?.leveledUp && hostXPResult.newLevel) {
          const recipientSocketId = this.userSockets.get(recipientId);
          if (recipientSocketId) {
            this.server.to(recipientSocketId).emit('levelUp', {
              userId: recipientId,
              newLevel: hostXPResult.newLevel,
              rewards: hostXPResult.rewards,
            });
          }
          this.server.to(`voice-${data.roomId}`).emit('userLevelUp', {
            user: {
              _id: recipientId,
              level: hostXPResult.newLevel.level,
              badgeUrl: hostXPResult.newLevel.badgeUrl,
            },
            newLevel: hostXPResult.newLevel,
          });
        }
      } catch (xpErr) {
        this.logger.warn(`Voice room recipient XP error: ${xpErr.message}`);
      }

      try {

        if (senderXPResult?.leveledUp && senderXPResult.newLevel) {
          client.emit('levelUp', {
            userId: user.userId,
            newLevel: senderXPResult.newLevel,
            rewards: senderXPResult.rewards,
          });
          this.server.to(`voice-${data.roomId}`).emit('userLevelUp', {
            user: {
              ...user,
              level: senderXPResult.newLevel.level,
              badgeUrl: senderXPResult.newLevel.badgeUrl,
            },
            newLevel: senderXPResult.newLevel,
          });
        }
      } catch (xpErr) {
        this.logger.warn(`Voice room sender XP error: ${xpErr.message}`);
      }

      // 7. Update session in-memory leaderboard
      let roomLb = this.voiceRoomLeaderboards.get(data.roomId);
      if (!roomLb) {
        roomLb = new Map();
        this.voiceRoomLeaderboards.set(data.roomId, roomLb);
      }
      const prev = roomLb.get(user.userId) || {
        user: { ...user },
        totalCoins: 0,
      };
      prev.totalCoins += verifiedPrice;
      roomLb.set(user.userId, prev);

      const topGifters = Array.from(roomLb.values())
        .sort((a, b) => b.totalCoins - a.totalCoins)
        .slice(0, 10);

      // 8. Emit gift event to all participants in voice room
      this.server.to(`voice-${data.roomId}`).emit('voiceRoomGiftReceived', {
        sender: user,
        recipient: {
          _id: recipientId,
          displayName: recipientName,
          avatarUrl: recipientAvatar,
        },
        gift: verifiedGift,
        seatIndex: data.targetSeatIndex,
        operationId: result.receipt.operationId,
        topGifters,
        timestamp: new Date().toISOString(),
      });

      // 9. Send gift chat message
      this.server.to(`voice-${data.roomId}`).emit('voiceRoomMessage', {
        _id: 'gift-' + result.receipt.operationId,
        roomId: data.roomId,
        sender: user,
        text: 'Sent ' + verifiedGift.name + ' × ' + verifiedGift.count + ' to ' + recipientName,
        type: 'gift',
        gift: verifiedGift,
        recipientName,
        createdAt: new Date().toISOString(),
      });

      return committed;
    } catch (error) {
      this.logger.error('Send voice room gift failed: ' + error.message);
      return committed ?? this.giftError(error);
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('sendVoiceRoomMessage')
  async handleSendVoiceRoomMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { roomId: string; text: string },
  ) {
    try {
      await this.voiceRoomsService.assertCanEnter(data.roomId, client.data.user.userId);
      const now = Date.now();
      const lastMsgTime = this.rateLimits.get(client.id) || 0;
      if (now - lastMsgTime < 1000) {
        throw new WsException('You are sending messages too fast.');
      }
      this.rateLimits.set(client.id, now);

      const user = client.data.user;
      const fullUser = await this.usersService.findById(user.userId);

      const message = {
        _id: `msg-${Date.now()}-${client.id}`,
        sender: {
          ...user,
          currentLevel: fullUser?.currentLevel || 1,
          levelBadgeUrl: fullUser?.levelBadgeUrl || null,
        },
        text: data.text,
        type: 'text',
        createdAt: new Date().toISOString(),
      };

      this.server.to(`voice-${data.roomId}`).emit('voiceRoomMessage', message);
      return { status: 'sent' };
    } catch (error) {
      this.logger.error(`Send voice room message failed: ${error.message}`);
      this.emitError(client, error.message);
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('endVoiceRoom')
  async handleEndVoiceRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody('roomId') roomId: string,
  ) {
    try {
      const user = client.data.user;
      await this.voiceRoomsService.endRoom(roomId, user.userId, 'host_ended');
      return { status: 'ended' };
    } catch (error) {
      this.emitError(client, error.message);
    }
  }

  private isVoiceRoomModerator(room: any, userId: string) {
    const moderators = Array.isArray(room?.moderators) ? room.moderators : [];
    return moderators.some((moderator: any) =>
      (moderator?._id?.toString() || moderator?.toString()) === userId,
    );
  }

  private async broadcastVoicePkState(roomId: string) {
    const pk = await this.voiceRoomsService.getVoiceRoomPk(roomId, true);
    if (pk?.status !== 'active') return;
    const payload = this.toVoiceRoomPkPayload(pk);
    for (const id of [payload.roomA?._id, payload.roomB?._id]) if (id) this.server?.to(`voice-${id}`).emit('voiceRoomPkUpdated', payload);
  }

  private toVoiceRoomPkPayload(pk: any) {
    const roomA = pk?.roomA;
    const roomB = pk?.roomB;
    const hostA = pk?.hostA;
    const hostB = pk?.hostB;
    return {
      _id: pk?._id?.toString(), status: pk?.status, roomA,
      roomB, hostA, hostB, startedAt: pk?.startedAt, endsAt: pk?.endsAt,
      durationSeconds: pk?.durationSeconds, scores: pk?.scores,
      result: pk?.result, endReason: pk?.endReason,
      inviteExpiresAt: pk?.inviteExpiresAt, hostAudio: pk?.hostAudio, topGifters: pk?.topGifters,
    };
  }

  private updateVoiceRoomViewerCount(roomId: string) {
    const room = this.server.sockets.adapter.rooms.get(`voice-${roomId}`);
    const viewerCount = room ? room.size : 0;
    this.server
      .to(`voice-${roomId}`)
      .emit('voiceRoomViewerCount', viewerCount);
    this.voiceRoomsService.updateViewerCount(roomId, viewerCount).catch(() => {});
  }

  // --- HELPER METHODS FOR OTHER SERVICES ---

  emitToUser(userId: string, event: string, payload: any) {
    const socketId = this.userSockets.get(userId.toString());
    if (socketId) {
      this.server.to(socketId).emit(event, payload);
      return true;
    }
    return false;
  }

  isUserConnected(userId: string): boolean {
    return this.userSockets.has(userId.toString());
  }
}

