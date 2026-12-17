import { BadRequestException } from '@nestjs/common';

export const PK_RULE_KEYS = ['pk_duration_seconds', 'pk_victory_bonus_percent', 'pk_mvp_xp_bonus', 'pk_streak_rewards', 'pk_video_rules_version'] as const;
export const isPkRuleKey = (key: unknown) => typeof key === 'string' && (PK_RULE_KEYS as readonly string[]).includes(key);
export type VideoPkRules = {
  version: number; durationSeconds: number; victoryBonusPercent: number; mvpXpBonus: number;
  streakRewards: Array<{ streak: number; diamonds: number; xp: number; badge?: string | null; label?: string }>;
};

export function validateVideoPkRules(value: VideoPkRules): VideoPkRules {
  const integer = (n: unknown, min: number, max: number) => Number.isSafeInteger(n) && Number(n) >= min && Number(n) <= max;
  if (!value || !integer(value.version, 0, Number.MAX_SAFE_INTEGER) || !integer(value.durationSeconds, 1, 86400) ||
      !Number.isFinite(value.victoryBonusPercent) || value.victoryBonusPercent < 0 || value.victoryBonusPercent > 100 ||
      !integer(value.mvpXpBonus, 0, 1000000) || !Array.isArray(value.streakRewards) || value.streakRewards.length > 100) {
    throw new BadRequestException('Invalid video PK rules');
  }
  const seen = new Set<number>();
  const streakRewards = value.streakRewards.map(r => {
    if (!r || !integer(r.streak, 1, 1000000) || seen.has(r.streak) || !integer(r.diamonds, 0, 1000000) ||
        !integer(r.xp, 0, 1000000) || (r.badge != null && (typeof r.badge !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(r.badge))) ||
        (r.label != null && (typeof r.label !== 'string' || r.label.length > 120))) throw new BadRequestException('Invalid PK streak reward');
    seen.add(r.streak);
    return { streak: r.streak, diamonds: r.diamonds, xp: r.xp, badge: r.badge || null, label: r.label?.trim() || '' };
  });
  return { version: value.version, durationSeconds: value.durationSeconds, victoryBonusPercent: value.victoryBonusPercent,
    mvpXpBonus: value.mvpXpBonus, streakRewards: streakRewards.sort((a, b) => a.streak - b.streak) };
}
