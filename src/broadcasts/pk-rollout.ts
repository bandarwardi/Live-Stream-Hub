import { BadRequestException } from '@nestjs/common';

export const PK_VIDEO_ROLLOUT_KEY = 'pk_video_rollout';
export type PkRolloutPolicy = { version: number; mode: 'disabled' | 'allowlist' | 'all'; userIds: string[] };
export const DEFAULT_PK_ROLLOUT: PkRolloutPolicy = { version: 0, mode: 'disabled', userIds: [] };

export function validatePkRollout(value: PkRolloutPolicy): PkRolloutPolicy {
  if (!value || !Number.isSafeInteger(value.version) || value.version < 0 ||
      !['disabled', 'allowlist', 'all'].includes(value.mode) || !Array.isArray(value.userIds) ||
      value.userIds.length > 5000 || value.userIds.some(id => typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id))) {
    throw new BadRequestException('Invalid video PK rollout policy');
  }
  const userIds = [...new Set(value.userIds.map(id => id.toLowerCase()))].sort();
  if (value.mode === 'allowlist' && !userIds.length) throw new BadRequestException('Allowlist cannot be empty');
  return { version: value.version, mode: value.mode, userIds };
}

export function readPkRollout(value: unknown): PkRolloutPolicy {
  try { return validatePkRollout(value as PkRolloutPolicy); }
  catch { return { ...DEFAULT_PK_ROLLOUT, userIds: [] }; }
}

export function permitsPkHost(policy: PkRolloutPolicy, userId: string) {
  return policy.mode === 'all' || (policy.mode === 'allowlist' && policy.userIds.includes(userId.toLowerCase()));
}
