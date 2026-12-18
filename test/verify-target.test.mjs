import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyTarget } from '../scripts/verify-target.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'voice-target-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'node');
}

function pe(machine) {
  const bytes = Buffer.alloc(512);
  bytes.write('MZ');
  bytes.writeUInt32LE(0x100, 0x3c);
  bytes.write('PE', 0x100);
  bytes.writeUInt16LE(machine, 0x104);
  bytes.writeUInt16LE(0x20b, 0x118);
  return bytes;
}

test('verifies each target and rejects other platforms and architectures', t => {
  const file = fixture(t);
  const headers = {
    'darwin-arm64': Buffer.from('cffaedfe0c0000010000000002000000' + '00'.repeat(16), 'hex'),
    'darwin-x64': Buffer.from('cffaedfe070000010300000002000000' + '00'.repeat(16), 'hex'),
    'linux-arm64': Buffer.from('7f454c460201010000000000000000000300b700' + '00'.repeat(44), 'hex'),
    'linux-x64': Buffer.from('7f454c4602010100000000000000000002003e00' + '00'.repeat(44), 'hex'),
    'win32-arm64': pe(0xaa64),
    'win32-x64': pe(0x8664),
  };
  for (const [actual, header] of Object.entries(headers)) {
    writeFileSync(file, header);
    verifyTarget(file, actual);
    for (const other of Object.keys(headers)) {
      if (other !== actual) assert.throws(() => verifyTarget(file, other), new RegExp(`Expected ${other} .*found ${actual}`));
    }
  }
});

test('rejects truncated headers and invalid PE offsets without trusting the file extension', t => {
  const file = fixture(t) + '.exe';
  const broken = pe(0x8664);
  broken.writeUInt32LE(0xffffffff, 0x3c);
  for (const data of [Buffer.alloc(0), 'unrecognized', pe(0x8664).subarray(0, 0x106), broken]) {
    writeFileSync(file, data);
    assert.throws(() => verifyTarget(file, 'win32-x64'), /invalid or unsupported executable header/);
  }
});
