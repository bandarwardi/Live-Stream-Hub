import { IsISO31661Alpha2, ValidateIf } from 'class-validator';
import {
  IsString,
  IsOptional,
  IsEmail,
  Matches,
  Length,
  NotContains,
} from 'class-validator';

export class CompleteProfileDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsISO31661Alpha2()
  countryCode?: string;

  @IsString()
  @Length(3, 20, { message: 'Username must be 3 to 20 characters.' })
  @Matches(/^[a-z0-9_]+$/, {
    message:
      'Username can only use lowercase English letters, numbers and underscores.',
  })
  @NotContains('admin', { message: 'This username is not available.' })
  @NotContains('support', { message: 'This username is not available.' })
  username: string;

  @IsOptional()
  @IsEmail({}, { message: 'Enter a valid email address.' })
  email?: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsString()
  avatarUrl?: string;

  @IsOptional()
  @IsString()
  coverUrl?: string;

  @IsOptional()
  @IsString()
  @Length(2, 50, { message: 'Display name must be 2 to 50 characters.' })
  displayName?: string;

  @IsOptional()
  @IsString()
  gender?: string;

  @IsOptional()
  @IsString()
  birthdate?: Date;

  @IsOptional()
  @IsString()
  @Length(0, 300, { message: 'Bio must be 300 characters or fewer.' })
  bio?: string;
}
