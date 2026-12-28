import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from './logger.js';

const log = createLogger('files');

const PRIVATE_MODE = 0o600;
/** The data files holding secrets, and the temporary files they are written through. */
const PRIVATE_FILE = /^(?:(?:state|idmap)\.json|plex\.key)(?:(?:\.\d+\.\d+)?\.tmp)?$/;

function warn(file: string, err: unknown): void {
  log.warn('Could not restrict file permissions', { file, err: err instanceof Error ? err.message : String(err) });
}

/** The .strm probe cache of earlier versions. It may hold URLs with credentials in them. */
const OBSOLETE_FILE = /^strm-probe\.json(?:(?:\.\d+\.\d+)?\.tmp)?$/;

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

function removeObsoleteFile(file: string): void {
  try {
    fs.rmSync(file, { force: true });
    log.info('Deleted a file which is no longer used', { file });
  } catch (err) {
    log.warn('Could not delete an unused file which may hold credentials', {
      file,
      err: err instanceof Error ? err.message : String(err),
    });
    tightenFile(file);
  }
}

/** Tightens secret files left with looser modes by earlier versions, and deletes those no longer used. */
export function tightenDataFiles(dataDir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(dataDir);
  } catch (err) {
    warn(dataDir, err);
    return;
  }
  for (const name of names) {
    const file = path.join(dataDir, name);
    if (PRIVATE_FILE.test(name)) tightenFile(file);
    else if (OBSOLETE_FILE.test(name)) removeObsoleteFile(file);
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
