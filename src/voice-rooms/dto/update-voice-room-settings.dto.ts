import { IsISO31661Alpha2, ValidateIf, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { ROOM_THEMES } from '../room-themes';

export class UpdateVoiceRoomSettingsDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsISO31661Alpha2()
  countryCode?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  @IsOptional()
  title?: string;

  @IsString()
  @IsIn(ROOM_THEMES.map((theme) => theme.id))
  @IsOptional()
  themeId?: string;
}
