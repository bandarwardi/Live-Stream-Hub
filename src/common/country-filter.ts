import { BadRequestException } from '@nestjs/common';
import { isISO31661Alpha2 } from 'class-validator';

export function countryFilter(input?: string) {
  if (input === undefined || input === 'All') return undefined;
  const code = typeof input === 'string' ? input.toUpperCase() : '';
  if (!isISO31661Alpha2(code)) throw new BadRequestException('Invalid country code');
  return code;
}
