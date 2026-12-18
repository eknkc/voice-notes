import assert from 'node:assert/strict';
import { test } from 'node:test';
import timers from 'node:timers/promises';
import { SPEECH_MODELS, transcribe, words, turns, groupTurns } from '../src/speech.mjs';

const keys = { SONIOX_API_KEY: 'soniox-test', OPENROUTER_API_KEY: 'router-test' };
const audio = Buffer.from('example mp3');
const routerSample = {
  text: 'One two.',
  words: [
    { start: 0, end: 0.4, speaker: 0, word: 'One' },
    { type: 'audio_event', word: '[laugh]' },
    { start: 0.6, end: 1.1, speaker: 1, word: 'two.' },
  ],
};
const sonioxSample = {
  text: 'Merhaba dünya!',
  tokens: [
    { start_ms: 100, end_ms: 200, speaker: '1', text: 'Mer' },
    { start_ms: 200, end_ms: 400, speaker: '1', text: 'haba' },
    { start_ms: 400, end_ms: 500, speaker: '1', text: ' ' },
    { start_ms: 500, end_ms: 700, speaker: '1', text: 'dün' },
    { start_ms: 710, end_ms: 800, speaker: '1', text: 'ya!' },
  ],
};

function mockFetch(t, ...replies) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    if (!replies.length) throw new Error('Unexpected request');
    const next = replies.shift();
    const reply = typeof next === 'function' ? await next(requests) : next;
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return requests;
}

test('OpenRouter requests word timing, speaker labels, and optional language', async t => {
  const requests = mockFetch(t, routerSample, routerSample);
  const result = await transcribe('mai', audio, { keys, language: 'tr' });
  assert.deepEqual(result, routerSample);
  assert.deepEqual(turns(result), [
    { start: 0, end: 0.4, speaker: 'Speaker 1', text: 'One' },
    { start: 0.6, end: 1.1, speaker: 'Speaker 2', text: 'two.' },
  ]);
  assert.equal(requests[0].url, 'https://openrouter.ai/api/v1/audio/transcriptions');
  assert.equal(requests[0].headers.Authorization, 'Bearer router-test');
  assert.deepEqual(JSON.parse(requests[0].body), {
    model: 'microsoft/mai-transcribe-2.5',
    input_audio: { data: audio.toString('base64'), format: 'mp3' },
    language: 'tr', diarize: true, response_format: 'verbose_json',
    timestamp_granularities: ['word', 'segment'],
  });
  await transcribe('scribe', audio, { keys, language: 'auto' });
  const body = JSON.parse(requests[1].body);
  assert.equal(body.model, SPEECH_MODELS.scribe);
  assert.equal(Object.hasOwn(body, 'language'), false);
});

test('OpenRouter reports usage once per response, including empty transcripts and zero charges', async t => {
  mockFetch(t, { text: '', usage: { cost: 0.12 } }, { ...routerSample, usage: { cost: 0 } }, routerSample);
  const costs = [];
  const options = { keys, onCost: value => costs.push(value) };
  await assert.rejects(transcribe('mai', audio, options), /Empty transcription/);
  await transcribe('scribe', audio, options);
  await transcribe('mai', audio, options);
  assert.deepEqual(costs, [{ cost: 0.12 }, { cost: 0 }, { cost: null }]);
});

test('Soniox uploads multipart audio, returns raw data and deletes job before file', async t => {
  const deleted = () => new Response(null, { status: 204 });
  const requests = mockFetch(t, { id: 'file-1' }, { id: 'job-2', status: 'completed' },
    sonioxSample, deleted(), deleted());
  const logs = [];
  const result = await transcribe('soniox', audio, { keys, language: 'tr', log: (...args) => logs.push(args) });
  assert.deepEqual(result, sonioxSample);
  assert.deepEqual(requests.map(r => [r.method, r.url]), [
    ['POST', 'https://api.soniox.com/v1/files'],
    ['POST', 'https://api.soniox.com/v1/transcriptions'],
    ['GET', 'https://api.soniox.com/v1/transcriptions/job-2/transcript'],
    ['DELETE', 'https://api.soniox.com/v1/transcriptions/job-2'],
    ['DELETE', 'https://api.soniox.com/v1/files/file-1'],
  ]);
  assert.ok(requests.every(r => r.headers.Authorization === 'Bearer soniox-test'));
  const file = requests[0].body.get('file');
  assert.equal(file.type, 'audio/mpeg');
  assert.equal(file.name, 'audio.mp3');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), audio);
  const { client_reference_id, ...request } = JSON.parse(requests[1].body);
  assert.match(client_reference_id, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  assert.deepEqual(request, {
    model: 'stt-async-v6', file_id: 'file-1', language_hints: ['tr'], enable_speaker_diarization: true,
  });
  assert.equal(logs.filter(([, fields]) => fields.status === 'deleted').length, 2);
});

