import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';

export const targets = [
  'darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64',
];

export const help = `Usage: npm run build [-- --target OS-ARCH | --all]

  No flags       Build for the host as dist/voice-notes (.exe on Windows).
  --target NAME  Build dist/voice-notes-NAME (.exe for Windows). Repeatable.
  --all          Build all six named targets. Leave the default binary alone.
  -h, --help     Show this page.

Supported targets
  ${targets.join('  ')}

Examples
  npm run build
  npm run build -- --target linux-x64
  npm run build -- --target darwin-arm64 --target win32-x64
  npm run build -- --all

Cross-builds download checksum-verified Node releases from nodejs.org.
macOS outputs built on other platforms need signing on a Mac before use.`;

export function buildPlan(args, host) {
  const { values } = parseArgs({
    args,
    options: {
      target: { type: 'string', multiple: true },
      all: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return [];
  if (values.target && values.all) throw new Error('Choose either --target or --all.');
  const named = !!(values.target || values.all);
  const selected = values.all ? targets : values.target ?? [host];
  return [...new Set(selected)].map(target => {
    if (named && !targets.includes(target)) throw new Error('Unsupported target "' + target + '".');
    const name = named ? 'voice-notes-' + target : 'voice-notes';
    return { target, name: name + (target.startsWith('win32-') ? '.exe' : '') };
  });
}

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000), redirect: 'error' });
  if (!response.ok) throw new Error('Cannot download ' + url + ' (HTTP ' + response.status + ')');
  return response;
}

// Reuse one official checksum manifest across targets in this invocation.
// Download only foreign runtimes and never start them on the build machine.
export function nodeRelease(version) {
  const base = 'https://nodejs.org/dist/v' + version + '/';
  let checksums;
  return async (target, temp) => {
    if (!targets.includes(target)) throw new Error('Unsupported target ' + target);
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Cross-builds require a stable Node release.');
    const windows = target.startsWith('win32-');
    const folder = 'node-v' + version + '-' + target;
    const asset = windows ? target.replace('win32-', 'win-') + '/node.exe' : folder + '.tar.gz';
    if (!checksums) {
      const manifest = await (await download(base + 'SHASUMS256.txt')).text();
      checksums = new Map([...manifest.matchAll(/^([a-f0-9]{64})[ \t]+(\S+)\s*$/gm)]
        .map(([, hash, name]) => [name, hash]));
    }
    const expected = checksums.get(asset);
    if (!expected) throw new Error('Node ' + version + ' has no published checksum for ' + asset);
    console.log('Downloading ' + base + asset);
    const response = await download(base + asset);
    const file = join(temp, windows ? 'node.exe' : 'node.tar.gz');
    const hash = createHash('sha256');
    await pipeline(response.body, async function* (chunks) {
      for await (const data of chunks) {
        hash.update(data);
        yield data;
      }
    }, createWriteStream(file, { flags: 'wx' }));
    if (hash.digest('hex') !== expected) throw new Error('SHA-256 mismatch for ' + asset);
    if (windows) return file;

    // Only the Node executable is needed, not npm or the rest of the archive.
    execFileSync('tar', ['-xzf', file, '-C', temp, folder + '/bin/node'], { stdio: 'inherit' });
    return join(temp, folder, 'bin', 'node');
  };
}
