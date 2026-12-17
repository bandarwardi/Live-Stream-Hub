import { IsBoolean, IsIn, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';

export class CreatePayoutMethodDto {
  @IsIn(['bank', 'paypal', 'local_wallet'])
  type: 'bank' | 'paypal' | 'local_wallet';

  @IsString()
  @MaxLength(80)
  label: string;

  @IsObject()
  details: Record<string, string>;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;

  @IsOptional()
  @IsString()
  reauthToken?: string;

  @IsOptional()
  @IsString()
  password?: string;
}
