import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { SettingsService } from './settings.service';
import { CreateSettingDto } from './dto/create-setting.dto';
import { UpdateSettingDto } from './dto/update-setting.dto';
import { AdminAuthGuard } from '../auth/guards/admin-auth.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { isPkRuleKey } from '../broadcasts/pk-rules';
import { PK_VIDEO_ROLLOUT_KEY } from '../broadcasts/pk-rollout';

@Controller('settings')
export class SettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  @UseGuards(AdminAuthGuard)
  @Post('admin')
  create(@Body() createSettingDto: CreateSettingDto) {
    if (isPkRuleKey(createSettingDto.key) || createSettingDto.key === PK_VIDEO_ROLLOUT_KEY) throw new ConflictException('Use the audited video PK endpoint');
    if (createSettingDto.key === 'withdrawal_policy') {
      throw new ConflictException('Use the audited withdrawal policy endpoint');
    }
    return this.settingsService.create(createSettingDto);
  }

  @UseGuards(AdminAuthGuard)
  @Get('admin')
  findAll() {
    return this.settingsService.findAll();
  }

  // Public endpoint for app config, but optionally protect with JwtAuthGuard
  @Get(':key')
  findOne(@Param('key') key: string) {
    if (key === PK_VIDEO_ROLLOUT_KEY) throw new NotFoundException();
    return this.settingsService.findByKey(key);
  }

  @UseGuards(AdminAuthGuard)
  @Patch('admin/:key')
  update(
    @Param('key') key: string,
    @Body() updateSettingDto: UpdateSettingDto,
  ) {
    if (isPkRuleKey(key) || key === PK_VIDEO_ROLLOUT_KEY || (updateSettingDto.key !== undefined && updateSettingDto.key !== key)) {
      throw new ConflictException('Use the audited video PK rules endpoint');
    }
    if (key === 'withdrawal_policy') {
      throw new ConflictException('Use the audited withdrawal policy endpoint');
    }
    return this.settingsService.update(key, updateSettingDto);
  }

  @UseGuards(AdminAuthGuard)
  @Delete('admin/:key')
  remove(@Param('key') key: string) {
    if (isPkRuleKey(key) || key === PK_VIDEO_ROLLOUT_KEY) throw new ConflictException('Video PK settings cannot be removed');
    if (key === 'withdrawal_policy') {
      throw new ConflictException('The withdrawal policy cannot be removed');
    }
    return this.settingsService.remove(key);
  }
}
