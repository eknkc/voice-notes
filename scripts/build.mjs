import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlan, help, nodeRelease, targets } from './targets.mjs';
import { verifyTarget } from './verify-target.mjs';

// An explicit allowlist keeps local .env, recordings and responses out of the binary.
const assets = [
  'package.json', 'help.txt',
  'src/alignment.mjs', 'src/chat.mjs', 'src/config.mjs', 'src/costs.mjs', 'src/job.mjs', 'src/options.mjs', 'src/reconcile.mjs',
  'src/merge.mjs', 'src/mp3.mjs', 'src/stages.mjs', 'src/uploads.mjs',
  'src/speech.mjs', 'src/storage.mjs', 'src/summary.mjs',
  'prompts/base.txt', 'prompts/topics.txt', 'prompts/note.txt',
  'prompts/brief.txt', 'prompts/journal.txt',
];
const cwd = fileURLToPath(new URL('../', import.meta.url));
const dist = join(cwd, 'dist');
const host = process.platform + '-' + process.arch;

function selectBuilder() {
  // Some package managers compile Node without SEA. Check the explicit
  // override first, then the Node version already selected in mise.
  let node = process.env.SEA_NODE || process.execPath;
  if (!process.env.SEA_NODE && process.config.variables.single_executable_application === false) {
    const mise = spawnSync('mise', ['which', 'node'], { encoding: 'utf8' });
    if (mise.status === 0 && mise.stdout.trim()) node = mise.stdout.trim();
  }
  const config = JSON.parse(execFileSync(node, ['-p',
    'JSON.stringify({version:process.versions.node,sea:process.config.variables.single_executable_application,target:process.platform+"-"+process.arch})',
  ], { encoding: 'utf8' }));
  const [major, minor] = config.version.split('.').map(Number);
  if (config.sea === false) throw new Error('SEA disabled in ' + node + '. Set SEA_NODE to a Node.js release binary.');
  if (major < 26 || (major === 26 && minor < 9)) {
    throw new Error('Building requires Node.js 26.9+ for SEA with a virtual filesystem.');
  }
  if (config.target !== host) throw new Error('Select a host Node binary for ' + host + ' with SEA_NODE.');
  return { node, release: nodeRelease(config.version) };
}

async function build({ node, release }, { target, name }) {
  const temp = mkdtempSync(join(dist, '.build-'));
  const output = join(temp, name);
  try {
    const executable = target === host ? undefined : await release(target, temp);
    if (executable) verifyTarget(executable, target);
    const config = join(temp, 'sea.json');
    writeFileSync(config, JSON.stringify({
      main: 'voice-notes.mjs', mainFormat: 'module', output, executable,
      disableExperimentalSEAWarning: true, execArgvExtension: 'none',
      useSnapshot: false, useCodeCache: false,
      useVfs: true, assets: Object.fromEntries(assets.map(path => [path, path])),
    }));
    execFileSync(node, ['--build-sea', config], { cwd, stdio: 'inherit' });
    if (targets.includes(target)) verifyTarget(output, target);
    if (!target.startsWith('win32-') && process.platform !== 'win32') chmodSync(output, 0o755);
    if (target.startsWith('darwin-')) {
      if (process.platform === 'darwin') {
        execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', output], { stdio: 'inherit' });
        execFileSync('/usr/bin/codesign', ['--verify', '--strict', output], { stdio: 'inherit' });
      } else {
        console.warn('Sign on macOS before use: codesign --force --sign - dist/' + name);
      }
    }
    if (target === host) {
      const result = execFileSync(output, ['--json', '--help'], { cwd: temp, encoding: 'utf8' });
      if (JSON.parse(result).event !== 'help') throw new Error('Standalone help check failed');
    }
    // Keep the last good build in place until all checks have passed.
    renameSync(output, join(dist, name));
    console.log('Built ' + join(dist, name) + (target === host ? ' (help verified)' : ' (target header verified)'));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function main() {
  let plan;
  try {
    plan = buildPlan(process.argv.slice(2), host);
  } catch (error) {
    console.error(error.message + '\n\n' + help);
    process.exitCode = 2;
    return;
  }
  if (!plan.length) return console.log(help);
  const builder = selectBuilder();
  mkdirSync(dist, { recursive: true });
  for (const job of plan) {
    try {
      await build(builder, job);
    } catch (error) {
      console.error('Build failed for ' + job.target + ' — ' + error.message, error.cause?.message ?? '');
      process.exitCode = 1;
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
