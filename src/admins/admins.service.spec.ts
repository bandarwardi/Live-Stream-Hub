import { Test, TestingModule } from '@nestjs/testing';
import { AdminsService } from './admins.service';
import { getModelToken } from '@nestjs/mongoose';
import { Admin } from './schemas/admin.schema';

describe('AdminsService', () => {
  let service: AdminsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminsService,
        { provide: getModelToken(Admin.name), useValue: {} },
      ],
    }).compile();

    service = module.get<AdminsService>(AdminsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
