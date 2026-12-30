import { BadRequestException } from '@nestjs/common';

export const MINIMUM_AGE = 18;

/** Checks a YYYY-MM-DD birth date. Uses the latest date in any time zone, so nobody is refused on their birthday. */
export function assertAdult(value: unknown, now = new Date()): void {
  const text = value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : value;
  const day = typeof text === 'string' ? /^(\d{4}-\d{2}-\d{2})(?:T.*)?$/.exec(text)?.[1] : undefined;
  const parsed = day ? new Date(`${day}T00:00:00.000Z`) : null;
  const today = new Date(now.getTime() + 14 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (!day || !parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day || day < '1900-01-01' || day > today) {
    throw new BadRequestException('Enter a valid birth date.');
  }
  const latestAdult = `${Number(today.slice(0, 4)) - MINIMUM_AGE}${today.slice(4)}`;
  if (day > latestAdult) throw new BadRequestException('You must be at least 18 years old to use Vox Fans.');
}
