import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { configure } from '../src/config.mjs';

test('config hides input, preserves blank answers and saves only after both prompts', async t => {
  const home = mkdtempSync(join(tmpdir(), 'config-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, '.config', 'voice-notes.json');
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  async function enter(text) {
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = raw => { input.isRaw = raw; };
    let output = '';
    const result = configure(new AbortController(), input, { write: s => { output += s; } }, path);
    input.write(text);
    try {
      await result;
    } finally {
      assert.equal(input.isRaw, false);
      assert.doesNotMatch(output, /mock-/);
    }
  }
  await enter('mock-router\rmock-soniox\r');
  assert.deepEqual(read(), { OPENROUTER_API_KEY: 'mock-router', SONIOX_API_KEY: 'mock-soniox' });
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  await enter('\rmock-new\r');
  await assert.rejects(enter('mock-cancel\r\x03'), { name: 'AbortError' });
  await assert.rejects(enter('mock-cancel\r\x04'), /cancelled/);
  assert.deepEqual(read(), { OPENROUTER_API_KEY: 'mock-router', SONIOX_API_KEY: 'mock-new' });
});
