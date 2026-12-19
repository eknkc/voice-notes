import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, locked } from '../src/storage.mjs';

const entry = fileURLToPath(new URL('../voice-notes.mjs', import.meta.url));
const mockApi = new URL('mock-api.mjs', import.meta.url).href;
const shell = { OPENROUTER_API_KEY: 'from-shell' };
const read = path => readFileSync(path, 'utf8');
const write = (path, data) => writeFileSync(path, data);

function setup(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'voice notes ')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = (...names) => join(cwd, ...names);
  const call = (args, env = {}, json = true) => {
    const result = spawnSync(process.execPath, ['--import', mockApi, entry, ...args, ...(json ? ['--json'] : [])],
      { cwd, env: { HOME: cwd, USERPROFILE: cwd, ...env }, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout + result.stderr, /from-dotenv|from-shell|Gizli konuşma|Sensitive provider data/);
    if (!json) return result;
    assert.equal(result.stderr, '');
    const events = result.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.ok(events.every(event => event.event && Date.parse(event.time)));
    return { status: result.status, events, last: events.at(-1) };
  };
  const keys = () => write(path('.env'), 'SONIOX_API_KEY="from-dotenv"\nOPENROUTER_API_KEY=ignored\n');
  const requests = () => existsSync(path('requests.log')) ? read(path('requests.log')).trim().split('\n') : [];
  return { cwd, path, call, keys, requests };
}

test('help, version, malformed arguments and a dry run need no API access or writes', t => {
  const { call, path, requests } = setup(t);
  assert.match(call(['help']).last.text, /--pending/);
  assert.match(call(['--version']).last.version, /^\d+\.\d+\.\d+/);
  assert.match(call(['--help'], {}, false).stdout, /OPENROUTER_API_KEY/);
  for (const args of [
    ['transcribe'], ['transcribe', 'a.md'], ['process', '--inbox', 'x'], ['process', '--unknown'],
    ['process', 'a.mp3', '--provider', 'x'], ['reconcile', 'a.mp3', '--provider', 'scribe'],
    ['process', 'a.mp3', '--model', 'other'], ['process', 'a.mp3', '--name', '../escape'],
    ['process', 'a.mp3', '--pending'], ['summarize', 'a.md', '--language', 'fr'],
  ]) {
    const { status, last } = call(args);
    assert.equal(status, 2, args.join(' '));
    assert.equal(last.event, 'error');
  }
  write(path('Trip.mp3'), 'mp3');
  const result = call(['process', 'Trip.mp3', '--dry-run']);
  assert.equal(result.status, 0);
  assert.deepEqual(result.events.filter(e => e.event === 'plan').map(e => e.action),
    ['request', 'request', 'local', 'after_transcription']);
  assert.equal(result.last.dryRun, true);
  assert.equal(result.last.totalCostUsd, 0);
  assert.equal(existsSync(path('recordings')), false);
  assert.deepEqual(requests(), []);
});

