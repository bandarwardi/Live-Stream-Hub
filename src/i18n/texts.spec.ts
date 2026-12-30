import { of, lastValueFrom } from 'rxjs';
import { NotificationType } from '../notifications/schemas/notification.schema';
import { errorText } from './error-text';
import { readLanguage } from './language';
import { arabicCount, noticeText } from './notification-text';
import { SocketLanguageInterceptor } from './socket-language.interceptor';

const count = (value: number) => arabicCount(value, 'واحد', 'اثنان', 'قليل', 'كثير', 'مفرد');

describe('language texts', () => {
  it('accepts only the two supported languages', () => {
    expect(readLanguage('ar')).toBe('ar');
    expect(readLanguage('en')).toBe('en');
    expect(readLanguage(['ar'])).toBeUndefined();
    expect(readLanguage({ $ne: null })).toBeUndefined();
  });

  it('leaves errors untouched for clients that send no language', () => {
    expect(errorText('Broadcast not found', undefined)).toBe('Broadcast not found');
    expect(errorText('قيمة أو وحدة غير صالحة', undefined)).toBe('قيمة أو وحدة غير صالحة');
  });

  it('translates known errors, lists and sentences with values', () => {
    expect(errorText('Broadcast not found', 'ar')).toBe('البث غير موجود');
    expect(errorText(['Enter a valid email address.', 'unknown'], 'ar')).toEqual(['أدخل بريدًا إلكترونيًا صحيحًا.', 'unknown']);
    expect(errorText('Cannot answer call in status: ended', 'ar')).toBe('لم تعد هذه المكالمة تنتظر الرد');
    expect(errorText('قيمة أو وحدة غير صالحة', 'en')).toBe('Invalid amount or currency');
    expect(errorText('constructor', 'ar')).toBe('constructor');
  });

  it('uses the Arabic plural rules', () => {
    expect([1, 2, 3, 10, 11, 99, 100, 103].map(count)).toEqual([
      'واحد', 'اثنان', '3 قليل', '10 قليل', '11 كثير', '99 كثير', '100 مفرد', '103 قليل',
    ]);
  });

  it('builds an Arabic notice from its data and keeps the saved text without it', () => {
    const saved = { title: 'New gift 🎁', message: 'Mona sent you Rose.', type: NotificationType.GIFT_RECEIVED, sender: { displayName: 'Mona' } };
    expect(noticeText({ ...saved, data: { giftName: 'Rose' } }, 'ar').message).toBe('هدية من Mona: Rose.');
    expect(noticeText({ ...saved, data: {} }, 'ar').message).toBe(saved.message);
    expect(noticeText({ ...saved, data: { giftName: 'Rose' } }, undefined).message).toBe(saved.message);
    expect(noticeText({ title: 'a', message: 'b', type: NotificationType.WITHDRAWAL_UPDATED, data: { status: 'paid' } }, 'ar').title).toBe('تم دفع السحب');
  });

  it('translates only failed socket replies', async () => {
    const run = (reply: unknown, language?: string) => lastValueFrom(new SocketLanguageInterceptor().intercept(
      { switchToWs: () => ({ getClient: () => ({ handshake: { auth: { language } } }) }) } as any, { handle: () => of(reply) },
    ));
    expect(await run({ status: 'error', message: 'Invalid room ID' }, 'ar')).toEqual({ status: 'error', message: 'الغرفة غير صحيحة' });
    expect(await run({ status: 'error', message: 'Invalid room ID' })).toEqual({ status: 'error', message: 'Invalid room ID' });
    const sent = { status: 'sent', message: { text: 'Invalid room ID' } };
    expect(await run(sent, 'ar')).toBe(sent);
  });
});
