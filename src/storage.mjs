import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const missing = (message, code) => Object.assign(new Error(message), { code });

export function readJSON(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Node's JSON syntax errors can quote private input.
    throw missing('Invalid JSON in ' + path, 'INVALID_CACHE');
  }
}

export function conflict(path) {
  return missing('Keeping existing file ' + path + '. Choose a new --name or --out.', 'CONFLICT');
}

export function checkExisting(path, contents) {
  if (!existsSync(path)) return false;
  if (readFileSync(path, 'utf8') !== contents) throw conflict(path);
  return true;
}

// Publish complete files only. linkSync fails atomically if a destination
// appears while we write, so even two independent writers cannot clobber edits.
export function save(path, data) {
  const contents = typeof data === 'string' ? data : JSON.stringify(data) + '\n';
  if (checkExisting(path, contents)) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), '.' + randomUUID() + '.tmp');
  try {
    writeFileSync(temp, contents, { flag: 'wx', mode: 0o600 });
    linkSync(temp, path);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (readFileSync(path, 'utf8') !== contents) throw conflict(path);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

// Lock by input content even when agents use different names for one file.
export async function locked(directory, operation) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = join(directory, 'running.lock');
  try {
    writeFileSync(lock, JSON.stringify({ host: hostname(), pid: process.pid }), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw missing('Another run holds ' + lock + '. Verify the recorded host and PID before removing a stale lock.', 'BUSY');
  }
  try {
    return await operation();
  } finally {
    unlinkSync(lock);
  }
}
