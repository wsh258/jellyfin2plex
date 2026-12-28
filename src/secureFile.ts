import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from './logger.js';

const log = createLogger('files');

const PRIVATE_MODE = 0o600;
/** The data files holding secrets, and the temporary files they are written through. */
const PRIVATE_FILE = /^(?:(?:state|strm-probe|idmap)\.json|plex\.key)(?:(?:\.\d+\.\d+)?\.tmp)?$/;

function warn(file: string, err: unknown): void {
  log.warn('Could not restrict file permissions', { file, err: err instanceof Error ? err.message : String(err) });
}

/** Creates the directory for its owner only. The mode of an existing directory is left alone. */
export function ensurePrivateDir(dir: string): void {
  if (fs.existsSync(dir)) return;
  fs.mkdirSync(path.dirname(path.resolve(dir)), { recursive: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Restricts an existing file to its owner. Failure (e.g. a filesystem without modes) is not fatal. */
export function tightenFile(file: string): void {
  try {
    fs.chmodSync(file, PRIVATE_MODE);
  } catch (err) {
    warn(file, err);
  }
}

/** Tightens secret files left with looser modes by earlier versions. */
export function tightenDataFiles(dataDir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(dataDir);
  } catch (err) {
    warn(dataDir, err);
    return;
  }
  for (const name of names) {
    if (PRIVATE_FILE.test(name)) tightenFile(path.join(dataDir, name));
  }
}

/** Atomically replaces a file with one which only its owner can read, from the moment it exists. */
export function writePrivateFile(
  file: string,
  data: string,
  tmp = `${file}.${process.pid}.${Date.now()}.tmp`,
): void {
  // A leftover temporary file would keep its old mode.
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: PRIVATE_MODE, flag: 'wx' });
  fs.renameSync(tmp, file);
}
