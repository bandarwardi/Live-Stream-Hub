import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { initializeApp, cert, getApps, getApp, App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getMessaging } from 'firebase-admin/messaging';

@Injectable()
export class FirebaseService implements OnModuleInit {
  private firebaseApp: App;
  private readonly logger = new Logger(FirebaseService.name);

  constructor(private configService: ConfigService) {}

  onModuleInit() {
    const projectId = this.configService.get<string>('FIREBASE_PROJECT_ID');
    const serviceAccountKeyString = this.configService.get<string>(
      'FIREBASE_SERVICE_ACCOUNT_KEY',
    );

    if (!projectId || !serviceAccountKeyString) {
      console.warn(
        'Firebase credentials not found. Firebase Admin SDK will not be initialized.',
      );
      return;
    }

    try {
      let serviceAccount;
      let cleanedKey = serviceAccountKeyString.trim();
      if (cleanedKey.startsWith("'") && cleanedKey.endsWith("'")) {
        cleanedKey = cleanedKey.slice(1, -1);
      }
      if (cleanedKey.startsWith('{')) {
        serviceAccount = JSON.parse(cleanedKey);
      } else if (cleanedKey.startsWith('"')) {
        // Handle double escaped JSON string
        const unescaped = cleanedKey

          .replace(/^"|"$/g, '') // Remove surrounding quotes
          .replace(/\\"/g, '"') // Unescape quotes
          .replace(/\\\\n/g, '\\n') // Fix double escaped newlines
          .replace(/(?<!\\)\\n/g, '\\n'); // Ensure single escaped newlines become valid JSON newlines
        serviceAccount = JSON.parse(unescaped);
      } else {
        // Base64 fallback (industry standard for Firebase keys in .env)
        const decoded = Buffer.from(cleanedKey, 'base64').toString('utf8');
        serviceAccount = JSON.parse(decoded);
      }

      // Prevent initializing multiple times if module is reloaded
      if (!getApps().length) {
        this.firebaseApp = initializeApp({
          credential: cert(serviceAccount),
          projectId,
        });
        console.log('Firebase Admin initialized successfully.');
      } else {
        this.firebaseApp = getApp();
      }
    } catch (error) {
      console.error('Error initializing Firebase Admin:', error);
    }
  }

  getAuth() {
    return getAuth(this.firebaseApp);
  }

  getMessaging() {
    return getMessaging(this.firebaseApp);
  }

  async sendPushNotification(
    token: string,
    title: string,
    body: string,
    data?: any,
    /** For alerts that are useless once stale, such as a ringing call. */
    options?: { urgentForMs?: number },
  ) {
    if (!this.firebaseApp) return;
    const urgentForMs = options?.urgentForMs;
    try {
      await this.getMessaging().send({
        token,
        notification: { title, body },
        data: data || {},
        ...(urgentForMs
          ? {
              android: {
                priority: 'high' as const,
                ttl: urgentForMs,
                notification: { priority: 'max' as const, defaultSound: true, defaultVibrateTimings: true },
              },
              apns: {
                headers: {
                  'apns-priority': '10',
                  'apns-expiration': String(Math.floor((Date.now() + urgentForMs) / 1000)),
                },
                payload: { aps: { sound: 'default' } },
              },
            }
          : {}),
      });
    } catch (error) {
      this.logger.error('Error sending push notification:', error);
    }
  }

  async sendTopicNotification(
    topic: string,
    title: string,
    body: string,
    data?: any,
  ) {
    if (!this.firebaseApp) return;
    try {
      await this.getMessaging().send({
        topic,
        notification: { title, body },
        data: data || {},
      });
    } catch (error) {
      this.logger.error(`Error sending push notification to topic ${topic}:`, error);
    }
  }
}
