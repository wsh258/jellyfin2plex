import { inspect } from 'node:util';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

let currentLevel: LogLevel = 'info';

export function setLogLevel(level: LogLevel): void {
  if (level in LEVELS) {
    currentLevel = level;
  }
}

export function getLogLevel(): LogLevel {
  return currentLevel;
}

function shouldLog(level: LogLevel): boolean {
  return LEVELS[level] >= LEVELS[currentLevel];
}

const REDACTED = 'REDACTED';
const MAX_DEPTH = 8;

/** A value the operator has to read in the log. Only for secrets this service has just generated. */
class Unredacted {
  constructor(readonly value: string) {}
}

export function unredacted(value: string): unknown {
  return new Unredacted(value);
}

/** Whether a parameter or metadata key names a secret, ignoring case, '-' and '_'. */
function isSecretName(name: string): boolean {
  const n = name.toLowerCase().replace(/[-_]/g, '');
  return (
    /(?:tokens?|secret|passw(?:or)?d|apikey|signature|authorization|cookie|j2psig|claimcode|credential)$/.test(n) ||
    /^(?:sig|pwd|auth|hmac|hdnts|hdnea)$/.test(n)
  );
}

/**
 * Removes secrets from free text. This is defence in depth: do not log secrets in the first place.
 * Every pattern starts at a fixed literal or at the start of a run, so each runs in linear time.
 */
export function redactText(text: string): string {
  return (
    text
      // URL userinfo
      .replace(/(:\/\/)[^/\s?#"'<>\\]*@/g, `$1${REDACTED}@`)
      // Transcode session URLs, whose random path component grants access without a Plex token
      .replace(/(\/transcode\/universal\/session(?:\/|%2F))[^/\s?"'\\%]+/gi, `$1${REDACTED}`)
      // name=value, as in query strings. A value stops at '?', so that a URL passed in one is looked at too.
      .replace(
        /(?<![\w.-])([\w.-]+)=(["']?)([^&#?\s"'<>\\]+)/g,
        (all, name: string, quote: string) => (isSecretName(name) ? `${name}=${quote}${REDACTED}` : all),
      )
      // The same inside an encoded URL, where the name carries the end of the preceding %3F or %26
      .replace(
        /(?<![\w.-])([\w.-]+)%3D((?:(?!%26)[^&#\s"'<>\\])+)/gi,
        (all, name: string) => (isSecretName(name.replace(/^(?:3F|26)/i, '')) ? `${name}%3D${REDACTED}` : all),
      )
      // "name": "value", as in JSON error bodies
      .replace(
        /"([\w.-]{1,64})(\\?"[ \t]*:[ \t]*\\?")([^"\\]+)/g,
        (all, name: string, middle: string) => (isSecretName(name) ? `"${name}${middle}${REDACTED}` : all),
      )
      // <authToken>value</authToken>
      .replace(/<([\w-]{0,40}token)>[^<]+/gi, `<$1>${REDACTED}`)
      // Header lines: the rest of the line is the value
      .replace(
        /(?<![\w-])((?:proxy-)?authorization|(?:set-)?cookie|x-(?:emby|plex|mediabrowser)-token|x-api-key)(["']?[ \t]*:[ \t]*)[^\r\n]+/gi,
        `$1$2${REDACTED}`,
      )
      .replace(/\bBearer [\w.~+/=-]{8,}/g, `Bearer ${REDACTED}`)
      .replace(/\bclaim-[\w-]{4,}/gi, `claim-${REDACTED}`)
  );
}

/** A redacted copy of a metadata value, including nested values and the text of errors. */
function redactValue(value: unknown, withStack = false, seen = new Set<object>(), depth = 0): unknown {
  if (value instanceof Unredacted) return value.value;
  if (typeof value === 'string') return redactText(value);
  if (!value || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value)) return `[${value.byteLength} bytes]`;
  if (seen.has(value) || depth >= MAX_DEPTH) return '[omitted]';
  seen.add(value);
  try {
    const next = (v: unknown) => redactValue(v, withStack, seen, depth + 1);
    const json = (value as { toJSON?: unknown }).toJSON;
    if (typeof json === 'function') return next(json.call(value));
    if (Array.isArray(value)) return value.map(next);
    const out: Record<string, unknown> = {};
    let entries = Object.entries(value);
    if (value instanceof Error) {
      // These are not enumerable, so would otherwise be lost.
      const own: Array<[string, unknown]> = [['name', value.name], ['message', value.message]];
      if (withStack) own.push(['stack', value.stack]);
      if (value.cause !== undefined) own.push(['cause', value.cause]);
      entries = [...own, ...entries];
    }
    for (const [k, v] of entries) {
      const hide = isSecretName(k) && v && !(v instanceof Unredacted) && (typeof v === 'string' || typeof v === 'object');
      out[k] = hide ? REDACTED : next(v);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** A redacted description of a thrown value, stack included, for errors reported outside the logger. */
export function describeError(err: unknown): string {
  const safe = redactValue(err, true);
  return typeof safe === 'string' ? safe : inspect(safe, { depth: MAX_DEPTH, breakLength: 120 });
}

function formatMeta(meta?: Record<string, unknown>): string {
  if (!meta || Object.keys(meta).length === 0) return '';
  try {
    return ' ' + JSON.stringify(redactValue(meta));
  } catch {
    return '';
  }
}

function emit(level: LogLevel, scope: string, msg: string, meta?: Record<string, unknown>): void {
  if (!shouldLog(level)) return;
  const ts = new Date().toISOString();
  const line = `${ts} [${level.toUpperCase()}] [${scope}] ${redactText(msg)}${formatMeta(meta)}`;
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  child(subScope: string): Logger;
}

export function createLogger(scope: string): Logger {
  return {
    debug: (msg, meta) => emit('debug', scope, msg, meta),
    info: (msg, meta) => emit('info', scope, msg, meta),
    warn: (msg, meta) => emit('warn', scope, msg, meta),
    error: (msg, meta) => emit('error', scope, msg, meta),
    child: (subScope) => createLogger(`${scope}:${subScope}`),
  };
}
