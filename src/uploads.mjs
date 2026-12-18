import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { mergeParts } from './merge.mjs';
import { splitMp3 } from './mp3.mjs';
import { transcribe, turns, words } from './speech.mjs';
import { runStage } from './stages.mjs';
import { checkExisting, digest, missing, readJSON, save } from './storage.mjs';
import { sourceNote } from './summary.mjs';

// 10 MB of MP3 becomes 13.34 MB of base64, plus the request envelope.
// Soniox accepts the original file as multipart data and keeps a single
// speaker timeline. Only OpenRouter speech requests need this split.
const maxBytes = 10_000_000;
const minRetryBytes = 1_000_000;

function validatePart(raw) {
  if (raw?.text === '' && Array.isArray(raw.words) && !raw.words.some(w => w.type !== 'audio_event')) {
    return; // A long silence inside a valid recording.
  }
  words(raw);
}

function split(stage, parent, retry) {
  const limit = retry ? Math.floor(parent.audio.length * 0.6) : maxBytes;
  const clips = splitMp3(parent.audio, { maxBytes: limit });
  const root = stage.cache + '.parts';
  return clips.flatMap(clip => {
    const start = parent.start + clip.start;
    const end = parent.start + clip.end;
    const source = { ...stage.source, start, end, partSha256: digest(clip.audio) };
    const cache = join(root, digest(JSON.stringify(source)) + '.json');
    const part = { audio: clip.audio, start, end, cache, source, action: 'request' };
    if (existsSync(cache)) {
      const saved = readJSON(cache);
      if (JSON.stringify(saved?.source) !== JSON.stringify(source)) {
        throw missing('Mismatched transcription part in ' + cache, 'INVALID_CACHE');
      }
      validatePart(saved.response);
      part.raw = saved.response;
      part.action = 'cached';
    } else if (part.audio.length >= minRetryBytes && existsSync(cache + '.split')) {
      return split(stage, part, true);
    }
    return [part];
  });
}

function planUploads(stage, bytes) {
  if (stage.provider === 'soniox') return;
  const original = { audio: bytes, start: 0, cache: stage.cache };
  if (bytes.length > maxBytes) return split(stage, original, false);
  if (bytes.length >= minRetryBytes && existsSync(stage.cache + '.split')) return split(stage, original, true);
}

// Check every locally reproducible transcript before either provider uploads.
// save() repeats the check at publication in case someone edits the file meanwhile.
export function prepareProvider(stage, bytes) {
  // Unversioned merges can have dropped words. Recompute them locally only
  // if all the original responses remain available, keeping the old cache intact.
  const legacyMerge = stage.action === 'cached' && !stage.raw?.mergeVersion
    && stage.raw?.words?.[0]?.part != null && existsSync(stage.cache + '.parts');
  if (stage.action === 'request' || legacyMerge) {
    const parts = planUploads(stage, bytes);
    if (!legacyMerge) stage.parts = parts;
    if (parts?.every(part => part.action === 'cached')) stage.raw = mergeParts(parts);
    else if (!legacyMerge) return;
  }
  stage.rows = turns(stage.raw);
  checkExisting(stage.path, sourceNote(stage.rows, stage.title));
}

// A transport may impose a lower limit than the normal budget. Only split
// the rejected piece. Remember the decision so retries follow the same cuts.
function retrySmaller(ctx, stage, clip, error) {
  if (error.status !== 413 || stage.provider === 'soniox' || clip.audio.length < minRetryBytes) {
    if (error.status === 413) error.message += '. The provider rejected the upload size. Try a shorter recording.';
    throw error;
  }
  const children = split(stage, clip, true);
  save(clip.cache + '.split', { status: 413 });
  ctx.log('split_retry', { provider: stage.provider, status: 413, audioBytes: clip.audio.length, parts: children.length });
  return children;
}

function recognize(ctx, provider, audio, onCost, allowSilence = false) {
  return transcribe(provider, audio, {
    language: ctx.opts.language, keys: ctx.keys, log: ctx.log, signal: ctx.signal, onCost, allowSilence,
  });
}

async function transcribeParts(ctx, stage) {
  const { provider, source, parts } = stage;
  for (let i = 0; i < parts.length;) {
    const clip = parts[i];
    const fields = {
      stage: 'transcribe', provider, model: source.model, action: clip.action,
      part: i + 1, parts: parts.length, startSeconds: clip.start, endSeconds: clip.end,
      audioBytes: clip.audio.length, base64Bytes: Math.ceil(clip.audio.length / 3) * 4,
    };
    try {
      await runStage(ctx, fields, async onCost => {
        if (!clip.raw) {
          clip.raw = await recognize(ctx, provider, clip.audio, onCost, true);
          validatePart(clip.raw);
          save(clip.cache, { source: clip.source, response: clip.raw });
        }
        return { words: clip.raw.words.length };
      });
      i++;
    } catch (error) {
      parts.splice(i, 1, ...retrySmaller(ctx, stage, clip, error));
    }
  }
}

export async function transcribeProvider(ctx, stage, bytes) {
  const { provider, source, cache, action, path } = stage;
  const fields = { stage: 'transcribe', provider, model: source.model, action, path };
  function publish(raw) {
    stage.raw = raw;
    stage.rows ??= turns(raw);
    if (action !== 'cached') save(cache, { source, response: raw });
    save(path, sourceNote(stage.rows, stage.title));
    return { turns: stage.rows.length };
  }

  if (!stage.parts) {
    try {
      await runStage(ctx, fields, async onCost =>
        publish(stage.raw ?? await recognize(ctx, provider, bytes, onCost)));
      return;
    } catch (error) {
      stage.parts = retrySmaller(ctx, stage, { audio: bytes, start: 0, cache }, error);
    }
  }
  await transcribeParts(ctx, stage);
  await runStage(ctx, { ...fields, stage: 'merge', action: 'local', parts: stage.parts.length },
    () => publish(stage.raw ?? mergeParts(stage.parts)));
}
