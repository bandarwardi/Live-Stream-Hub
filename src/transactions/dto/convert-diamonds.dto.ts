import { IsBoolean, IsInt, Min, IsMongoId, IsString, Matches } from 'class-validator';

export class QuoteDto {
  @IsMongoId() accountId: string;
  @IsInt() @Min(1) diamonds: number;
}

export class ConvertDiamondsDto extends QuoteDto {
  @IsString() @Matches(/^[a-zA-Z0-9_-]{12,128}$/) requestId: string;
  @IsInt() @Min(1) version: number;
  @IsInt() @Min(1) coins: number;
}

export class ConversionPolicyDto {
  @IsInt() @Min(0) version: number;
  @IsBoolean() enabled: boolean;
  @IsInt() @Min(1) rateDiamonds: number;
  @IsInt() @Min(1) rateCoins: number;
  @IsInt() @Min(1) minimum: number;
  @IsInt() @Min(1) maximum: number;
  @IsInt() @Min(1) dailyLimit: number;
}
