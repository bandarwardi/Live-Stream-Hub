import { Test, TestingModule } from '@nestjs/testing';
import { LevelsService } from './levels.service';
import { getModelToken } from '@nestjs/mongoose';
import { Level } from './schemas/level.schema';
import { UsersService } from '../users/users.service';

describe('LevelsService', () => {
  let service: LevelsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LevelsService,
        { provide: getModelToken(Level.name), useValue: {} },
        { provide: UsersService, useValue: {} },
      ],
    }).compile();

    service = module.get<LevelsService>(LevelsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
