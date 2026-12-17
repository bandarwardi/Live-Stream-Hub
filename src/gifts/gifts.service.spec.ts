import { Test, TestingModule } from '@nestjs/testing';
import { GiftsService } from './gifts.service';
import { getModelToken } from '@nestjs/mongoose';
import { Gift } from './schemas/gift.schema';

describe('GiftsService', () => {
  let service: GiftsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GiftsService,
        { provide: getModelToken(Gift.name), useValue: {} },
      ],
    }).compile();

    service = module.get<GiftsService>(GiftsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
