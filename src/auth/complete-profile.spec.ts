import { AuthController } from './auth.controller';
import { UsersService } from '../users/users.service';

jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

describe('Completing a profile', () => {
  it('never changes the email, phone or images', async () => {
    const users = { updateProfile: jest.fn() };
    const profile = { username: 'member', displayName: 'Member', gender: 'Man', birthdate: '2000-01-01', countryCode: 'EG' };
    await new AuthController({} as any, users as any).completeProfile({ userId: 'me' }, {
      ...profile, email: 'someone@example.com', phone: '+201000000000', avatarUrl: 'https://x/a', coverUrl: 'https://x/b',
    } as any);
    expect(users.updateProfile).toHaveBeenCalledWith('me', profile);
  });

  it('does not save the profile of someone under 18', async () => {
    const model = { findById: jest.fn(), findByIdAndUpdate: jest.fn() };
    const service = new UsersService(model as any, {} as any, {} as any);
    const birthdate = `${new Date().getUTCFullYear() - 10}-01-01`;
    await expect(service.updateProfile('me', { birthdate } as any)).rejects.toThrow('at least 18');
    expect(model.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});
