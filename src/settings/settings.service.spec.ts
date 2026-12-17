import { Test, TestingModule } from '@nestjs/testing';
import { SettingsService } from './settings.service';
import { getModelToken } from '@nestjs/mongoose';
import { Setting } from './schemas/setting.schema';

describe('SettingsService', () => {
  let service: SettingsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SettingsService,
        { provide: getModelToken(Setting.name), useValue: {} },
      ],
    }).compile();

    service = module.get<SettingsService>(SettingsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
