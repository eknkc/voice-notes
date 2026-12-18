import { randomUUID } from 'node:crypto';
import timers from 'node:timers/promises';

export const SPEECH_MODELS = Object.freeze({
  mai: 'microsoft/mai-transcribe-2.5',
  soniox: 'stt-async-v6',
  scribe: 'elevenlabs/scribe-v2',
});

const ROUTER = 'https://openrouter.ai/api/v1/audio/transcriptions';
const SONIOX = 'https://api.soniox.com/v1';
const noop = () => {};

async function request(url, key, { method = 'GET', body, signal } = {}) {
  const service = url === ROUTER ? 'OpenRouter transcription' : 'Soniox';
  const headers = { Authorization: 'Bearer ' + key };
  if (body && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const timeout = AbortSignal.timeout(method === 'DELETE' ? 15_000 : 360_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await fetch(url, { method, headers, body, signal: combined, redirect: 'error' });
    if (response.ok && method !== 'DELETE') return await response.json();
    await response.body?.cancel();
  } catch {
    // Provider error bodies and fetch exceptions can include sensitive input.
    if (combined.aborted) {
      throw new Error(service + (combined.reason?.name === 'TimeoutError' ? ' timed out' : ' cancelled'));
    }
    throw new Error(service + (response ? ' returned invalid JSON' : ' network request failed'));
  }
  if (!response.ok) {
    throw Object.assign(new Error(service + ' ' + method + ' failed (HTTP ' + response.status + ')'),
      { code: 'HTTP_ERROR', status: response.status });
  }
}

function resourceUrl(resource, id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error('Soniox returned an invalid resource ID');
  }
  return SONIOX + '/' + resource + '/' + id;
}

// Soniox filters usage by request end time. Only look near the completed job
// and discard everything except the price for this exact request and model.
async function sonioxCost(key, reference, completedAt) {
  const query = new URLSearchParams({
    start_time: new Date(completedAt - 15_000).toISOString(),
    end_time: new Date(completedAt + 5_000).toISOString(),
    limit: '10',
    sort: 'end_time_desc',
  });
  try {
    const data = await request(SONIOX + '/usage-logs?' + query, key, { signal: AbortSignal.timeout(2000) });
    const entry = data.usage_logs.find(row =>
      row.client_reference_id === reference && row.model === SPEECH_MODELS.soniox);
    const cost = entry?.cost_usd;
    return typeof cost === 'string' && /^\d+(?:\.\d+)?$/.test(cost) ? cost : null;
  } catch {
    return null;
  }
}

async function soniox(audio, key, { language, signal, log, onCost }) {
  const reference = randomUUID();
  const form = new FormData();
  form.append('file', new Blob([audio], { type: 'audio/mpeg' }), 'audio.mp3');
  const file = await request(SONIOX + '/files', key, { method: 'POST', body: form, signal });
  const fileUrl = resourceUrl('files', file?.id);
  let jobUrl, completed, result;
  try {
    let job = await request(SONIOX + '/transcriptions', key, {
      method: 'POST',
      body: {
        file_id: file.id,
        model: SPEECH_MODELS.soniox,
        client_reference_id: reference,
        language_hints: language === 'auto' ? undefined : [language],
        enable_speaker_diarization: true,
      },
      signal,
    });
    jobUrl = resourceUrl('transcriptions', job?.id);
    const deadline = AbortSignal.timeout(1_200_000);
    const polling = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let previousStatus;
    while (job?.status === 'queued' || job?.status === 'processing') {
      if (job.status !== previousStatus) log('soniox_job', { status: job.status });
      previousStatus = job.status;
      try {
        await timers.setTimeout(4000, undefined, { signal: polling });
      } catch {
        throw new Error(deadline.aborted ? 'Soniox timed out' : 'Soniox cancelled');
      }
      job = await request(jobUrl, key, { signal: polling });
    }
    if (job?.status !== 'completed') throw new Error('Soniox transcription failed');
    completed = { at: Date.now(), durationMs: job.audio_duration_ms };
    log('soniox_job', { status: 'completed' });
    result = await request(jobUrl + '/transcript', key, { signal });
    return result;
  } finally {
    // A completed job may be billed even if transcript retrieval fails.
    // Run the optional lookup concurrently with remote cleanup.
    const billable = completed && onCost !== noop;
    const cost = billable && (result?.usage?.cost ?? sonioxCost(key, reference, completed.at));
    // Use independent timeouts so cancellation still removes remote data.
    for (const [resource, url] of [['transcription', jobUrl], ['file', fileUrl]]) {
      if (!url) continue;
      try {
        await request(url, key, { method: 'DELETE' });
        log('soniox_cleanup', { resource, status: 'deleted' });
      } catch {
        log('soniox_cleanup', { resource, status: 'failed', warning: 'Check remote cleanup in Soniox' });
      }
    }
    if (billable) onCost({ cost: await cost, durationMs: completed.durationMs });
  }
}

