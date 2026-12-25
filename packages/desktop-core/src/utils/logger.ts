import fs from 'fs';
import path from 'path';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

interface LogEntry {
  timestamp: string;
  level: LogLevel;
  context: string;
  message: string;
  data?: unknown;
  error?: {
    message: string;
    stack?: string;
  };
}

class Logger {
  private logDir: string | null = null;
  private readonly isDev = typeof process === 'undefined' || process.env.NODE_ENV !== 'production';

  /** Without a folder the logger only writes to the console; the app sets it once its data folder is known. */
  setLogDir(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.logDir = dir;
  }

  get filePath(): string | null {
    return this.logDir && path.join(this.logDir, `app-${new Date().toISOString().split('T')[0]}.log`);
  }

  private write(level: LogLevel, context: string, message: string, data?: unknown, error?: Error) {
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      context,
      message,
      data,
      error: error ? { message: error.message, stack: error.stack } : undefined,
    };

    if (this.isDev) {
      const color = level === 'error' ? '\x1b[31m' : level === 'warn' ? '\x1b[33m' : '\x1b[0m';
      console.log(`${color}[${level.toUpperCase()}] [${context}] ${message}\x1b[0m`, data || '');
      if (error) console.error(error);
    }

    if (this.filePath) {
      try {
        fs.appendFileSync(this.filePath, JSON.stringify(entry) + '\n');
      } catch (writeError) {
        console.error('Failed to write to log file:', writeError);
        console.error('Original log entry:', entry);
      }
    }
  }

  debug(context: string, message: string, data?: unknown) {
    if (this.isDev) this.write('debug', context, message, data);
  }

  info(context: string, message: string, data?: unknown) {
    this.write('info', context, message, data);
  }

  warn(context: string, message: string, data?: unknown) {
    this.write('warn', context, message, data);
  }

  error(context: string, message: string, error?: Error, data?: unknown) {
    this.write('error', context, message, data, error);
  }
}

export const logger = new Logger();
