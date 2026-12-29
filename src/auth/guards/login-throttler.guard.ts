import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { isIP } from 'net';

/**
 * Limits sign-in attempts per client address.
 *
 * The server runs behind Railway's edge, so `req.ip` is the proxy's address and
 * would put every user in one bucket. The edge overwrites `X-Real-IP` with the
 * address it sees, so a client cannot choose its own value.
 */
@Injectable()
export class LoginThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const header = req.headers?.['x-real-ip'];
    const address = typeof header === 'string' ? header.trim() : '';
    return isIP(address) ? address : req.ip;
  }
}
