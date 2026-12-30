import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { map } from 'rxjs';
import type { Socket } from 'socket.io';
import { errorText } from './error-text';
import { readLanguage } from './language';

/** Socket replies carry their own error text, so they are translated where they leave the gateway. */
@Injectable()
export class SocketLanguageInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const language = readLanguage(context.switchToWs().getClient<Socket>().handshake?.auth?.language);
    return next.handle().pipe(
      map((reply) => reply?.status === 'error' && reply.message
        ? { ...reply, message: errorText(reply.message, language) }
        : reply),
    );
  }
}
