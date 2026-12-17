import {
  Controller,
  Get,
  Param,
  Res,
  Post,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  UseGuards,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { StorageService } from './storage.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { Response } from 'express';

@Controller('storage')
export class StorageController {
  constructor(private readonly storageService: StorageService) {}

  @UseGuards(JwtAuthGuard)
  @Post('upload')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 50 * 1024 * 1024 },
      fileFilter: (_request, file, callback) => {
        const allowedTypes = new Set([
          'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif',
          'video/mp4', 'video/quicktime', 'video/webm',
          'audio/mp4', 'audio/aac', 'audio/mpeg', 'audio/wav', 'audio/webm', 'audio/3gpp',
        ]);
        if (!allowedTypes.has(file.mimetype)) {
          callback(new BadRequestException('Unsupported media type'), false);
          return;
        }
        callback(null, true);
      },
    }),
  )
  async uploadMedia(@UploadedFile() file: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException('No file provided');
    }
    // Keep this guard as a second check in addition to Multer's pre-buffer limit.
    if (file.size > 50 * 1024 * 1024) {
      throw new BadRequestException('File is too large (max 50MB)');
    }
    const url = await this.storageService.uploadFile(file, 'chat-media');
    return { url };
  }

  private async serveFile(key: string, res: Response) {
    if (!key) {
      return res.status(400).send('Key is required');
    }

    try {
      const { buffer, contentType } = await this.storageService.getFile(key);
      res.set({
        'Content-Type': contentType,
        'Content-Length': buffer.length,
        'Cache-Control': 'public, max-age=31536000',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      });
      res.send(Buffer.from(buffer));
    } catch (err) {
      console.error(`Storage Proxy Error for key "${key}":`, err);
      return res.status(404).send('File not found');
    }
  }

  @Get(':folder/:subfolder/:filename')
  async getNestedFile(
    @Param('folder') folder: string,
    @Param('subfolder') subfolder: string,
    @Param('filename') filename: string,
    @Res() res: Response,
  ) {
    return this.serveFile(`${folder}/${subfolder}/${filename}`, res);
  }

  @Get(':folder/:filename')
  async getFile(
    @Param('folder') folder: string,
    @Param('filename') filename: string,
    @Res() res: Response,
  ) {
    return this.serveFile(`${folder}/${filename}`, res);
  }
}
