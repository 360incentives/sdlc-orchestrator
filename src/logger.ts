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

  constructor(level: LogLevel = 'info') {
    this.level = level;
  }

  private shouldLog(level: LogLevel): boolean {
    const levels: LogLevel[] = ['debug', 'info', 'warn', 'error'];
    return levels.indexOf(level) >= levels.indexOf(this.level);
  }

  private format(level: LogLevel, layer: string | null, message: string): string {
    const timestamp = new Date().toISOString().substring(11, 19);
    const color = LEVEL_COLORS[level];
    const prefix = layer ? `${BOLD}[${layer}]${RESET} ` : '';
    return `${color}${timestamp}${RESET} ${prefix}${message}`;
  }

  debug(message: string, layer?: string) {
    if (this.shouldLog('debug')) {
      console.log(this.format('debug', layer ?? null, message));
    }
  }

  info(message: string, layer?: string) {
    if (this.shouldLog('info')) {
      console.log(this.format('info', layer ?? null, message));
    }
  }

  warn(message: string, layer?: string) {
    if (this.shouldLog('warn')) {
      console.warn(this.format('warn', layer ?? null, message));
    }
  }

  error(message: string, layer?: string) {
    if (this.shouldLog('error')) {
      console.error(this.format('error', layer ?? null, message));
    }
  }

  layerStart(layer: string) {
    console.log(`\n${'━'.repeat(60)}`);
    console.log(`${BOLD}  ▶ LAYER: ${layer.toUpperCase()}${RESET}`);
    console.log(`${'━'.repeat(60)}`);
  }

  layerComplete(layer: string, success: boolean) {
    const icon = success ? '✓' : '✗';
    const color = success ? '\x1b[32m' : '\x1b[31m';
    console.log(`${color}  ${icon} ${layer.toUpperCase()} — ${success ? 'completed' : 'failed'}${RESET}\n`);
  }

  gateWaiting(layer: string) {
    console.log(`\x1b[33m  ⏳ Waiting for approval to proceed past ${layer.toUpperCase()}...${RESET}`);
  }

  gatePassed(layer: string) {
    console.log(`\x1b[32m  ✓ Gate approved — advancing past ${layer.toUpperCase()}${RESET}`);
  }

  gateDenied(layer: string, reason?: string) {
    console.log(`\x1b[31m  ✗ Gate denied at ${layer.toUpperCase()}${reason ? `: ${reason}` : ''}${RESET}`);
  }
}

export const logger = new Logger(
  (process.env.SDLC_LOG_LEVEL as LogLevel) || 'info'
);
