import { IsBoolean, IsInt, IsMongoId, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

export class AdminGrantInventoryDto {
  @IsMongoId()
  userId: string;

  @IsMongoId()
  storeItemId: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{12,128}$/)
  requestId: string;

  @IsString()
  @Matches(/\S/)
  @MaxLength(255)
  reason: string;
}

export class AdminRevokeInventoryDto {
  @IsMongoId()
  userId: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{12,128}$/)
  requestId: string;

  @IsString()
  @Matches(/\S/)
  @MaxLength(255)
  reason: string;
}

export class AdminResolveLegacyInventoryDto {
  @IsMongoId()
  userId: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  inventoryIndex?: number;

  @IsOptional()
  @IsMongoId()
  inventoryItemId?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-f0-9]{64}$/i)
  fingerprint?: string;

  @IsOptional()
  @IsMongoId()
  storeItemId?: string;

  @IsOptional()
  @IsString()
  unlockedAt?: string;

  @IsBoolean()
  isPermanent: boolean;

  @IsInt()
  @Min(0)
  @Max(3650)
  durationDays: number;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{12,128}$/)
  requestId: string;

  @IsString()
  @Matches(/\S/)
  @MaxLength(255)
  reason: string;
}
