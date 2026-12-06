/**
 * Structured Logging with Pino
 * 
 * Production-ready logging with JSON output, log levels, and sensitive data redaction.
 * Automatically includes request context when used within the request lifecycle.
 * 
 * @module lib/logger
 * @access public
 * 
 * @example
 * // Basic logging
 * import { logger } from '@/lib/logger';
 * logger.info('Server started');
 * 
 * @example
 * // With context
 * logger.info({ userId: '123' }, 'User logged in');
 * 
 * @example
 * // Component-specific logger
 * const formLogger = logger.child({ component: 'sovereign-form' });
 * formLogger.info('Webhook sent successfully');
 */

import pino from 'pino';

/**
 * Determine if we're in development mode
 */
const isDevelopment = process.env.NODE_ENV === 'development';

/**
 * Base logger configuration
 */
const logger = pino({
  level: process.env.LOG_LEVEL || (isDevelopment ? 'debug' : 'info'),
  
  // Base properties included in every log
  base: {
    service: process.env.SERVICE_NAME || 'zaplit',
    env: process.env.NODE_ENV || 'unknown',
    version: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) || 'dev',
  },
  
  // Pretty printing in development, JSON in production
  transport: isDevelopment 
    ? {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'HH:MM:ss Z',
          ignore: 'pid,hostname',
        },
      }
    : undefined,
  
  // Redact sensitive fields
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-webhook-secret"]',
      'req.headers.cookie',
      'password',
      'token',
      'apiKey',
      'secret',
      '*.password',
      '*.token',
      '*.secret',
    ],
    remove: true,
  },
  
  // Error serialization
  serializers: {
    err: pino.stdSerializers.err,
    req: pino.stdSerializers.req,
    res: pino.stdSerializers.res,
  },
});

/**
 * Request-scoped logger context helper.
 * Never stores mutable module-global state across concurrent requests.
 */
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function sanitizeRequestId(raw: string | null | undefined): string {
  const trimmed = raw?.trim() || '';
  return SAFE_REQUEST_ID_RE.test(trimmed) ? trimmed : crypto.randomUUID();
}

export function getLoggerWithContext(request?: { headers?: Headers }): pino.Logger {
  if (request?.headers) {
    return logger.child({ requestId: sanitizeRequestId(request.headers.get('x-request-id')) });
  }
  return logger;
}

export function createComponentLogger(component: string): pino.Logger {
  return logger.child({ component });
}

export { logger };
export default logger;
