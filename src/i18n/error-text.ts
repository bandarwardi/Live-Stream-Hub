import type { Language } from './language';
import { arabicErrors } from './arabic-errors';

/** Sentences with a value inside. The value is kept as it was sent. */
const arabicPatterns: Array<[RegExp, string]> = [
  [/^Cannot answer call in status: .+$/, 'لم تعد هذه المكالمة تنتظر الرد'],
  [/^Cannot reject call in status: .+$/, 'لم تعد هذه المكالمة تنتظر الرد'],
  [/^Gift with ID .+ not found$/, 'الهدية غير موجودة'],
  [/^Ticket with ID .+ not found$/, 'طلب الدعم غير موجود'],
  [/^Report with ID .+ not found$/, 'البلاغ غير موجود'],
  [/^Banner with ID .+ not found$/, 'الإعلان غير موجود'],
  [/^This username is already used by another account\.$/, 'اسم المستخدم هذا مستخدم في حساب آخر.'],
  [/^Invalid Firebase token: .+$/, 'انتهت صلاحية تسجيل الدخول. سجّل الدخول مرة أخرى.'],
];

/** A few shared wallet checks are written in Arabic for the admin panel. */
const englishErrors: Record<string, string> = {
  'الحساب غير متاح أو الرصيد غير كافٍ لإتمام العملية': 'Your account is unavailable or your balance is too low',
  'قيمة أو وحدة غير صالحة': 'Invalid amount or currency',
  'رصيد غير صالح': 'Invalid balance',
  'تتطلب العملية مراجعة مكافآت المستوى قبل الاسترداد': 'Level rewards must be reviewed before this refund',
};

const own = (list: Record<string, string>, key: string) => Object.prototype.hasOwnProperty.call(list, key) ? list[key] : undefined;

/** Unknown sentences are returned unchanged, so nothing is ever hidden. */
export function errorText<T>(message: T, language: Language | undefined): T {
  if (Array.isArray(message)) return message.map((item) => errorText(item, language)) as T;
  if (typeof message !== 'string' || !language) return message;
  if (language === 'en') return (own(englishErrors, message) ?? message) as T;
  return (own(arabicErrors, message)
    ?? arabicPatterns.find(([pattern]) => pattern.test(message))?.[1]
    ?? message) as T;
}
