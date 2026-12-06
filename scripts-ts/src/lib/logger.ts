/**
 * Structured logging with Pino
 */
import pino from 'pino';

export const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: process.env.NODE_ENV === 'development'
    ? { target: 'pino-pretty', options: { colorize: true } }
    : undefined,
  base: {
    pid: process.pid,
    env: process.env.DEPLOYMENT_ENV || 'unknown',
  },
});

export function createCheckLogger(checkName: string) {
  return logger.child({ check: checkName });
}

/**
 * Logger class wrapper for compatibility
 * Supports multiple constructor signatures:
 * - new Logger() - creates a default logger
 * - new Logger('checkName') - creates a logger with check name
 * - new Logger({ prefix: 'PREFIX' }) - creates a logger with prefix
 */
export class Logger {
  private checkName: string;
  private prefix?: string;

  constructor();
  constructor(checkName: string);
  constructor(options: { prefix?: string; check?: string });
  constructor(arg?: string | { prefix?: string; check?: string }) {
    if (typeof arg === 'string') {
      this.checkName = arg;
      this.prefix = arg;
    } else if (typeof arg === 'object' && arg !== null) {
      this.checkName = arg.check || 'default';
      this.prefix = arg.prefix;
    } else {
      this.checkName = 'default';
    }
  }

  private writeLog(level: 'info' | 'error' | 'warn' | 'debug', msg: string, meta?: Record<string, unknown>) {
    const logData = { check: this.checkName, ...meta };
    if (this.prefix) {
      logger[level](logData, `[${this.prefix}] ${msg}`);
    } else {
      logger[level](logData, msg);
    }
  }

  info(msg: string, meta?: Record<string, unknown>) {
    this.writeLog('info', msg, meta);
  }

  error(msg: string, error?: Error | string, meta?: Record<string, unknown>) {
    const errorData = error instanceof Error 
      ? { error: error.message, stack: error.stack }
      : { error };
    this.writeLog('error', msg, { ...errorData, ...meta });
  }

  warn(msg: string, meta?: Record<string, unknown>) {
    this.writeLog('warn', msg, meta);
  }

  debug(msg: string, meta?: Record<string, unknown>) {
    this.writeLog('debug', msg, meta);
  }

  // Additional methods for compatibility
  success(msg: string, meta?: Record<string, unknown>) {
    this.writeLog('info', `✓ ${msg}`, meta);
  }

  header(msg: string, meta?: Record<string, unknown>) {
    this.writeLog('info', `\n=== ${msg} ===`, meta);
  }

  log(msg: string, meta?: Record<string, unknown>) {
    this.info(msg, meta);
  }

  warning(msg: string, meta?: Record<string, unknown>) {
    this.warn(msg, meta);
  }

  summary(msg: string, details?: Record<string, unknown> | unknown[]) {
    const meta = Array.isArray(details) ? { items: details } : details;
    this.writeLog('info', `\n📊 ${msg}`, meta);
  }
}

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
