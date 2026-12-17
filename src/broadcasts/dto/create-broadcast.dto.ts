import { IsISO31661Alpha2, ValidateIf } from 'class-validator';
import { IsNotEmpty, IsString, MaxLength, IsOptional } from 'class-validator';

export class CreateBroadcastDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsISO31661Alpha2()
  countryCode?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  category: string;

  @IsString()
  @IsOptional()
  @MaxLength(500)
  description?: string;
}
