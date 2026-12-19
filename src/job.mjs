import { existsSync, readFileSync } from 'node:fs';
import { join, parse } from 'node:path';
import { complete } from './chat.mjs';
import { mp3Duration } from './mp3.mjs';
import { safeLabel, usage } from './options.mjs';
import { reconcile } from './reconcile.mjs';
import { SPEECH_MODELS } from './speech.mjs';
import { runStage } from './stages.mjs';
import { prepareProvider, transcribeProvider } from './uploads.mjs';
import { conflict, digest, locked, missing, readJSON, save } from './storage.mjs';
import { parseTranscript, renderSummary, sourceNote, summaryPayload } from './summary.mjs';

const router = 'OPENROUTER_API_KEY';
const speechKey = provider => provider === 'soniox' ? 'SONIOX_API_KEY' : router;

function paths(opts, sha) {
  const stem = opts.name ?? safeLabel(parse(opts.input).name);
  const folder = stem + '-' + sha.slice(0, 10);
  const label = opts.name ?? folder;
  const root = join(opts.out, folder);
  const cache = join(opts.out, '.voice-notes', sha);
  const transcripts = join(root, 'transcripts');
  const notes = join(root, 'notes');
  const { provider, language, summary } = opts;
  const variant = [label, provider !== 'both' && provider, language !== 'tr' && language].filter(Boolean).join(' - ');
  const sourceTitle = variant + ' - Transcript';
  return {
    cache, stem, sourceTitle,
    providerFile: key => join(transcripts, key + '-' + language + '.md'),
    report: join(transcripts, 'review-' + language + '.json'),
    source: join(notes, sourceTitle + '.md'),
    note: summary && join(notes, [variant, summary.style, summary.modelLabel].join(' - ') + '.md'),
  };
}

function providers(opts) {
  return opts.provider === 'both' ? ['mai', 'soniox'] : [opts.provider];
}

function outputs(opts, paths) {
  const files = {};
  if (opts.command !== 'summarize') {
    files.transcripts = Object.fromEntries(providers(opts).map(key => [key, paths.providerFile(key)]));
    if (opts.provider === 'both' && opts.command !== 'transcribe') files.review = paths.report;
  }
  if (opts.command !== 'transcribe') files.transcript = paths.source;
  if (opts.summary) files.summary = paths.note;
  return files;
}

// A completed inbox job can skip parsing raw speech and aligning words. A
// change to the input, destination, models, language or prompt gets a new key.
function completionMarker(opts, paths) {
  const { modelId, styleText } = opts.summary;
  const key = digest(JSON.stringify({
    note: paths.note.slice(opts.out.length), language: opts.language,
    speech: providers(opts).map(key => SPEECH_MODELS[key]),
    summary: summaryPayload([], modelId, styleText),
  }));
  return join(paths.cache, 'complete-' + key + '.json');
}

function speechPlan(opts, paths, sha, bytes) {
  return providers(opts).map(provider => {
    const model = SPEECH_MODELS[provider];
    const source = { sha256: sha, model, language: opts.language };
    const cache = join(paths.cache, provider + '-' + digest(JSON.stringify(source)) + '.json');
    const cached = existsSync(cache);
    const rawPath = cached ? cache : opts.rawDir && join(opts.rawDir, provider + '.json');
    const action = cached ? 'cached' : rawPath ? 'import' : 'request';
    if (!rawPath && opts.command === 'reconcile') {
      throw missing('Run transcribe first with the same --out and --language. Missing ' + provider + '.', 'MISSING_STAGE');
    }
    // Preflight every local result before any uploads. The original Python
    // experiment always used a Turkish hint and did not store that field.
    const stage = {
      provider, source, cache, action,
      path: paths.providerFile(provider), title: paths.stem + ' - ' + provider,
    };
    if (rawPath) {
      const { source: meta, response } = readJSON(rawPath) ?? {};
      if (meta?.sha256 !== sha || meta?.model !== model || (meta?.language ?? 'tr') !== opts.language) {
        throw missing('Recording, language or model mismatch in ' + rawPath, 'INVALID_CACHE');
      }
      stage.raw = response;
    }
    prepareProvider(stage, bytes);
    return stage;
  });
}

function checkAccess(keys, names, opts) {
  if (!names.length || opts.dry) return;
  if (opts.offline) throw missing('A required response is unavailable offline. Inspect --dry-run --json.', 'CACHE_MISS');
  const absent = [...new Set(names)].filter(name => !keys[name]);
  if (absent.length) throw usage('Set ' + absent.join(' and ') + ' via voice-notes config, the environment or .env.', 'MISSING_KEY');
}

function writeSource({ opts, paths }, rows) {
  if (!rows) return;
  const source = sourceNote(rows, paths.sourceTitle);
  if (existsSync(paths.source)) {
    if (readFileSync(paths.source, 'utf8') !== source) {
      throw missing('Transcript changed. Run summarize on the edited Markdown file to regenerate links. ' + paths.source, 'CONFLICT');
    }
  } else if (!opts.dry) {
    save(paths.source, source);
  }
}

