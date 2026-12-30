import {
  Injectable,
  Logger,
  InternalServerErrorException,
} from '@nestjs/common';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { v4 as uuidv4 } from 'uuid';

@Injectable()
export class StorageService {
  private s3Client: S3Client;
  private readonly logger = new Logger(StorageService.name);
  private readonly bucketName = process.env.S3_BUCKET || '';

  constructor() {
    this.s3Client = new S3Client({
      region: process.env.S3_REGION || 'auto',
      endpoint: process.env.S3_ENDPOINT || '',
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY || '',
        secretAccessKey: process.env.S3_SECRET_KEY || '',
      },
      forcePathStyle: true,
    });
  }

  async uploadFile(file: Express.Multer.File, folder: string): Promise<string> {
    if (!this.bucketName) {
      throw new Error('S3_BUCKET is not configured.');
    }

    const ext = (file.originalname.split('.').pop() || 'bin')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 10) || 'bin';
    const filename = `${folder}/${uuidv4()}.${ext}`;

    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: filename,
      Body: file.buffer,
      ContentType: file.mimetype,
    });

    try {
      await this.s3Client.send(command);
      const baseUrl = process.env.API_URL || 'http://localhost:3000';
      return `${baseUrl}/storage/${filename}`;
    } catch (error) {
      this.logger.error(`Error uploading file to S3: ${error.message}`);
      throw error;
    }
  }

  async getFile(
    key: string,
  ): Promise<{ buffer: Uint8Array; contentType: string }> {
    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: key,
    });

    try {
      const response = await this.s3Client.send(command);
      if (!response.Body) {
        throw new Error('No body returned from S3');
      }
      const byteArray = await response.Body.transformToByteArray();
      return {
        buffer: byteArray,
        contentType: response.ContentType || 'application/octet-stream',
      };
    } catch (error) {
      this.logger.error(`Error getting file from S3: ${error.message}`);
      throw new InternalServerErrorException('Error retrieving file');
    }
  }

  /** The name of a file this server stored in the folder, or null for any other address. */
  storedFileName(url: unknown, folder: string): string | null {
    if (typeof url !== 'string' || !URL.canParse(url)) return null;
    const [, root, area, name, ...rest] = new URL(url).pathname.split('/');
    return root === 'storage' && area === folder && !rest.length && /^[0-9a-f-]{36}\.[a-z0-9]{1,10}$/.test(name ?? '') ? name : null;
  }

  /** Unlike the helpers below this reports a failure, so account deletion can try again. */
  async deleteFile(folder: string, name: string): Promise<void> {
    await this.s3Client.send(new DeleteObjectCommand({ Bucket: this.bucketName, Key: `${folder}/${name}` }));
  }

  async deleteRoomCover(url: string): Promise<void> {
    try {
      const pathname = new URL(url).pathname;
      const marker = '/storage/room-covers/';
      const markerIndex = pathname.indexOf(marker);
      if (markerIndex < 0) return;
      const key = decodeURIComponent(pathname.slice(markerIndex + '/storage/'.length));
      if (!key.startsWith('room-covers/')) return;
      await this.s3Client.send(new DeleteObjectCommand({ Bucket: this.bucketName, Key: key }));
    } catch (error) {
      this.logger.warn(`Could not remove superseded room cover: ${error instanceof Error ? error.message : 'storage error'}`);
    }
  }

  async deleteRoomMusic(url: string): Promise<void> {
    try {
      const pathname = new URL(url).pathname;
      const marker = '/storage/room-music/';
      const markerIndex = pathname.indexOf(marker);
      if (markerIndex < 0) return;
      const key = decodeURIComponent(pathname.slice(markerIndex + '/storage/'.length));
      if (!key.startsWith('room-music/')) return;
      await this.s3Client.send(new DeleteObjectCommand({ Bucket: this.bucketName, Key: key }));
    } catch (error) {
      this.logger.warn(`Could not remove unused room music: ${error instanceof Error ? error.message : 'storage error'}`);
    }
  }

  async deleteBroadcastCover(url: string): Promise<void> {
    try {
      const pathname = new URL(url).pathname;
      const marker = '/storage/broadcast-covers/';
      const markerIndex = pathname.indexOf(marker);
      if (markerIndex < 0) return;
      const key = decodeURIComponent(pathname.slice(markerIndex + '/storage/'.length));
      if (!key.startsWith('broadcast-covers/')) return;
      await this.s3Client.send(new DeleteObjectCommand({ Bucket: this.bucketName, Key: key }));
    } catch (error) {
      this.logger.warn(`Could not remove broadcast cover: ${error instanceof Error ? error.message : 'storage error'}`);
    }
  }
}
