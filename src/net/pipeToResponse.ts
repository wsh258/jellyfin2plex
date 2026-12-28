import type { ServerResponse } from 'node:http';
import { pipeline, type Readable } from 'node:stream';

/**
 * Sends a stream as the response body. Unlike pipe(), this releases the source (file descriptor or
 * upstream fetch) when the client leaves early, or has already left.
 */
export function pipeToResponse(source: Readable, res: ServerResponse): void {
  if (res.destroyed) {
    source.on('error', () => {});
    source.destroy();
    return;
  }
  pipeline(source, res, () => {
    // Either end failing destroys both; there is nobody left to tell.
  });
}
