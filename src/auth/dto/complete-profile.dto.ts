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
  @Length(3, 20, { message: 'اسم المستخدم يجب أن يكون بين 3 و 20 حرفاً' })
  @Matches(/^[a-z0-9_]+$/, {
    message:
      'اسم المستخدم يجب أن يحتوي على أحرف إنجليزية صغيرة، أرقام، وشرطة سفلية فقط',
  })
  @NotContains('admin', { message: 'اسم المستخدم غير متاح' })
  @NotContains('support', { message: 'اسم المستخدم غير متاح' })
  username: string;

  @IsOptional()
  @IsEmail({}, { message: 'البريد الإلكتروني غير صحيح' })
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
  @Length(2, 50, { message: 'الاسم يجب أن يكون بين 2 و 50 حرفاً' })
  displayName?: string;

  @IsOptional()
  @IsString()
  gender?: string;

  @IsOptional()
  @IsString()
  birthdate?: Date;

  @IsOptional()
  @IsString()
  @Length(0, 300, { message: 'النبذة يجب أن تكون أقل من 300 حرف' })
  bio?: string;
}
