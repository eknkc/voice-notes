import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildPlan, nodeRelease } from '../scripts/targets.mjs';

test('default builds retain the host name and explicit targets have distinct output paths', () => {
  assert.deepEqual(buildPlan([], 'darwin-arm64'), [{ target: 'darwin-arm64', name: 'voice-notes' }]);
  assert.deepEqual(buildPlan([], 'win32-x64'), [{ target: 'win32-x64', name: 'voice-notes.exe' }]);
  const all = buildPlan(['--all'], 'linux-arm64');
  assert.deepEqual(all.map(job => job.name).sort(), [
    'voice-notes-darwin-arm64', 'voice-notes-darwin-x64',
    'voice-notes-linux-arm64', 'voice-notes-linux-x64',
    'voice-notes-win32-arm64.exe', 'voice-notes-win32-x64.exe',
  ]);
  const args = ['--target', 'linux-arm64', '--target=win32-x64', '--target', 'linux-arm64'];
  assert.deepEqual(buildPlan(args, 'linux-arm64'), [all[2], all[5]]);
});

test('help and invalid arguments exit before selecting a builder or fetching a runtime', () => {
  const script = fileURLToPath(new URL('../scripts/build.mjs', import.meta.url));
  const run = args => spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', env: { ...process.env, SEA_NODE: 'nonexistent-node' },
  });
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--target linux-x64/);
  for (const args of [['--target'], ['--target', 'linux-foo'], ['--target=../../bad'],
    ['--all', '--target', 'linux-x64'], ['linux-x64'], ['--typo']]) {
    const result = run(args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /Usage: npm run build/);
    assert.doesNotMatch(result.stderr, /nonexistent-node/);
  }
});

test('the release fetcher uses the builder version and checksums for each Node binary', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'node targets '));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const base = 'https://nodejs.org/dist/v26.14.0/';
  const data = 'test executable';
  const hash = createHash('sha256').update(data).digest('hex');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    if (url === base + 'SHASUMS256.txt') {
      return new Response(hash + '  win-x64/node.exe\n' + hash + '  win-arm64/node.exe\n');
    }
    return new Response(url === base + 'win-x64/node.exe' ? data : 'corrupt');
  });
  const release = nodeRelease('26.14.0');
  const executable = await release('win32-x64', temp);
  assert.equal(readFileSync(executable, 'utf8'), data);
  mkdirSync(join(temp, 'arm'));
  await assert.rejects(release('win32-arm64', join(temp, 'arm')), /SHA-256 mismatch/);
  await assert.rejects(release('linux-x64', temp), /no published checksum/);
  assert.deepEqual(requests, [base + 'SHASUMS256.txt', base + 'win-x64/node.exe', base + 'win-arm64/node.exe']);
});