test('Soniox returns only this job’s decimal cost and duration, without exposing billing data', async t => {
  const job = { id: 'j', status: 'completed', audio_duration_ms: 1122 };
  const requests = mockFetch(t, { id: 'f' }, job, sonioxSample, history => {
    const { client_reference_id, model } = JSON.parse(history[1].body);
    return { usage_logs: [
      { client_reference_id: 'unrelated', model, cost_usd: '8.00' },
      { client_reference_id, model: 'different', cost_usd: '9.00' },
      { client_reference_id, model, cost_usd: '0.0001300000' },
    ] };
  }, {}, {});
  const logs = [], costs = [];
  const result = await transcribe('soniox', audio, {
    keys, log: (...args) => logs.push(args), onCost: value => costs.push(value),
  });
  assert.deepEqual(result, sonioxSample);
  assert.deepEqual(costs, [{ cost: '0.0001300000', durationMs: 1122 }]);
  assert.equal(requests[3].method, 'GET');
  const { pathname, searchParams } = new URL(requests[3].url);
  assert.equal(pathname, '/v1/usage-logs');
  assert.equal(searchParams.get('limit'), '10');
  assert.equal(searchParams.get('sort'), 'end_time_desc');
  const start = searchParams.get('start_time'), end = searchParams.get('end_time');
  assert.match(start, /Z$/);
  assert.match(end, /Z$/);
  assert.equal(Date.parse(end) - Date.parse(start), 20_000);
  assert.ok(!JSON.stringify(logs).includes(JSON.parse(requests[1].body).client_reference_id));
  assert.doesNotMatch(JSON.stringify(logs), /unrelated|0\.00013|usage_logs/);
  assert.deepEqual(requests.slice(4).map(r => r.method), ['DELETE', 'DELETE']);
});

test('Soniox accounting survives a failed download and unavailable usage logs', async t => {
  const job = { id: 'j', status: 'completed', audio_duration_ms: 1100 };
  const requests = mockFetch(t, { id: 'f' }, job, new Response('private', { status: 500 }),
    new Response('private', { status: 403 }), {}, {});
  const costs = [];
  await assert.rejects(transcribe('soniox', audio, { keys, onCost: value => costs.push(value) }),
    { status: 500 });
  assert.deepEqual(costs, [{ cost: null, durationMs: 1100 }]);
  assert.deepEqual(requests.slice(4).map(r => r.method), ['DELETE', 'DELETE']);
});

test('Soniox cleanup starts while the optional lookup is pending, with no assumed charge on a miss', async t => {
  const job = { id: 'j', status: 'completed', audio_duration_ms: 2200 };
  const { promise, resolve } = Promise.withResolvers();
  mockFetch(t, { id: 'f' }, job, { text: '' }, () => promise, {}, () => {
    resolve({ usage_logs: [] });
    return {};
  });
  const costs = [];
  await assert.rejects(transcribe('soniox', audio, { keys, onCost: value => costs.push(value) }),
    /Empty transcription/);
  assert.deepEqual(costs, [{ cost: null, durationMs: 2200 }]);
});

test('an interrupted poll still deletes both Soniox resources with fresh signals', async t => {
  const requests = mockFetch(t, { id: 'f' }, { id: 'j', status: 'queued' }, {}, {});
  const controller = new AbortController();
  await assert.rejects(transcribe('soniox', audio, {
    keys, signal: controller.signal,
    log: (_, fields) => { if (fields.status === 'queued') controller.abort(); },
  }), /cancelled/);
  assert.equal(Object.hasOwn(JSON.parse(requests[1].body), 'language_hints'), false);
  assert.deepEqual(requests.slice(2).map(r => [r.method, r.signal.aborted]), [
    ['DELETE', false], ['DELETE', false],
  ]);
});

