import { IsBoolean, IsIn, IsMongoId, IsInt, IsString, Matches, Max, Min } from 'class-validator';

export class PurchaseStoreItemDto {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{12,128}$/)
  requestId: string;

  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  expectedPrice: number;

  @IsMongoId()
  accountId: string;

  @IsString()
  expectedName: string;

  @IsIn(['frame', 'entry_effect', 'chat_bubble'])
  expectedType: string;

  @IsInt()
  @Min(0)
  @Max(3650)
  expectedDurationDays: number;

  @IsBoolean()
  expectedPermanent: boolean;

  // Zero represents no active term. A renewal must reference the term shown.
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  expectedExpiry: number;
}
