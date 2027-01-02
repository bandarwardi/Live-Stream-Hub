import { JwtService } from '@nestjs/jwt';
import { Logger } from '@nestjs/common';
import { WsJwtGuard } from './ws-jwt.guard';
import { ChatGateway } from '../chat.gateway';

const secret = 'guard-spec-secret';
const userId = '507f1f77bcf86cd799439011';
const jwt = new JwtService({});
const config = { get: () => secret };
const account = { username: 'member', displayName: 'Member', avatarUrl: '' };

const sign = (expiresIn: number, sub = userId, key = secret) => jwt.sign({ sub, username: 'member' }, { secret: key, expiresIn });
const socket = (token: string | undefined, data: Record<string, unknown> = {}) =>
  ({ id: 'socket-1', handshake: { auth: { token }, headers: {} }, data, join: jest.fn(), disconnect: jest.fn() }) as any;
const connected = (token: string) => socket(token, { user: { userId } });
const run = (client: any, user: any = account) =>
  new WsJwtGuard(jwt, config as any, { findById: jest.fn().mockResolvedValue(user) } as any)
    .canActivate({ switchToWs: () => ({ getClient: () => client }) } as any);

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'error').mockImplementation();
  jest.spyOn(Logger.prototype, 'log').mockImplementation();
});
afterAll(() => jest.restoreAllMocks());

describe('WsJwtGuard', () => {
  it('keeps an authenticated connection working after its token expires', async () => {
    const client = connected(sign(-60));
    await expect(run(client)).resolves.toBe(true);
    expect(client.data.user).toMatchObject({ userId, username: 'member' });
  });

  it('accepts a valid token before the connection handler has finished', async () => {
    await expect(run(socket(sign(60)))).resolves.toBe(true);
  });

  it('refuses an expired token on a connection that was never authenticated', async () => {
    await expect(run(socket(sign(-60)))).rejects.toThrow('Unauthorized');
  });

  it.each([
    ['a missing token', () => connected(undefined as any)],
    ['a token signed with another secret', () => connected(sign(60, userId, 'other-secret'))],
    ['a token that belongs to another user', () => connected(sign(60, '507f1f77bcf86cd799439012'))],
  ])('refuses %s on an authenticated connection', async (_name, client) => {
    await expect(run(client())).rejects.toThrow('Unauthorized');
  });

  it.each([
    ['removed', null],
    ['banned', { ...account, isBanned: true }],
    ['deleted', { ...account, isDeleted: true }],
  ])('refuses a %s account at once', async (_name, user) => {
    await expect(run(connected(sign(60)), user)).rejects.toThrow('Unauthorized');
  });
});

describe('ChatGateway.handleConnection', () => {
  const connect = async (token: string, user: any = account) => {
    const client = socket(token);
    const gateway = Object.assign(Object.create(ChatGateway.prototype), {
      logger: new Logger('spec'), jwtService: jwt, configService: config, userSockets: new Map(),
      usersService: { findById: jest.fn().mockResolvedValue(user) },
    });
    await gateway.handleConnection(client);
    return client;
  };

  it('still refuses to open a connection with an expired token', async () => {
    const client = await connect(sign(-60));
    expect(client.disconnect).toHaveBeenCalled();
    expect(client.data.user).toBeUndefined();
  });

  it('opens a connection for an active account', async () => {
    const client = await connect(sign(60));
    expect(client.disconnect).not.toHaveBeenCalled();
    expect(client.data.user.userId).toBe(userId);
  });

  it.each([['banned', { isBanned: true }], ['deleted', { isDeleted: true }]])('refuses a %s account', async (_name, flags) => {
    const client = await connect(sign(60), { ...account, ...flags });
    expect(client.disconnect).toHaveBeenCalled();
    expect(client.data.user).toBeUndefined();
  });
});
