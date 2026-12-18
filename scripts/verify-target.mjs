import { closeSync, openSync, readSync } from 'node:fs';

// Official Node runtimes are thin 64-bit little-endian executables. Read
// only the header and, for PE, the signature and machine at the DOS offset.
function detectTarget(fd) {
  const header = Buffer.alloc(64);
  const size = readSync(fd, header, 0, header.length, 0);
  if (size >= 32 && header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(12) === 2) {
    const cpu = header.readUInt32LE(4);
    if (cpu === 0x01000007) return 'darwin-x64';
    if (cpu === 0x0100000c) return 'darwin-arm64';
  }
  if (size < 64) return;
  if (header.readUInt32BE(0) === 0x7f454c46 && header[4] === 2 && header[5] === 1
      && [2, 3].includes(header.readUInt16LE(16))) {
    const machine = header.readUInt16LE(18);
    if (machine === 62) return 'linux-x64';
    if (machine === 183) return 'linux-arm64';
  }
  if (header.toString('latin1', 0, 2) === 'MZ') {
    const offset = header.readUInt32LE(0x3c);
    if (offset < 64 || readSync(fd, header, 0, 26, offset) !== 26) return;
    if (header.readUInt32LE(0) !== 0x4550 || header.readUInt16LE(24) !== 0x20b) return;
    const machine = header.readUInt16LE(4);
    if (machine === 0x8664) return 'win32-x64';
    if (machine === 0xaa64) return 'win32-arm64';
  }
}

export function verifyTarget(filePath, target) {
  const fd = openSync(filePath, 'r');
  try {
    const detected = detectTarget(fd);
    if (!detected || detected !== target) {
      throw new Error(`Expected ${target} at ${filePath}, found ${detected ?? 'an invalid or unsupported executable header'}`);
    }
  } finally {
    closeSync(fd);
  }
}
