import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Injectable,
  Post,
  Put,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { InjectModel, Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { FileInterceptor } from '@nestjs/platform-express';
import { Model, Types } from 'mongoose';
import { AdminAuthGuard } from '../auth/guards/admin-auth.guard';
import { StorageService } from '../storage/storage.service';

const productTypes = ['frame', 'entry_effect', 'chat_bubble'];
export const displaySlots = [
  'back',
  'balanceCoin',
  'gift',
  'rankInfo',
  'packageCheck',
  'searchSmall',
  'levelFrame',
  'createPk',
  'chatActive',
  'all',
  'homeBanner',
  'giftFallback',
  'coin',
  'stitchChevron',
  'roomGift',
  'videoGift',
  'chatGift',
  'roseGift',
  'heartGift',
  'sparkGift',
  'crownGift',
  'rocketGift',
  'castleGift',
  'ringGift',
  'lionGift',
];

@Schema()
class Category {
  @Prop({ required: true }) name: string;
  @Prop({ default: '' }) iconUrl: string;
  @Prop({ default: true }) active: boolean;
  @Prop({ enum: productTypes }) defaultType?: string;
  _id: Types.ObjectId;
}

@Schema()
export class StoreDisplay {
  @Prop({ unique: true, required: true }) key: string;
  @Prop({ default: 0 }) revision: number;
  @Prop({ default: 'All' }) allLabel: string;
  @Prop({ type: Object, default: {} }) assets: Record<string, string>;
  @Prop({ type: [SchemaFactory.createForClass(Category)] })
  categories: Category[];
}
export const StoreDisplaySchema = SchemaFactory.createForClass(StoreDisplay);

function validateImage(value: unknown) {
  if (!value) return '';
  const prefix =
    (process.env.API_URL || 'http://localhost:3000').replace(/\/$/, '') +
    '/storage/store/display/';
  if (
    typeof value !== 'string' ||
    !value.startsWith(prefix) ||
    !/^[a-f0-9-]+\.(png|jpg|webp)$/i.test(value.slice(prefix.length))
  ) {
    throw new BadRequestException('Invalid display image');
  }
  return value;
}

function label(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 48)
    throw new BadRequestException('Invalid display label');
  return value.trim();
}

@Injectable()
export class StoreDisplayService {
  constructor(
    @InjectModel(StoreDisplay.name) private readonly model: Model<StoreDisplay>,
  ) {}

  async get() {
    const saved = await this.model.findOne({ key: 'store' }).lean().exec();
    if (saved) return saved;
    return this.model
      .findOneAndUpdate(
        { key: 'store' },
        {
          $setOnInsert: {
            key: 'store',
            revision: 0,
            allLabel: 'All',
            assets: {},
            categories: ['Frames', 'Entrance effects', 'Chat bubbles'].map(
              (name, i) => ({
                name,
                defaultType: productTypes[i],
                active: true,
                _id: new Types.ObjectId(),
              }),
            ),
          },
        },
        { upsert: true, returnDocument: 'after' },
      )
      .lean()
      .exec();
  }

  async save(input: StoreDisplay) {
    if (
      !input ||
      !Number.isSafeInteger(input.revision) ||
      !Array.isArray(input.categories) ||
      input.categories.length > 60 ||
      !input.assets ||
      typeof input.assets !== 'object' ||
      Array.isArray(input.assets)
    )
      throw new BadRequestException('Invalid display settings');
    const current = await this.get();
    const allLabel = label(input.allLabel);
    const names = new Set([allLabel.toLowerCase()]);
    const ids = new Set<string>();
    const categories = input.categories.map((row) => {
      const name = label(row?.name);
      const existing = current.categories.find(
        (c) => String(c._id) === String(row._id),
      );
      if (
        typeof row.active !== 'boolean' ||
        names.has(name.toLowerCase()) ||
        (row._id !== undefined && (!existing || ids.has(String(row._id))))
      )
        throw new BadRequestException('Invalid or duplicate category');
      names.add(name.toLowerCase());
      if (existing) ids.add(String(existing._id));
      return {
        _id: existing?._id ?? new Types.ObjectId(),
        name,
        active: row.active,
        defaultType: existing?.defaultType,
        iconUrl: validateImage(row.iconUrl),
      };
    });
    if (
      current.categories.some((c) => c.defaultType && !ids.has(String(c._id)))
    )
      throw new BadRequestException(
        'Disable default categories instead of deleting them',
      );
    const assets: Record<string, string> = {};
    for (const [key, url] of Object.entries(input.assets)) {
      if (!displaySlots.includes(key))
        throw new BadRequestException('Unknown image slot');
      if (url) assets[key] = validateImage(url);
    }
    const saved = await this.model
      .findOneAndUpdate(
        { key: 'store', revision: input.revision },
        { $set: { allLabel, categories, assets }, $inc: { revision: 1 } },
        { returnDocument: 'after', runValidators: true },
      )
      .lean()
      .exec();
    if (!saved) throw new ConflictException('Reload settings before saving');
    return saved;
  }
}

@Controller('store-display')
export class StoreDisplayController {
  constructor(
    private readonly display: StoreDisplayService,
    private readonly storage: StorageService,
  ) {}

  @Get()
  async read() {
    const config = await this.display.get();
    return {
      revision: config.revision,
      allLabel: config.allLabel,
      assets: config.assets ?? {},
      categories: config.categories.filter((c) => c.active),
    };
  }

  @Get('admin')
  @UseGuards(AdminAuthGuard)
  admin() {
    return this.display.get();
  }

  @Put('admin')
  @UseGuards(AdminAuthGuard)
  save(@Body() body: Record<string, unknown>) {
    return this.display.save(body as unknown as StoreDisplay);
  }

  @Post('admin/image')
  @UseGuards(AdminAuthGuard)
  @UseInterceptors(
    FileInterceptor('image', {
      limits: { fileSize: 3 * 1024 * 1024, files: 1 },
    }),
  )
  async upload(@UploadedFile() file: Express.Multer.File) {
    const data = file?.buffer;
    const ext =
      data?.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
        ? 'png'
        : data?.subarray(0, 3).toString('hex') === 'ffd8ff'
          ? 'jpg'
          : data?.toString('ascii', 0, 4) === 'RIFF' &&
              data.toString('ascii', 8, 12) === 'WEBP'
            ? 'webp'
            : '';
    if (!ext) throw new BadRequestException('Use PNG, JPEG or WebP');
    const url = await this.storage.uploadFile(
      {
        ...file,
        originalname: 'asset.' + ext,
        mimetype: ext === 'jpg' ? 'image/jpeg' : 'image/' + ext,
      },
      'store/display',
    );
    return { url: validateImage(url.replace(/\/\/storage\//, '/storage/')) };
  }
}
