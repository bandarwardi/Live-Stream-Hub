import { IsIn, IsInt, IsMongoId, IsString, Matches, MaxLength, NotEquals } from 'class-validator';

export class RefundDto {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{12,128}$/)
  requestId: string;

  @IsString()
  @Matches(/\S/)
  @MaxLength(255)
  description: string;
}

export class AdminAdjustmentDto extends RefundDto {
  @IsMongoId()
  user: string;

  @IsInt()
  @NotEquals(0)
  amount: number;

  @IsIn(['coins', 'diamonds'])
  currency: 'coins' | 'diamonds';
}
