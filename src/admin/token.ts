import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../logger.js';

const log = createLogger('admin-token');

export const ADMIN_TOKEN_FILE = 'admin-token';

/**
 * Returns the token protecting the admin API: ADMIN_TOKEN when supplied, otherwise a random one
 * persisted in the data directory. A supplied token is never logged.
 */
export function resolveAdminToken(dataDir: string, supplied?: string): string {
  if (supplied) {
    log.info('Admin panel is protected by ADMIN_TOKEN');
    return supplied;
  }

  const file = path.join(dataDir, ADMIN_TOKEN_FILE);
  fs.mkdirSync(dataDir, { recursive: true });

  if (fs.existsSync(file)) {
    fs.chmodSync(file, 0o600);
    const stored = fs.readFileSync(file, 'utf8').trim();
    if (stored) {
      log.info('Admin token is stored in a file', { file });
      return stored;
    }
  }

  const token = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(file, 0o600);
  log.warn('Generated a new admin token (logged only this once)', { token, file });
  return token;
}
