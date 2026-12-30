import { NotificationType } from '../notifications/schemas/notification.schema';
import type { Language } from './language';

type Notice = {
  type?: string;
  title: string;
  message: string;
  data?: Record<string, any>;
  sender?: unknown;
};

/** Arabic counts: 1 and 2 have their own word, 3-10 the plural, 11-99 the accusative, the rest the singular. */
export function arabicCount(count: number, one: string, two: string, few: string, many: string, other: string) {
  if (count === 1) return one;
  if (count === 2) return two;
  const rest = count % 100;
  return `${count.toLocaleString('en-US')} ${rest >= 3 && rest <= 10 ? few : rest >= 11 ? many : other}`;
}

const diamonds = (count: number) => arabicCount(count, 'ماسة واحدة', 'ماستان', 'ماسات', 'ماسة', 'ماسة');
const coins = (count: number) => arabicCount(count, 'عملة واحدة', 'عملتان', 'عملات', 'عملة', 'عملة');
const days = (count: number) => arabicCount(count, 'يوم واحد', 'يومين', 'أيام', 'يومًا', 'يوم');

const withdrawals: Record<string, [string, string]> = {
  pending: ['تم استلام طلب السحب', 'وصلنا طلب السحب الخاص بك.'],
  under_review: ['طلب السحب قيد المراجعة', 'نراجع طلب السحب الخاص بك الآن.'],
  approved: ['تمت الموافقة على السحب', 'تمت الموافقة على طلبك وسينتقل إلى الدفع.'],
  processing: ['بدأ الدفع', 'مبلغ السحب في الطريق إليك.'],
  paid: ['تم دفع السحب', 'تأكد دفع مبلغ السحب.'],
  rejected: ['رُفض طلب السحب', 'رُفض طلب السحب. افتح التفاصيل لمعرفة حالته.'],
  cancelled: ['أُلغي طلب السحب', 'أُلغي طلب السحب وعادت الماسات إلى رصيدك.'],
  failed: ['تعذّر السحب', 'لم يكتمل الدفع وعادت الماسات إلى رصيدك.'],
  reconciliation_required: ['نتحقق من الدفع', 'لم تتأكد نتيجة الدفع بعد، وسيبقى طلبك قيد المراجعة.'],
};

function arabic({ type, data = {}, sender }: Notice): [string, string] | undefined {
  const from = sender as { displayName?: string; username?: string } | null | undefined;
  const name = from?.displayName || from?.username;
  switch (type) {
    case NotificationType.LEVEL_UP:
      return data.level ? ['مستوى جديد! 🌟', `تهانينا! وصلت إلى المستوى ${data.level}.`] : undefined;
    case NotificationType.GIFT_RECEIVED:
      return name && data.giftName ? ['هدية جديدة 🎁', `هدية من ${name}: ${data.giftName}.`] : undefined;
    case NotificationType.PK_INVITE:
      return name ? ['دعوة إلى تحدي PK ⚔️', `دعوة من ${name} إلى تحدي PK مباشر.`] : undefined;
    case NotificationType.NEW_FOLLOWER:
      return name ? ['متابع جديد 👤', `متابعة جديدة من ${name}.`] : undefined;
    case NotificationType.STORE_ITEM_GIFTED:
      return name && data.itemName
        ? ['وصلتك هدية من المتجر', `هدية من ${name}: ${data.itemName}. تجدها الآن في «مقتنياتي».`] : undefined;
    case NotificationType.STORE_ITEM_EXPIRING:
      return data.itemName && data.daysRemaining
        ? ['عنصر من المتجر يوشك على الانتهاء', `ينتهي ${data.itemName} خلال ${days(data.daysRemaining)}. جدّده من «مقتنياتي».`] : undefined;
    case NotificationType.DIAMONDS_CONVERTED:
      return data.diamonds && data.coins
        ? ['اكتمل التحويل', `تحويل الماسات إلى عملات: ${diamonds(data.diamonds)} ← ${coins(data.coins)}.`] : undefined;
    case NotificationType.EARNINGS_AVAILABLE:
      return data.eligibleDiamonds
        ? ['أرباح جديدة متاحة', `أصبح متاحًا للسحب: ${diamonds(data.eligibleDiamonds)}.`] : undefined;
    case NotificationType.WITHDRAWAL_UPDATED:
      return withdrawals[data.status];
    default:
      return undefined;
  }
}

/** Texts are rebuilt from type and data; a notice without enough data keeps the text it was saved with. */
export function noticeText(notice: Notice, language: Language | undefined): { title: string; message: string } {
  const text = language === 'ar' ? arabic(notice) : undefined;
  return text ? { title: text[0], message: text[1] } : { title: notice.title, message: notice.message };
}

export function callText(type: string, language: Language | undefined) {
  if (language === 'ar') return type === 'video' ? 'مكالمة فيديو واردة' : 'مكالمة صوتية واردة';
  return type === 'video' ? 'Incoming video call' : 'Incoming voice call';
}

export function messagePreview(type: string | undefined, text: string, giftName: string | undefined, language: Language | undefined) {
  const ar = language === 'ar';
  switch (type) {
    case 'image': return ar ? '📸 صورة' : '📸 Sent you an image';
    case 'video': return ar ? '🎥 فيديو' : '🎥 Sent you a video';
    case 'audio': return ar ? '🎵 رسالة صوتية' : '🎵 Sent you a voice message';
    case 'gift': return ar ? `🎁 هدية: ${giftName}` : `🎁 Sent you a gift: ${giftName}`;
    default: return text;
  }
}
