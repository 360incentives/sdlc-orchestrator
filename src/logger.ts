import { sanitizeForLogging } from './security/validators.js';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_COLORS: Record<LogLevel, string> = {
  debug: '\x1b[90m',
  info: '\x1b[36m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
};

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';

export class Logger {
  private level: LogLevel;
  private jsonFormat: boolean;

  constructor(level: LogLevel = 'info', jsonFormat = false) {
    this.level = level;
    this.jsonFormat = jsonFormat;
  }

  private shouldLog(level: LogLevel): boolean {
    const levels: LogLevel[] = ['debug', 'info', 'warn', 'error'];
    return levels.indexOf(level) >= levels.indexOf(this.level);
  }

  private sanitize(message: string): string {
    return typeof message === 'string'
      ? String(sanitizeForLogging(message))
      : JSON.stringify(sanitizeForLogging(message));
  }

  private formatText(level: LogLevel, layer: string | null, message: string): string {
    const timestamp = new Date().toISOString().substring(11, 19);
    const color = LEVEL_COLORS[level];
    const prefix = layer ? `${BOLD}[${layer}]${RESET} ` : '';
    return `${color}${timestamp}${RESET} ${prefix}${this.sanitize(message)}`;
  }

  private formatJson(level: LogLevel, layer: string | null, message: string): string {
    const entry: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level,
      message: this.sanitize(message),
    };
    if (layer) entry.layer = layer;
    return JSON.stringify(entry);
  }

  private emit(level: LogLevel, layer: string | null, message: string): void {
    const line = this.jsonFormat
      ? this.formatJson(level, layer, message)
      : this.formatText(level, layer, message);
    if (level === 'warn' || level === 'error') {
      console.error(line);
    } else {
      console.log(line);
    }
  }

  debug(message: string, layer?: string) {
    if (this.shouldLog('debug')) this.emit('debug', layer ?? null, message);
  }

  info(message: string, layer?: string) {
    if (this.shouldLog('info')) this.emit('info', layer ?? null, message);
  }

  warn(message: string, layer?: string) {
    if (this.shouldLog('warn')) this.emit('warn', layer ?? null, message);
  }

  error(message: string, layer?: string) {
    if (this.shouldLog('error')) this.emit('error', layer ?? null, message);
  }

  layerStart(layer: string) {
    if (this.jsonFormat) {
      console.log(this.formatJson('info', layer, `▶ LAYER START: ${layer.toUpperCase()}`));
    } else {
      console.log(`\n${'━'.repeat(60)}`);
      console.log(`${BOLD}  ▶ LAYER: ${layer.toUpperCase()}${RESET}`);
      console.log(`${'━'.repeat(60)}`);
    }
  }

  layerComplete(layer: string, success: boolean) {
    if (this.jsonFormat) {
      console.log(this.formatJson(success ? 'info' : 'error', layer, `▶ LAYER ${success ? 'COMPLETED' : 'FAILED'}: ${layer.toUpperCase()}`));
    } else {
      const icon = success ? '✓' : '✗';
      const color = success ? '\x1b[32m' : '\x1b[31m';
      console.log(`${color}  ${icon} ${layer.toUpperCase()} — ${success ? 'completed' : 'failed'}${RESET}\n`);
    }
  }

  gateWaiting(layer: string) {
    if (this.jsonFormat) {
      console.log(this.formatJson('info', layer, `⏳ Waiting for approval to proceed past ${layer.toUpperCase()}`));
    } else {
      console.log(`\x1b[33m  ⏳ Waiting for approval to proceed past ${layer.toUpperCase()}...${RESET}`);
    }
  }

  gatePassed(layer: string) {
    if (this.jsonFormat) {
      console.log(this.formatJson('info', layer, `✓ Gate approved — advancing past ${layer.toUpperCase()}`));
    } else {
      console.log(`\x1b[32m  ✓ Gate approved — advancing past ${layer.toUpperCase()}${RESET}`);
    }
  }

  gateDenied(layer: string, reason?: string) {
    if (this.jsonFormat) {
      console.log(this.formatJson('warn', layer, `✗ Gate denied at ${layer.toUpperCase()}${reason ? `: ${reason}` : ''}`));
    } else {
      console.log(`\x1b[31m  ✗ Gate denied at ${layer.toUpperCase()}${reason ? `: ${reason}` : ''}${RESET}`);
    }
  }
}

export const logger = new Logger(
  (process.env.SDLC_LOG_LEVEL as LogLevel) || 'info',
  process.env.LOG_FORMAT === 'json',
);
