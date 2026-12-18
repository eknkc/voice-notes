#!/usr/bin/env node
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { formatStep, formatTotal, totals } from './src/costs.mjs';
import { runJob } from './src/job.mjs';
import { configure, readKeys } from './src/config.mjs';
import { options } from './src/options.mjs';

const args = process.argv.slice(2);
const json = args.includes('--json');
const controller = new AbortController();
const signal = controller.signal;
const start = Date.now();
process.umask(0o077);
for (const name of ['SIGINT', 'SIGTERM']) {
  process.once(name, () => controller.abort(new Error('Interrupted')));
}

function log(event, fields = {}) {
  if (json) {
    console.log(JSON.stringify({ event, time: new Date().toISOString(), ...fields }));
    return;
  }
  if (event === 'help' || event === 'version') return console.log(fields.text);
  if (event === 'result' || event === 'job_done') {
    const files = fields.files;
    const label = event === 'job_done' ? 'Job total cost' : files ? 'Total cost' : 'Batch total cost';
    console.error(label + ' ' + formatTotal(fields));
    if (files) {
      if (fields.dryRun || fields.skipped) return;
      for (const path of [files.summary, files.transcript, files.review, ...Object.values(files.transcripts ?? {})]) {
        if (path) console.log(path);
      }
    } else {
      const remaining = fields.unattempted ? `, ${fields.unattempted} unattempted` : '';
      console.error(`${fields.succeeded} succeeded, ${fields.skipped} skipped, ${fields.failed} failed${remaining}`);
    }
    return;
  }
  const info = event === 'error' ? [fields.input, fields.stage, fields.provider, fields.code, fields.message].filter(Boolean).join(' — ')
    : Object.entries(fields).filter(([key]) => !['sha256', 'dryRun', 'edited', 'costUsd', 'costSource'].includes(key))
      .map(([key, value]) => `${key}=${value ?? 'unknown'}`).join(' ');
  const suffix = (fields.edited ? ' (kept your edits)' : '')
    + (fields.costSource ? ' cost=' + formatStep(fields) : '');
  console.error(`[${((Date.now() - start) / 1000).toFixed(1)}s] ${event} ${info}${suffix}`.replace(/[\p{Cc}]/gu, ' '));
  if (event === 'error' && 'totalCostUsd' in fields) console.error('Job total cost ' + formatTotal(fields));
}

function failure(error) {
  const code = signal.aborted ? 'INTERRUPTED' : error.code ?? 'FAILED';
  const message = signal.aborted ? 'Interrupted' : error.message;
  log('error', { ok: false, ...error.job, code, status: error.status, message });
  process.exitCode = signal.aborted ? 130 : error.exitCode ?? 1;
}

async function execute(opts, keys, batchCosts) {
  const costs = [];
  try {
    const result = await runJob(opts, { log, keys, signal, costs });
    // Cleanup can finish and save a paid transcript after an interrupt.
    signal.throwIfAborted();
    return { ...result, ...totals(costs) };
  } catch (error) {
    error.job = { input: opts.input, command: opts.command, ...error.step, ...totals(costs) };
    throw error;
  } finally {
    batchCosts?.push(...costs);
  }
}

async function main() {
  const opts = options(args);
  if (opts.help) return log('help', { text: readFileSync(new URL('./help.txt', import.meta.url), 'utf8').trimEnd() });
  if (opts.version) {
    const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
    return log('version', { text: 'voice-notes ' + version, version });
  }
  if (opts.command === 'config') return configure(controller);
  const keys = readKeys();
  if (!opts.inbox) {
    const result = await execute(opts, keys);
    return log('result', { ok: true, ...result });
  }
  const inputs = readdirSync(opts.inbox, { withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.startsWith('.') && /\.mp3$/i.test(entry.name))
    .map(entry => join(opts.inbox, entry.name)).sort();
  log('batch_start', { inbox: opts.inbox, count: inputs.length });
  const batchCosts = [];
  let succeeded = 0, skipped = 0, failed = 0;
  for (const input of inputs) {
    try {
      const result = await execute({ ...opts, input }, keys, batchCosts);
      log('job_done', result);
      if (result.skipped) skipped++;
      else succeeded++;
    } catch (error) {
      failed++;
      failure(error);
      if (signal.aborted) break;
    }
  }
  const unattempted = inputs.length - succeeded - skipped - failed;
  if (failed && !signal.aborted) process.exitCode = 1;
  log('result', { ok: !failed, dryRun: opts.dry, succeeded, skipped, failed, unattempted, ...totals(batchCosts) });
}

try {
  await main();
} catch (error) {
  failure(error);
}
