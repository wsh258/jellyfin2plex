/**
 * Cleaning of ffmpeg and ffprobe output before it is logged. A remote .strm URL may be signed, with
 * the secret in any parameter or in the path, so only its scheme and host are kept.
 */
import type { Readable } from 'node:stream';
import { redactText } from '../../logger.js';

const MAX_LINE = 64 * 1024;

function reduceUrl(url: string): string {
  const start = url.indexOf('://') + 3;
  const end = url.slice(start).search(/[/?#]/);
  const authority = end < 0 ? url.slice(start) : url.slice(start, start + end);
  const host = authority.slice(authority.lastIndexOf('@') + 1).replace(/[:.,)\]]+$/, '');
  // ffmpeg follows a URL with ": reason".
  return `${url.slice(0, start)}${host}${url.endsWith(':') ? ':' : ''}`;
}

export function sanitizeMediaOutput(
  text: string,
  inputUrls: string[] = [],
  headers: Record<string, string> = {},
): string {
  let out = text;
  // Exact matches first: an unencoded space would end the pattern below early.
  for (const url of inputUrls) {
    if (/^https?:\/\//i.test(url)) out = out.split(url).join(reduceUrl(url));
  }
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'user-agent' && value.length >= 6) out = out.split(value).join('REDACTED');
  }
  out = out.replace(/(?:https?|rtmps?|rtsps?|ftp):\/\/[^\s'"<>]+/gi, reduceUrl);
  return redactText(out);
}

/**
 * Passes on whole lines only: a URL split between two chunks would leave its second half
 * unrecognisable. Lines too long to hold are dropped.
 */
export function readLines(stream: Readable | null, onLines: (lines: string) => void): void {
  if (!stream) return;
  let pending = '';
  let dropping = false;
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    let text = chunk;
    if (dropping) {
      const next = text.search(/[\r\n]/);
      if (next < 0) return;
      text = text.slice(next);
      dropping = false;
    }
    pending += text;
    const end = Math.max(pending.lastIndexOf('\n'), pending.lastIndexOf('\r'));
    if (end >= 0) {
      const lines = pending.slice(0, end);
      pending = pending.slice(end + 1);
      onLines(lines);
    }
    if (pending.length > MAX_LINE) {
      pending = '';
      dropping = true;
    }
  });
  stream.on('end', () => {
    if (pending) onLines(pending);
    pending = '';
  });
}
