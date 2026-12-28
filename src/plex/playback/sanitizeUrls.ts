import { redactText } from '../../logger.js';

function reduceUrl(url: string): string {
  const start = url.indexOf('://') + 3;
  const end = url.slice(start).search(/[/?#]/);
  const authority = end < 0 ? url.slice(start) : url.slice(start, start + end);
  const host = authority.slice(authority.lastIndexOf('@') + 1).replace(/[:.,)\]]+$/, '');
  // Keep the colon of a URL followed by ": reason".
  return `${url.slice(0, start)}${host}${url.endsWith(':') ? ':' : ''}`;
}

/** For logging error text which may quote a signed URL: only each URL's scheme and host are kept. */
export function sanitizeUrls(text: string): string {
  return redactText(text.replace(/(?:https?|rtmps?|rtsps?|ftp):\/\/[^\s'"<>]+/gi, reduceUrl));
}
