import { IsISO31661Alpha2, ValidateIf } from 'class-validator';
import {
  IsNotEmpty,
  IsString,
  MaxLength,
  IsOptional,
  IsNumber,
  IsIn,
} from 'class-validator';

export class CreateVoiceRoomDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsISO31661Alpha2()
  countryCode?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsIn(['pk'])
  intent?: 'pk';

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  category: string;

  @IsNumber()
  @IsOptional()
  @IsIn([4, 8, 12])
  maxSeats?: number;

  @IsString()
  @IsOptional()
  coverUrl?: string;

  @IsString()
  @IsOptional()
  @MaxLength(500)
  description?: string;
}
