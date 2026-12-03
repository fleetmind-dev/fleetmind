import type { Redactor } from './redact.js'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent'

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 }

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
  child(fields: Record<string, unknown>): Logger
}

export interface LoggerOptions {
  level?: LogLevel
  /** Every line passes through the redactor before it is written. */
  redactor?: Redactor
  /** Where lines go. Defaults to stderr. */
  write?: (line: string) => void
  fields?: Record<string, unknown>
}

function plain(value: unknown): unknown {
  if (value instanceof Error) return { name: value.name, message: value.message }
  return value
}

/** JSON-lines logger. Prompts and worker output are never logged by callers. */
export function createLogger(options: LoggerOptions = {}): Logger {
  const threshold = ORDER[options.level ?? 'info']
  const write = options.write ?? ((line: string) => process.stderr.write(`${line}\n`))
  const base = options.fields ?? {}

  const emit = (level: LogLevel, message: string, fields?: Record<string, unknown>) => {
    if (ORDER[level] < threshold) return
    const extra = Object.fromEntries(
      Object.entries({ ...base, ...fields }).map(([key, value]) => [key, plain(value)]),
    )
    const record = { ts: new Date().toISOString(), level, msg: message, ...extra }
    write(JSON.stringify(options.redactor ? options.redactor.redactDeep(record) : record))
  }

  return {
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
    child: (fields) => createLogger({ ...options, fields: { ...base, ...fields } }),
  }
}

export const silentLogger: Logger = createLogger({ level: 'silent' })