export async function transcribe(provider, audioBuffer, { language = 'auto', keys, log = noop, signal, onCost = noop, allowSilence = false }) {
  if (!Object.hasOwn(SPEECH_MODELS, provider)) throw new Error('Unsupported transcription provider');
  const keyName = provider === 'soniox' ? 'SONIOX_API_KEY' : 'OPENROUTER_API_KEY';
  const key = keys?.[keyName]?.trim();
  if (!key) throw new Error('Missing ' + keyName);
  const result = provider === 'soniox'
    ? await soniox(audioBuffer, key, { language, log, signal, onCost })
    : await request(ROUTER, key, {
      method: 'POST',
      body: {
        model: SPEECH_MODELS[provider],
        language: language === 'auto' ? undefined : language,
        diarize: true,
        input_audio: { format: 'mp3', data: audioBuffer.toString('base64') },
        response_format: 'verbose_json',
        timestamp_granularities: ['word', 'segment'],
      },
      signal,
    });
  if (provider !== 'soniox') onCost({ cost: result?.usage?.cost ?? null });
  if (allowSilence && result?.text === '' && Array.isArray(result.words)) return result;
  if (typeof result?.text !== 'string' || !result.text.trim()) throw new Error('Empty transcription from ' + provider);
  return result;
}

function timedWord(start, end, speaker, text, zeroBased) {
  const number = typeof speaker === 'string' && /^\d+$/.test(speaker) ? Number(speaker) : speaker;
  if (!Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end < start
      || !Number.isSafeInteger(number) || number < (zeroBased ? 0 : 1)
      || typeof text !== 'string' || !text.trim()) {
    throw new Error('Invalid speaker, text or timing in transcription');
  }
  return { start, end, speaker: 'Speaker ' + (zeroBased ? number + 1 : number), text: text.trim() };
}

// Keep pause boundaries even in scripts where words have no leading space.
export function sameSpeakerRun(previous, item) {
  return !!previous && previous.speaker === item.speaker && item.start - previous.end < 3 - 1e-9;
}

// Both providers use seconds below. OpenRouter speakers start at 0, Soniox at 1.
export function words(raw) {
  const result = [];
  if (Array.isArray(raw?.words)) {
    for (const w of raw.words) {
      if (w?.type === 'audio_event') continue;
      result.push(timedWord(w?.start, w?.end, w?.speaker, w?.word, true));
    }
  } else if (Array.isArray(raw?.tokens)) {
    // Soniox subwords include punctuation and mark word boundaries with whitespace.
    let current;
    for (const token of raw.tokens) {
      if (token?.is_audio_event) {
        current = undefined;
        continue;
      }
      if (typeof token?.text !== 'string') throw new Error('Invalid Soniox token');
      if (/^\s/.test(token.text)) current = undefined;
      if (!token.text.trim()) continue;
      const word = timedWord((token.start_ms ?? NaN) / 1000, (token.end_ms ?? NaN) / 1000,
        token.speaker, token.text, false);
      if (sameSpeakerRun(current, word)) {
        current.text += word.text;
        current.end = word.end;
      } else {
        current = word;
        result.push(word);
      }
    }
  }
  if (!result.length) throw new Error('Transcription has no timed speech');
  return result;
}

export function groupTurns(items) {
  const rows = [];
  for (const item of items) {
    const { start, end, speaker, text } = item;
    const last = rows.at(-1);
    if (!sameSpeakerRun(last, item)
        || (start - last.start >= 20 && /[.!?]$/.test(last.text))) {
      rows.push({ start, end, speaker, text });
    } else {
      last.text += ' ' + text;
      last.end = end;
    }
  }
  return rows;
}

export function turns(raw) {
  return groupTurns(words(raw));
}