async function speechStages(ctx, bytes, sha) {
  const { opts, paths, keys } = ctx;
  const plan = speechPlan(opts, paths, sha, bytes);
  const requests = plan.filter(p => p.parts ? p.parts.some(c => c.action === 'request') : p.action === 'request')
    .map(p => speechKey(p.provider));
  if (requests.length && opts.summary) requests.push(router);
  checkAccess(keys, requests, opts);

  // Each provider writes its own cache and transcript before settling. Hold
  // the recording lock until both finish, including Soniox's remote cleanup.
  const results = await Promise.allSettled(plan.map(stage => transcribeProvider(ctx, stage, bytes)));
  const failed = results.filter(result => result.status === 'rejected');
  if (failed.length) {
    const error = failed[0].reason;
    const failedProviders = plan.filter((_, i) => results[i].status === 'rejected').map(p => p.provider);
    const savedTranscripts = Object.fromEntries(plan.filter((_, i) => results[i].status === 'fulfilled')
      .map(({ provider, path }) => [provider, path]));
    error.step = { ...error.step, failedProviders, savedTranscripts };
    if (failed.length > 1) error.message = failed.map(({ reason }) => reason.message).join(' / ');
    throw error;
  }
  if (opts.command === 'transcribe') return;
  if (opts.provider !== 'both') {
    writeSource(ctx, plan[0].rows);
    return plan[0].rows;
  }

  const fields = { stage: 'reconcile', action: 'local', path: paths.source, review: paths.report };
  const [mai, soniox] = plan;
  let rows;
  function align() {
    const result = reconcile(mai.raw, soniox.raw);
    rows = result.rows;
    writeSource(ctx, rows);
    return result.report;
  }
  await runStage(ctx, fields, () => {
    const report = align();
    save(paths.report, JSON.stringify(report, null, 2) + '\n');
    return {
      turns: rows.length, speakerChanges: report.changes.length,
      partSpeakerChanges: report.partSpeakerChanges,
      unresolvedSpeakers: report.unresolvedSpeakers.length, differences: report.differences.length,
      numberDifferences: report.differences.filter(d => d.kind === 'number').length,
    };
  });
  if (opts.dry && mai.raw && soniox.raw) align();
  return rows;
}

function readSource(opts, paths, bytes) {
  if (opts.isText) {
    try {
      return parseTranscript(bytes.toString('utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw usage(error.message, 'INVALID_INPUT');
    }
  }
  const pair = opts.provider === 'both';
  const file = pair ? paths.source : paths.providerFile(opts.provider);
  if (!existsSync(file)) {
    const stage = pair ? 'reconcile' : 'transcribe';
    throw missing('Missing ' + file + '. Run ' + stage + ' first with matching options, or run process.', 'MISSING_STAGE');
  }
  return parseTranscript(readFileSync(file, 'utf8'));
}

async function summarize(ctx, rows, bytes) {
  const { opts, paths, keys, log, signal } = ctx;
  const { modelId, style, styleText } = opts.summary;
  const payload = rows && summaryPayload(rows, modelId, styleText);
  const requestId = payload && digest(JSON.stringify(payload));
  const cache = requestId && join(paths.cache, 'summary-' + requestId + '.json');
  const cached = cache && existsSync(cache);
  const fields = {
    stage: 'summarize', model: modelId, prompt: style, path: paths.note,
    action: !rows ? 'after_transcription' : cached ? 'cached' : 'request',
  };
  const receipt = join(paths.cache, 'note-' + digest(paths.note.slice(opts.out.length)) + '.json');
  const previous = existsSync(receipt) && readJSON(receipt);
  if (rows && previous && previous.requestId !== requestId) throw conflict(paths.note);
  if (rows && !cached && existsSync(paths.note)) throw conflict(paths.note);
  if (opts.dry) return log('plan', fields);
  if (!cached) checkAccess(keys, [router], opts);
  const duration = opts.isText ? undefined : mp3Duration(bytes);
  await runStage(ctx, fields, async onCost => {
    const answer = cached ? readJSON(cache) : await complete(payload, keys[router], signal, onCost);
    const rendered = renderSummary(answer.text, rows, {
      model: answer.model, style, sourceTitle: paths.sourceTitle, duration,
    });
    if (!cached) save(cache, answer);
    // A checked task or handwritten addition must survive repeated agent runs.
    const edited = previous && existsSync(paths.note) && readFileSync(paths.note, 'utf8') !== rendered;
    if (!edited) save(paths.note, rendered);
    if (!previous) save(receipt, { requestId });
    return { edited: !!edited, turns: rows.length };
  });
}

export async function runJob(opts, { keys, log, signal, costs = [] }) {
  const bytes = readFileSync(opts.input);
  if (!bytes.length) throw usage('Input is empty.', 'INVALID_INPUT');
  const sha = digest(bytes);
  const locations = paths(opts, sha);
  const ctx = { opts, paths: locations, keys, log, signal, costs };
  const files = outputs(opts, locations);
  const result = { input: opts.input, sha256: sha, dryRun: opts.dry, files };
  const marker = opts.command === 'process' && completionMarker(opts, locations);
  if (opts.inbox && existsSync(marker)
      && [files.transcript, files.summary, ...Object.values(files.transcripts), files.review].filter(Boolean).every(existsSync)) {
    log('job_skipped', { input: opts.input, reason: 'complete' });
    return { ...result, skipped: true };
  }
  async function run() {
    signal?.throwIfAborted();
    log('job_start', { command: opts.command, input: opts.input, sha256: sha, dryRun: opts.dry });
    let rows;
    if (opts.command === 'summarize') {
      rows = readSource(opts, locations, bytes);
      writeSource(ctx, rows);
    } else {
      rows = await speechStages(ctx, bytes, sha);
    }
    if (opts.summary) await summarize(ctx, rows, bytes);
    if (!opts.dry && marker) save(marker, { complete: true });
    return result;
  }
  return opts.dry ? run() : locked(locations.cache, run);
}
