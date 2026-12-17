import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Header,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFiles,
  BadRequestException,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { StoreService } from './store.service';
import { CreateStoreItemDto } from './dto/create-store-item.dto';
import { UpdateStoreItemDto } from './dto/update-store-item.dto';
import { AdminAuthGuard } from '../auth/guards/admin-auth.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { StorageService } from '../storage/storage.service';
import { PurchaseStoreItemDto } from './dto/purchase-store-item.dto';
import { GiftStoreItemDto } from './dto/gift-store-item.dto';
import { AdminGrantInventoryDto, AdminRevokeInventoryDto, AdminResolveLegacyInventoryDto } from './dto/admin-inventory.dto';
import { SuperAdminGuard } from '../auth/guards/super-admin.guard';

@Controller('store')
export class StoreController {
  constructor(
    private readonly storeService: StoreService,
    private readonly storageService: StorageService,
  ) {}

  @UseGuards(AdminAuthGuard)
  @Post('admin')
  @UseInterceptors(
    FileFieldsInterceptor([
      { name: 'image', maxCount: 1 },
      { name: 'animation', maxCount: 1 },
    ]),
  )
  async create(
    @Body() createStoreItemDto: CreateStoreItemDto,
    @UploadedFiles()
    files: {
      image?: Express.Multer.File[];
      animation?: Express.Multer.File[];
    },
  ) {
    const imageFile = files?.image?.[0];
    if (!imageFile) {
      throw new BadRequestException('Store item image is required');
    }
    // Parse numeric/boolean values from FormData
    createStoreItemDto.price = Number(createStoreItemDto.price);
    createStoreItemDto.durationDays = Number(createStoreItemDto.durationDays);
    if (createStoreItemDto.isActive !== undefined) {
      createStoreItemDto.isActive = String(createStoreItemDto.isActive) === 'true';
    }

    const imageUrl = await this.storageService.uploadFile(imageFile, 'store');

    let animationUrl: string | undefined = createStoreItemDto.animationUrl;
    const animationFile = files?.animation?.[0];
    if (animationFile) {
      animationUrl = await this.storageService.uploadFile(animationFile, 'store/animations');
    }

    return this.storeService.create(createStoreItemDto, imageUrl, animationUrl);
  }

  @UseGuards(AdminAuthGuard)
  @Get('admin')
  findAllForAdmin() {
    return this.storeService.findAllForAdmin();
  }

  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  @Get('admin/inventory/:userId')
  @Header('Cache-Control', 'private, no-store')
  getAdminInventory(@Param('userId') userId: string, @Query('page') page?: string) {
    const pageNum = parseInt(page || '1', 10);
    if (!Number.isSafeInteger(pageNum) || pageNum < 1) throw new BadRequestException('Invalid inventory page');
    return this.storeService.getAdminInventory(userId, pageNum);
  }

  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  @Post('admin/inventory/grant')
  grantInventoryItem(@Req() req: Request, @Body() dto: AdminGrantInventoryDto) {
    const actorId = (req as any).user?.userId;
    if (!actorId) throw new BadRequestException('Administrator not authenticated');
    return this.storeService.adminGrantInventory(actorId, dto);
  }

  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  @Post('admin/inventory/:inventoryItemId/revoke')
  revokeInventoryItem(@Req() req: Request, @Param('inventoryItemId') inventoryItemId: string, @Body() dto: AdminRevokeInventoryDto) {
    const actorId = (req as any).user?.userId;
    if (!actorId) throw new BadRequestException('Administrator not authenticated');
    return this.storeService.adminRevokeInventory(actorId, inventoryItemId, dto);
  }

