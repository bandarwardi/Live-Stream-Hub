import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { errorText } from '../../i18n/error-text';
import { LANGUAGE_HEADER, readLanguage } from '../../i18n/language';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    if (!(exception instanceof HttpException)) {
      console.error('Unhandled Exception at ' + request.method + ' ' + request.url + ':', exception);
    }

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const errorResponse =
      exception instanceof HttpException
        ? exception.getResponse()
        : { message: 'Internal server error' };

    const message =
      typeof errorResponse === 'object' && errorResponse !== null
        ? (errorResponse as any).message ||
          (errorResponse as any).error ||
          'Internal server error'
        : errorResponse;

    const error =
      typeof errorResponse === 'object' && errorResponse !== null
        ? (errorResponse as any).error || 'Internal Server Error'
        : 'Internal Server Error';

    response.status(status).json({
      statusCode: status,
      message: errorText(message, readLanguage(request.headers?.[LANGUAGE_HEADER])),
      error: error,
      timestamp: new Date().toISOString(),
      path: request.url,
    });
  }
}
