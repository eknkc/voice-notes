import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseEnv } from 'node:util';
import { usage } from './options.mjs';

const names = ['OPENROUTER_API_KEY', 'SONIOX_API_KEY'];
const configPath = () => join(homedir(), '.config', 'voice-notes.json');

function load(path, parse) {
  try {
    return parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    // Parse errors may include part of a key.
    throw usage('Cannot read or parse ' + path + '.', 'CONFIG');
  }
}

function savedKeys(path) {
  const data = load(path, JSON.parse);
  if (!data || typeof data !== 'object' || Array.isArray(data)
      || names.some(name => Object.hasOwn(data, name) && typeof data[name] !== 'string')) {
    throw usage('Expected a JSON object with string API keys in ' + path + '.', 'CONFIG');
  }
  return data;
}

export function readKeys() {
  const env = load('.env', parseEnv);
  let saved;
  const keys = {};
  for (const name of names) {
    const override = process.env[name] ?? env[name];
    if (override === undefined) saved ??= savedKeys(configPath());
    keys[name] = (override ?? saved[name] ?? '').trim();
  }
  return keys;
}

function store(path, data) {
  const dir = dirname(path);
  const temp = join(dir, '.' + randomUUID() + '.tmp');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export async function configure(controller, input = process.stdin, output = process.stderr, path = configPath()) {
  if (!input.isTTY) throw usage('Run voice-notes config in an interactive terminal.', 'CONFIG');
  const data = savedKeys(path);
  // Terminal mode disables local echo. Omit readline's output so edits stay hidden too.
  const rl = createInterface({ input, terminal: true, historySize: 0 });
  const close = () => rl.close();
  controller.signal.addEventListener('abort', close, { once: true });
  rl.on('SIGINT', () => controller.abort());
  let changed = false;
  try {
    const lines = rl[Symbol.asyncIterator]();
    output.write('Keys are hidden and saved in plain text to ' + path + '.\n');
    for (const name of names) {
      output.write(name + ' (Enter to ' + (data[name] ? 'keep' : 'skip') + '): ');
      const { value, done } = await lines.next();
      output.write('\n');
      controller.signal.throwIfAborted();
      if (done) throw usage('Configuration cancelled. No changes saved.', 'CONFIG');
      const key = value.trim();
      if (key) {
        data[name] = key;
        changed = true;
      }
    }
  } finally {
    controller.signal.removeEventListener('abort', close);
    rl.close();
  }
  if (changed) store(path, data);
  output.write(changed ? 'API keys saved.\n' : 'No changes.\n');
}