  @UseGuards(AdminAuthGuard, SuperAdminGuard)
  @Post('admin/inventory/resolve-legacy')
  resolveLegacyInventory(@Req() req: Request, @Body() dto: AdminResolveLegacyInventoryDto) {
    const actorId = (req as any).user?.userId;
    if (!actorId) throw new BadRequestException('Administrator not authenticated');
    return this.storeService.adminResolveLegacyInventory(actorId, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Get('inventory/me')
  @Header('Cache-Control', 'private, no-store')
  getMyInventory(@Req() req: Request) {
    const userId = (req as any).user?.userId;
    if (!userId) throw new BadRequestException('User not authenticated');
    return this.storeService.getInventory(userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get('receipts/:requestId')
  @Header('Cache-Control', 'private, no-store')
  getPurchaseReceipt(@Param('requestId') requestId: string, @Req() req: Request) {
    const userId = (req as any).user?.userId;
    if (!userId) throw new BadRequestException('User not authenticated');
    return this.storeService.purchaseReceipt(userId, requestId);
  }

  @Get()
  findAllActive() {
    return this.storeService.findAllActive();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.storeService.findById(id);
  }

  @UseGuards(AdminAuthGuard)
  @Patch('admin/:id')
  @UseInterceptors(
    FileFieldsInterceptor([
      { name: 'image', maxCount: 1 },
      { name: 'animation', maxCount: 1 },
    ]),
  )
  async update(
    @Param('id') id: string,
    @Body() updateStoreItemDto: UpdateStoreItemDto,
    @UploadedFiles()
    files?: {
      image?: Express.Multer.File[];
      animation?: Express.Multer.File[];
    },
  ) {
    let imageUrl: string | undefined;
    const imageFile = files?.image?.[0];
    if (imageFile) {
      imageUrl = await this.storageService.uploadFile(imageFile, 'store');
    }

    let animationUrl: string | undefined = updateStoreItemDto.animationUrl;
    const animationFile = files?.animation?.[0];
    if (animationFile) {
      animationUrl = await this.storageService.uploadFile(animationFile, 'store/animations');
    }
    
    // Parse numeric/boolean values from FormData if present
    if (updateStoreItemDto.price !== undefined) updateStoreItemDto.price = Number(updateStoreItemDto.price);
    if (updateStoreItemDto.durationDays !== undefined) updateStoreItemDto.durationDays = Number(updateStoreItemDto.durationDays);
    if (updateStoreItemDto.isActive !== undefined) {
      updateStoreItemDto.isActive = String(updateStoreItemDto.isActive) === 'true';
    }

    return this.storeService.update(id, updateStoreItemDto, imageUrl, animationUrl);
  }

  @UseGuards(AdminAuthGuard)
  @Delete('admin/:id')
  remove(@Param('id') id: string) {
    return this.storeService.remove(id);
  }

  // ─── User endpoints ───────────────────────────────────────────

  @UseGuards(JwtAuthGuard)
  @Post('buy/:id')
  buyItem(@Param('id') id: string, @Body() dto: PurchaseStoreItemDto, @Req() req: Request) {
    const userId = (req as any).user?.userId;
    if (!userId) throw new BadRequestException('User not authenticated');
    return this.storeService.submitOrder(userId, id, dto, 'purchase');
  }

  @UseGuards(JwtAuthGuard)
  @Post('renew/:id')
  renewItem(@Param('id') id: string, @Body() dto: PurchaseStoreItemDto, @Req() req: Request) {
    const userId = (req as any).user?.userId;
    if (!userId) throw new BadRequestException('User not authenticated');
    return this.storeService.submitOrder(userId, id, dto, 'renewal');
  }

  @UseGuards(JwtAuthGuard)
  @Post('gift/:id')
  giftItem(@Param('id') id: string, @Body() dto: GiftStoreItemDto, @Req() req: Request) {
    const userId = (req as any).user?.userId;
    if (!userId) throw new BadRequestException('User not authenticated');
    return this.storeService.submitOrder(userId, id, dto, 'gift', dto.recipientId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('equip/:id')
  equipItem(@Param('id') id: string, @Req() req: Request) {
    const userId = (req as any).user?.userId;
    if (!userId) throw new BadRequestException('User not authenticated');
    return this.storeService.equipItem(userId, id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('unequip/:type')
  unequipItem(
    @Param('type') type: 'frame' | 'entry_effect' | 'chat_bubble',
    @Req() req: Request,
  ) {
    const userId = (req as any).user?.userId;
    if (!userId) throw new BadRequestException('User not authenticated');
    return this.storeService.unequipItem(userId, type);
  }
}
