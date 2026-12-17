import { IsOptional, IsString, MaxLength } from 'class-validator';

export class PayoutMethodReauthDto {
  @IsOptional()
  @IsString()
  @MaxLength(8192)
  reauthToken?: string;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  password?: string;
}