test('Soniox polls until completion, logging each status transition once', async t => {
  const sleep = t.mock.method(timers, 'setTimeout', async () => {});
  const requests = mockFetch(t, { id: 'f' }, { id: 'j', status: 'queued' }, { status: 'processing' },
    { status: 'processing' }, { status: 'completed' }, sonioxSample, {}, {});
  const states = [];
  const result = await transcribe('soniox', audio, { keys,
    log: (event, fields) => { if (event === 'soniox_job') states.push(fields.status); },
  });
  assert.deepEqual(result, sonioxSample);
  assert.equal(sleep.mock.callCount(), 3);
  assert.ok(requests.slice(2, 5).every(r => r.method === 'GET' && r.url.endsWith('/transcriptions/j')));
  assert.deepEqual(states, ['queued', 'processing', 'completed']);
});

test('Soniox cleanup errors are visible without leaking private response or key data', async t => {
  const requests = mockFetch(t, { id: 'f' }, { id: 'j', status: 'error', error_message: 'private' },
    new Response('private', { status: 500 }), {});
  const logs = [];
  await assert.rejects(transcribe('soniox', audio, { keys, log: (...args) => logs.push(args) }),
    { message: 'Soniox transcription failed' });
  assert.equal(requests.length, 4);
  assert.ok(logs.some(([, fields]) => fields.warning && fields.resource === 'transcription'));
  assert.doesNotMatch(JSON.stringify(logs), /private|soniox-test/);
});

test('configuration, service, network and malformed response failures are sanitized', async t => {
  const requests = mockFetch(t,
    new Response('private', { status: 401 }), new Error('private'), new Response('private'), { text: '  ' });
  await assert.rejects(transcribe('mai', audio, { keys: {} }), /Missing OPENROUTER_API_KEY/);
  await assert.rejects(transcribe('constructor', audio, { keys }), /Unsupported transcription provider/);
  assert.equal(requests.length, 0);
  for (const reason of [/HTTP 401/, /network request failed/, /invalid JSON/, /Empty transcription/]) {
    await assert.rejects(transcribe('mai', audio, { keys }), error => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /private|router-test/);
      return true;
    });
  }
});

test('Soniox tokens merge subwords, respect whitespace and separate speakers', () => {
  const result = words({ tokens: [...sonioxSample.tokens,
    { start_ms: 900, end_ms: 970, speaker: 1, text: ' Yeni' },
    { start_ms: 980, end_ms: 999, speaker: 2, text: 'Ses' },
  ] });
  assert.deepEqual(result, [
    { start: 0.1, end: 0.4, speaker: 'Speaker 1', text: 'Merhaba' },
    { start: 0.5, end: 0.8, speaker: 'Speaker 1', text: 'dünya!' },
    { start: 0.9, end: 0.97, speaker: 'Speaker 1', text: 'Yeni' },
    { start: 0.98, end: 0.999, speaker: 'Speaker 2', text: 'Ses' },
  ]);
});

test('Soniox tokens without spaces start a new word and turn after a pause', () => {
  const raw = { tokens: [
    { start_ms: 0, end_ms: 1000, speaker: 1, text: '你' },
    { start_ms: 1100, end_ms: 1200, speaker: 1, text: '好。' },
    { start_ms: 4200, end_ms: 4400, speaker: 1, text: '再见。' },
    { start_ms: 23000, end_ms: 23300, speaker: 1, text: '晚安。' },
  ] };
  const expected = [
    { start: 0, end: 1.2, speaker: 'Speaker 1', text: '你好。' },
    { start: 4.2, end: 4.4, speaker: 'Speaker 1', text: '再见。' },
    { start: 23, end: 23.3, speaker: 'Speaker 1', text: '晚安。' },
  ];
  assert.deepEqual(words(raw), expected);
  assert.deepEqual(turns(raw), expected);
});

test('turns break on pauses, long sentence boundaries or changed speaker without mutating input', () => {
  const word = (start, end, text, speaker = 'Speaker 1') => Object.freeze({ start, end, speaker, text });
  const items = [word(0, 1, 'a'), word(4, 10, 'b'), word(11, 24, 'c.'), word(24, 25, 'd'),
    word(25, 26, 'e', 'Speaker 2')];
  assert.deepEqual(groupTurns(items), [items[0], word(4, 24, 'b c.'), items[3], items[4]]);
});

test('missing or invalid timed speech cannot silently produce a transcript', () => {
  assert.throws(() => turns({ text: 'unusable' }), /no timed speech/);
  assert.throws(() => turns({ words: [{ type: 'audio_event' }] }), /no timed speech/);
  assert.throws(() => turns({ words: [{ start: 2, end: 1, word: 'bad', speaker: 0 }] }), /Invalid speaker/);
  assert.throws(() => words({ tokens: [{ start_ms: 0, speaker: '1', text: 'bad' }] }), /Invalid speaker/);
});
