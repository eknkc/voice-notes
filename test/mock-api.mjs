// Loaded in child processes only. No live network access even if a test fails.
import { appendFileSync } from 'node:fs';

const text = 'Gizli konuşma bugün.';
const pieces = text.split(' ');
let sonioxJob;
let routerCalls = 0;

globalThis.fetch = async (url, request) => {
  appendFileSync('requests.log', request.method + ' ' + url + '\n');
  const soniox = url.startsWith('https://api.soniox.com/');
  const expected = soniox ? 'from-dotenv' : 'from-shell';
  if (request.headers.Authorization !== 'Bearer ' + expected) return new Response(null, { status: 401 });
  if (request.method === 'DELETE') {
    if (process.env.INTERRUPT_CLEANUP && url.endsWith('/transcriptions/jobid')) process.emit('SIGINT');
    return new Response(null, { status: 204 });
  }
  if (url.endsWith('/files')) return Response.json({ id: 'fileid' });
  if (url.endsWith('/transcriptions') && soniox) {
    if (process.env.FAIL_SONIOX) return new Response(null, { status: 503 });
    sonioxJob = JSON.parse(request.body);
    return Response.json({ id: 'jobid', status: 'completed', audio_duration_ms: 3600 });
  }
  if (url.includes('/usage-logs?') && soniox) {
    if (process.env.NO_USAGE) return new Response(null, { status: 403 });
    const { model, client_reference_id } = sonioxJob;
    return Response.json({ usage_logs: [{ model, client_reference_id, cost_usd: '0.0001023000' }] });
  }
  if (url.endsWith('/transcript')) {
    return Response.json({
      text,
      tokens: pieces.map((piece, i) => ({
        start_ms: i * 1000, end_ms: i * 1000 + 700, speaker: '1', text: ' ' + piece,
      })),
    });
  }
  if (url.endsWith('/audio/transcriptions')) {
    routerCalls++;
    if (routerCalls === Number(process.env.FAIL_PART)) {
      return new Response('Sensitive provider data', { status: Number(process.env.FAIL_STATUS || 429) });
    }
    if (process.env.REJECT_LARGE && Buffer.byteLength(request.body) > Number(process.env.REJECT_LARGE)) {
      return new Response('Too large', { status: 413 });
    }
    return Response.json({
      text, words: pieces.map((word, i) => ({ speaker: 0, start: i, end: i + 0.7, word })),
      usage: process.env.NO_USAGE ? {} : { cost: 0.01 },
    });
  }
  if (url.endsWith('/chat/completions')) {
    if (process.env.FAIL_CHAT) return new Response('Sensitive provider data', { status: 429 });
    const { model, messages } = JSON.parse(request.body);
    if (!messages[1].content.startsWith('[@1] Speaker 1 — ')) throw new Error('Expected numbered input');
    const content = '# Plan\n\n> [!summary] Summary\n> Yarın görüşülecek. [@1]\n\n> [!todo] Action items\n> - [ ] Görüşmek. [@1]';
    return Response.json({
      model, usage: { cost: 0.02 },
      choices: [{ message: { content }, finish_reason: process.env.TRUNCATE ? 'length' : 'stop' }],
    });
  }
  throw new Error('Unexpected request');
};
