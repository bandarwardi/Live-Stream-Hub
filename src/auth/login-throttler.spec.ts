import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { UsersService } from '../users/users.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';

jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

describe('Sign-in limits', () => {
  let app: INestApplication;
  const auth = {
    adminLogin: jest.fn().mockResolvedValue({}),
    firebaseLogin: jest.fn().mockResolvedValue({}),
    linkFirebaseProvider: jest.fn().mockResolvedValue({}),
    logout: jest.fn().mockResolvedValue({}),
  };

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60000, limit: 10 }])],
      controllers: [AuthController],
      providers: [{ provide: AuthService, useValue: auth }, { provide: UsersService, useValue: {} }],
    }).overrideGuard(JwtAuthGuard).useValue({
      canActivate: (context: any) => {
        context.switchToHttp().getRequest().user = { userId: 'member' };
        return true;
      },
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(() => app.close());

  const send = (path: string, ip: string) =>
    request(app.getHttpServer()).post(path).set('X-Real-IP', ip).send({ token: 'value' });

  it.each(['/auth/admin/login', '/auth/firebase', '/auth/link-provider'])(
    'refuses the sixth attempt on %s without affecting another client',
    async (path) => {
      for (let attempt = 0; attempt < 5; attempt++) await send(path, '203.0.113.1').expect(200);
      await send(path, '203.0.113.1').expect(429);
      await send(path, '203.0.113.2').expect(200);
    },
  );

  it('falls back to the connection address when the header is not an address', async () => {
    for (let attempt = 0; attempt < 5; attempt++) await send('/auth/firebase', `invalid-${attempt}`).expect(200);
    await send('/auth/firebase', 'invalid-5').expect(429);
  });

  it('leaves other auth routes unlimited', async () => {
    for (let attempt = 0; attempt < 12; attempt++) await send('/auth/logout', '203.0.113.1').expect(200);
  });
});