test('full flow loads cwd .env with shell precedence, links notes and preserves edits offline', t => {
  const { path, call, keys, requests } = setup(t);
  keys();
  write(path('Çalışma [1].MP3'), 'mp3');
  const args = ['process', 'Çalışma [1].MP3', '-o', 'private'];
  const first = call(args, shell);
  assert.equal(first.status, 0, JSON.stringify(first.last));
  const { files } = first.last;
  assert.ok(isAbsolute(files.summary));
  assert.ok(existsSync(files.review));
  assert.match(read(files.transcript), /\^t1/);
  assert.match(read(files.summary), /\[\[Çalışma 1-[a-f0-9]+ - Transcript#\^t1\|00:00\]\]/u);
  assert.doesNotMatch(read(files.summary), /^duration:/m);
  const stages = first.events.filter(e => e.event === 'stage_done');
  assert.deepEqual(stages.map(e => e.costUsd), [0.01, 0.0001023, 0, 0.02]);
  assert.deepEqual(stages.map(e => e.costSource), ['reported', 'reported', 'free', 'reported']);
  assert.equal(first.last.totalCostUsd, 0.0301023);
  assert.equal(first.last.reportedCostUsd, 0.0301023);
  assert.equal(first.last.estimatedCostUsd, 0);
  assert.equal(first.last.unknownCostSteps, 0);
  assert.equal(requests().length, 8);
  const edited = read(files.summary).replace('- [ ]', '- [x]');
  write(files.summary, edited);
  write(path('.env'), '');
  const repeat = call([...args, '--offline']);
  assert.equal(repeat.status, 0);
  assert.equal(repeat.last.totalCostUsd, 0);
  assert.ok(repeat.events.filter(e => e.event === 'stage_done').every(e => e.costUsd === 0));
  assert.equal(repeat.events.filter(e => e.event === 'stage_done').at(-1).edited, true);
  assert.equal(read(files.summary), edited);
  assert.equal(requests().length, 8);
  const human = call([...args, '--offline'], {}, false);
  assert.equal(human.stdout.split('\n')[0], files.summary);
  assert.match(human.stderr, /stage_done .*cost=\$0\.000000/);
  assert.match(human.stderr, /Total cost \$0\.000000/);
  write(files.transcript, 'user edits');
  assert.equal(call(args, shell).last.code, 'CONFLICT');
  assert.equal(read(files.transcript), 'user edits');
  assert.equal(requests().length, 8);
});

test('stage preflight, local reconciliation, alternate models and resumable API errors', t => {
  const { path, call, keys, requests } = setup(t);
  write(path('a.mp3'), recording(1660)); // 59.76 seconds, including trailing silence.
  assert.equal(call(['reconcile', 'a.mp3']).last.code, 'MISSING_STAGE');
  assert.equal(call(['summarize', 'a.mp3']).last.code, 'MISSING_STAGE');
  assert.equal(call(['process', 'a.mp3'], shell).last.code, 'MISSING_KEY');
  assert.equal(call(['process', 'a.mp3', '--offline']).last.code, 'CACHE_MISS');
  assert.deepEqual(requests(), []);
  keys();
  assert.equal(call(['transcribe', 'a.mp3'], shell).status, 0);
  assert.equal(call(['reconcile', 'a.mp3', '--offline']).status, 0);
  const args = ['summarize', 'a.mp3', '--model', 'opus', '--prompt', 'journal'];
  const failed = call(args, { ...shell, FAIL_CHAT: '1' });
  assert.equal(failed.status, 1);
  assert.equal(failed.last.code, 'HTTP_ERROR');
  assert.equal(failed.last.status, 429);
  assert.equal(failed.last.stage, 'summarize');
  assert.equal(failed.last.input, path('a.mp3'));
  assert.match(failed.last.message, /HTTP 429/);
  const truncated = call(args, { ...shell, TRUNCATE: '1' });
  assert.equal(truncated.status, 1);
  assert.equal(truncated.last.costUsd, 0.02);
  assert.equal(truncated.last.totalCostUsd, 0.02);
  const retry = call(args, shell);
  assert.equal(retry.status, 0);
  assert.match(read(retry.last.files.summary), /claude-opus-5.5/);
  assert.match(read(retry.last.files.summary), /^duration: "00:01:00"$/m);
  const repeat = call(['process', ...args.slice(1), '--offline']);
  assert.equal(repeat.status, 0);
  assert.equal(repeat.events.find(e => e.event === 'stage_done' && e.stage === 'summarize').edited, false);
  assert.equal(requests().filter(line => line.endsWith('/chat/completions')).length, 3);
  assert.equal(requests().filter(line => line.endsWith('/audio/transcriptions')).length, 1);
});

test('a known transcript conflict blocks both a preview and the other provider before upload', t => {
  const { path, call, keys, requests } = setup(t);
  keys();
  write(path('talk.mp3'), 'audio');
  const first = call(['transcribe', 'talk.mp3', '--provider', 'mai'], shell);
  assert.equal(first.status, 0);
  const file = first.last.files.transcripts.mai;
  const edited = read(file) + 'Handwritten correction\n';
  write(file, edited);
  const initial = requests();
  for (const extra of [['--dry-run'], []]) {
    const { status, events, last } = call(['process', 'talk.mp3', ...extra], shell);
    assert.equal(status, 1);
    assert.equal(last.code, 'CONFLICT');
    assert.equal(last.totalCostUsd, 0);
    assert.ok(!events.some(e => e.event === 'stage_start'));
    assert.deepEqual(requests(), initial);
    assert.equal(read(file), edited);
  }
});

test('staged summary preserves provider spacing, links @ filenames and reuses the response', t => {
  const { path, call, requests } = setup(t);
  const input = '@alice.mp3';
  write(path(input), 'audio');
  const sha256 = digest('audio');
  const amount = '1\u202f000\u202f€';
  write(path('mai.json'), JSON.stringify({
    source: { sha256, model: 'microsoft/mai-transcribe-2.5' },
    response: { words: [{ start: 0, end: 1, word: amount, speaker: 0 }] },
  }));
  write(path('soniox.json'), JSON.stringify({
    source: { sha256, model: 'stt-async-v6' },
    response: { tokens: [{ start_ms: 0, end_ms: 1000, text: amount, speaker: 1 }] },
  }));
  assert.equal(call(['transcribe', input, '--import-raw', '.', '--offline']).status, 0);
  const aligned = call(['reconcile', input, '--offline']);
  assert.equal(aligned.status, 0);
  assert.ok(read(aligned.last.files.transcript).includes(amount));
  const note = call(['summarize', input], shell);
  assert.equal(note.status, 0, JSON.stringify(note.last));
  assert.match(read(note.last.files.summary), /\[\[@alice-[a-f0-9]+ - Transcript#\^t1\|00:00\]\]/);
  assert.equal(call(['process', input, '--offline']).status, 0);
  assert.equal(requests().length, 1);
});

test('malformed text transcripts return INVALID_INPUT without contacting a provider', t => {
  const { path, call, requests } = setup(t);
  for (const [file, contents] of [['bad.md', '# Meeting\n\nNot a turn'], ['bad.txt', '00:72:00 A\nHello']]) {
    write(path(file), contents);
    const { status, last } = call(['summarize', file], shell);
    assert.equal(status, 2);
    assert.equal(last.code, 'INVALID_INPUT');
    assert.equal(last.totalCostUsd, 0);
  }
  assert.deepEqual(requests(), []);
});

test('import validates source, hint and model and supports offline single-provider transcription', t => {
  const { path, call, requests } = setup(t);
  write(path('b.mp3'), 'b');
  const args = ['transcribe', 'b.mp3', '--provider', 'mai', '--import-raw', '.', '--offline'];
  const source = { sha256: digest('b'), model: 'microsoft/mai-transcribe-2.5' };
  const response = { usage: { cost: 0.08 }, words: [{ word: 'hello', start: 0, end: 1, speaker: 0 }] };
  for (const patch of [{ sha256: 'wrong' }, { model: 'wrong' }, { language: 'en' }]) {
    write(path('mai.json'), JSON.stringify({ source: { ...source, ...patch }, response }));
    assert.equal(call(args).last.code, 'INVALID_CACHE');
  }
  write(path('mai.json'), JSON.stringify({ source, response }));
  const result = call(args);
  assert.match(read(result.last.files.transcripts.mai), /Speaker 1/);
  assert.equal(result.last.totalCostUsd, 0);
  assert.deepEqual(requests(), []);
  const summary = call(['summarize', 'b.mp3', '--provider', 'mai'], shell);
  assert.ok(summary.last.files.summary);
  assert.equal(requests().length, 1);
});

test('direct Plaud transcript and custom prompt, conflicts are reported before a request', t => {
  const { path, call, requests } = setup(t);
  write(path('transcript.txt'), '\uFEFF00:00:01 Speaker 1\nMerhaba.');
  write(path('custom.txt'), 'Detailed style');
  const args = ['summarize', 'transcript.txt', '--model', 'vendor/custom', '--prompt', 'custom.txt'];
  const result = call(args, shell);
  assert.equal(result.status, 0);
  assert.match(read(result.last.files.summary), /vendor\/custom/);
  assert.doesNotMatch(read(result.last.files.summary), /^duration:/m);
  write(path('custom.txt'), 'Revised');
  assert.equal(call([...args, '--dry-run']).last.code, 'CONFLICT');
  assert.equal(call(args, shell).last.code, 'CONFLICT');
  assert.equal(requests().length, 1);
  assert.equal(call([...args, '--name', 'V2'], shell).status, 0);
});

test('inbox skips completed jobs, ignores unrelated entries and continues past failures', t => {
  const { path, call, requests } = setup(t);
  mkdirSync(path('box'));
  const args = ['process', '--pending', '--inbox', 'box', '--provider', 'mai'];
  assert.equal(call(args).last.succeeded, 0);
  write(path('box', 'notes.txt'), 'ignore');
  write(path('box', '.unfinished.mp3'), 'ignore');
  write(path('box', 'a.mp3'), 'foo');
  const first = call(args, shell);
  assert.equal(first.last.succeeded, 1);
  assert.equal(first.last.totalCostUsd, 0.03);
  assert.equal(first.events.find(e => e.event === 'job_done').totalCostUsd, 0.03);
  assert.equal(requests().length, 2);
  const skipped = call([...args, '--offline']);
  assert.equal(skipped.last.skipped, 1);
  assert.equal(skipped.last.totalCostUsd, 0);
  write(path('box', 'a.mp3'), '');
  write(path('box', 'b.mp3'), 'bar');
  const retry = call(args, shell);
  assert.equal(retry.status, 1);
  assert.equal(retry.last.failed, 1);
  assert.equal(retry.last.unattempted, 0);
  assert.equal(retry.last.succeeded, 1);
  assert.equal(requests().length, 4);
});

function interruptCleanup(t, args, files) {
  const { path, call, keys } = setup(t);
  keys();
  for (const name of files) write(path(name), name);
  const { status, events, last } = call([...args, '--provider', 'soniox'], { ...shell, INTERRUPT_CLEANUP: '1' });
  assert.equal(status, 130);
  assert.deepEqual(events.filter(e => e.event === 'soniox_cleanup' && e.status === 'deleted').map(e => e.resource),
    ['transcription', 'file']);
  assert.deepEqual(events.filter(e => e.event === 'error').map(e => e.code), ['INTERRUPTED']);
  assert.equal(last.totalCostUsd, 0.0001023);
  assert.equal(last.ok, false);
  return events;
}

test('SIGINT during Soniox cleanup preserves the completed transcript and exits interrupted', t => {
  const events = interruptCleanup(t, ['transcribe', 'one.mp3'], ['one.mp3']);
  assert.ok(existsSync(events.find(e => e.event === 'stage_done' && e.provider === 'soniox').path));
  assert.equal(events.at(-1).event, 'error');
});

test('interrupted batches count the active failure separately from unattempted files', t => {
  const events = interruptCleanup(t, ['process', '--pending', '--inbox', '.'], ['a.mp3', 'b.mp3', 'c.mp3']);
  assert.equal(events.filter(e => e.event === 'job_start').length, 1);
  const { event, succeeded, skipped, failed, unattempted } = events.at(-1);
  assert.equal(event, 'result');
  assert.deepEqual([succeeded, skipped, failed, unattempted], [0, 0, 1, 2]);
});

test('concurrent work on the same input fails closed until the lock is released', async t => {
  const { cwd } = setup(t);
  await locked(cwd, async () => {
    await assert.rejects(locked(cwd, () => {}), { code: 'BUSY' });
  });
  await locked(cwd, () => {});
});

test('the same label across stage commands reuses paid responses', t => {
  const { call, path, requests } = setup(t);
  write(path('Memo.mp3'), 'voice memo');
  const args = ['Memo.mp3', '--provider', 'mai'];
  assert.equal(call(['transcribe', ...args], shell).status, 0);
  assert.equal(call(['process', ...args, '--name', 'Memo'], shell).status, 0);
  assert.equal(call(['process', ...args, '--offline']).status, 0);
  assert.equal(requests().length, 2);
});

test('Soniox estimates are labeled and unknown prices keep the known subtotal', t => {
  const { path, call, keys } = setup(t);
  keys();
  const env = { ...shell, NO_USAGE: '1' };
  const args = ['process', 'Trip.mp3', '--provider', 'soniox'];
  write(path('Trip.mp3'), 'audio');
  const first = call(args, env);
  const step = first.events.find(e => e.event === 'stage_done');
  assert.equal(step.costSource, 'estimated');
  assert.equal(step.costUsd, 0.0001);
  assert.equal(first.last.reportedCostUsd, 0.02);
  assert.equal(first.last.estimatedCostUsd, 0.0001);
  assert.equal(first.last.totalCostUsd, 0.0201);
  const human = call([...args, '--out', 'new'], env, false);
  assert.match(human.stderr, /cost=\$0\.000100 \(estimated\)/);
  assert.match(human.stderr, /Total cost \$0\.020100 \(\$0\.000100 estimated\)/);
  assert.doesNotMatch(human.stdout, /cost=|Total cost/);

  const unknown = call(['process', 'Trip.mp3', '--provider', 'mai'], env);
  assert.equal(unknown.status, 0);
  assert.equal(unknown.events.find(e => e.event === 'stage_done').costSource, 'unknown');
  assert.equal(unknown.last.totalCostUsd, null);
  assert.equal(unknown.last.reportedCostUsd, 0); // the same numbered text already has a cached summary
  assert.equal(unknown.last.unknownCostSteps, 1);
});

test('batch totals retain charges across failures and only count new work on retry', t => {
  const { path, call } = setup(t);
  mkdirSync(path('inbox'));
  write(path('inbox', 'one.mp3'), 'one');
  write(path('inbox', 'two.mp3'), 'two');
  const args = ['process', '--pending', '--provider', 'mai'];
  const failed = call(args, { ...shell, TRUNCATE: '1' });
  assert.equal(failed.last.failed, 2);
  assert.deepEqual(failed.events.filter(e => e.event === 'error').map(e => e.totalCostUsd), [0.03, 0.03]);
  assert.equal(failed.last.totalCostUsd, 0.06);
  const retry = call(args, shell);
  assert.equal(retry.last.succeeded, 2);
  assert.equal(retry.last.totalCostUsd, 0.04);
  const unpriced = call([...args, '--out', 'other'], { ...shell, FAIL_CHAT: '1' });
  assert.equal(unpriced.last.totalCostUsd, null);
  assert.equal(unpriced.last.unknownCostSteps, 2);
  assert.equal(unpriced.last.reportedCostUsd, 0.02);
});

// Valid MPEG-2 frame boundaries at 16 kHz, 32 kbps. Recognition is mocked.
function recording(frames) {
  const data = Buffer.alloc(frames * 144);
  for (let i = 0; i < frames; i++) data.writeUInt32BE(0xfff348c4, i * 144);
  return data;
}

test('long recordings split before upload, cache partial results and resume just the failed piece', t => {
  const { path, call, keys, requests } = setup(t);
  keys();
  write(path('Long.mp3'), recording(72_000));
  const args = ['process', 'Long.mp3'];
  const preview = call([...args, '--dry-run']);
  const clips = preview.events.filter(e => e.provider === 'mai' && e.stage === 'transcribe');
  assert.equal(clips.length, 2);
  assert.equal(clips[0].startSeconds, 0);
  assert.ok(Math.abs(clips[0].endSeconds - clips[1].startSeconds - 12) < 0.04);
  assert.equal(clips[1].endSeconds, 2592);
  assert.ok(clips.every(c => c.audioBytes <= 10_000_000 && c.base64Bytes <= 13_333_336));
  assert.equal(preview.events.filter(e => e.provider === 'soniox').length, 1);
  assert.equal(requests().length, 0);
  assert.ok(!existsSync(path('recordings')));

  const failed = call(args, { ...shell, FAIL_PART: '2', REJECT_LARGE: '13500000' });
  assert.equal(failed.status, 1);
  assert.equal(failed.last.status, 429);
  assert.equal(failed.last.provider, 'mai');
  assert.equal(failed.last.part, 2);
  assert.ok(existsSync(failed.last.savedTranscripts.soniox));
  assert.equal(failed.last.reportedCostUsd, 0.0101023);
  assert.equal(failed.last.unknownCostSteps, 1);
  assert.ok(!failed.events.some(e => e.stage === 'summarize' || e.stage === 'reconcile'));
  assert.equal(requests().filter(line => line.endsWith('/audio/transcriptions')).length, 2);

  const retried = call(args, shell);
  assert.equal(retried.status, 0, JSON.stringify(retried.last));
  const done = retried.events.filter(e => e.event === 'stage_done');
  assert.deepEqual(done.filter(e => e.part).map(e => [e.part, e.action]), [[1, 'cached'], [2, 'request']]);
  assert.ok(done.some(e => e.stage === 'merge' && e.costUsd === 0));
  assert.ok(done.some(e => e.provider === 'soniox' && e.action === 'cached'));
  assert.equal(retried.last.totalCostUsd, 0.03);
  assert.equal(requests().filter(line => line.endsWith('/files')).length, 1);
  assert.equal(requests().filter(line => line.endsWith('/audio/transcriptions')).length, 3);
  assert.match(read(retried.last.files.summary), /^duration: "00:43:12"$/m);
  assert.match(read(retried.last.files.transcript), /00:21:30/);
  assert.equal(call([...args, '--offline']).last.totalCostUsd, 0);
});

test('an unexpected 413 splits just that upload and remembers the smaller limit on retry', t => {
  const { path, call, requests } = setup(t);
  write(path('Smaller.mp3'), recording(12_000));
  const args = ['transcribe', 'Smaller.mp3', '--provider', 'scribe'];
  const first = call(args, { ...shell, REJECT_LARGE: '1800000', FAIL_PART: '3' });
  assert.equal(first.last.status, 429);
  assert.equal(first.last.part, 2);
  assert.ok(first.events.some(e => e.event === 'split_retry' && e.status === 413));
  assert.equal(requests().length, 3);
  const second = call(args, { ...shell, REJECT_LARGE: '1800000' });
  assert.equal(second.status, 0);
  assert.equal(second.last.totalCostUsd, 0.01);
  assert.equal(requests().length, 4);
  assert.ok(existsSync(second.last.files.transcripts.scribe));
});

test('older merged caches recover omitted words from saved parts without uploads or overwrites', t => {
  const { path, call, requests } = setup(t);
  write(path('old.mp3'), recording(12_000));
  const args = ['transcribe', 'old.mp3', '--provider', 'mai'];
  const first = call(args, { ...shell, REJECT_LARGE: '1800000' });
  assert.equal(first.status, 0);
  const initial = requests();
  const original = first.last.files.transcripts.mai;
  const transcript = read(original);
  const dir = path('recordings', '.voice-notes', first.last.sha256);
  const cache = join(dir, readdirSync(dir).find(name => /^mai-.*\.json$/.test(name)));
  const saved = JSON.parse(read(cache));
  delete saved.response.mergeVersion;
  const [omittedWord] = saved.response.words.splice(1, 1);
  const omitted = omittedWord.word + ' ';
  saved.response.text = saved.response.text.replace(omitted, '');
  const legacy = JSON.stringify(saved);
  write(cache, legacy);
  write(original, transcript.replace(omitted, ''));

  assert.equal(call([...args, '--offline']).last.code, 'CONFLICT');
  const recovered = call([...args, '--name', 'Corrected', '--offline']);
  assert.equal(recovered.status, 0);
  assert.equal(read(recovered.last.files.transcripts.mai), transcript.replace('# old', '# Corrected'));
  assert.equal(read(original), transcript.replace(omitted, ''));
  assert.equal(read(cache), legacy);

  const parts = cache + '.parts';
  rmSync(join(parts, readdirSync(parts).find(name => name.endsWith('.json'))));
  const fallback = call(args, shell);
  assert.equal(fallback.status, 0, JSON.stringify(fallback.last));
  assert.deepEqual(requests(), initial);
});

test('both provider failures remain visible and no downstream job starts', t => {
  const { path, call, keys } = setup(t);
  keys();
  write(path('Both.mp3'), 'recording');
  const result = call(['process', 'Both.mp3'], { ...shell, FAIL_SONIOX: '1', FAIL_PART: '1' });
  assert.equal(result.status, 1);
  assert.deepEqual(result.last.failedProviders, ['mai', 'soniox']);
  assert.deepEqual(result.last.savedTranscripts, {});
  assert.deepEqual(result.events.filter(e => e.event === 'stage_failed').map(e => e.status).sort(), [429, 503]);
  assert.equal(result.last.unknownCostSteps, 2);
  assert.ok(!result.events.some(e => e.stage === 'summarize' || e.stage === 'reconcile'));
});

test('home keys are per-key fallbacks after the environment and local .env', t => {
  const { path, call, keys } = setup(t);
  mkdirSync(path('.config'));
  const config = path('.config', 'voice-notes.json');
  write(config, JSON.stringify({ OPENROUTER_API_KEY: 'from-shell', SONIOX_API_KEY: 'from-dotenv' }));
  const run = (file, env) => {
    write(path(file), file);
    return call(['process', file], env);
  };
  assert.equal(run('home.mp3').status, 0);
  write(config, JSON.stringify({ OPENROUTER_API_KEY: 'from-shell', SONIOX_API_KEY: 'wrong' }));
  write(path('.env'), 'SONIOX_API_KEY=from-dotenv');
  assert.equal(run('mixed.mp3').status, 0);
  assert.equal(run('empty.mp3', { OPENROUTER_API_KEY: '' }).last.code, 'MISSING_KEY');
  write(path('.env'), 'SONIOX_API_KEY=');
  assert.equal(run('blank.mp3').last.code, 'MISSING_KEY');
  write(config, 'from-shell invalid JSON');
  assert.equal(run('bad.mp3').last.code, 'CONFIG');
  keys();
  assert.equal(run('override.mp3', shell).status, 0);
  assert.equal(call(['config'], {}, false).status, 2);
  assert.equal(call(['config', '--dry-run']).status, 2);
});
