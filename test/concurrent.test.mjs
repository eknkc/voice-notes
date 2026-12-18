import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { runJob } from '../src/job.mjs';
import { options } from '../src/options.mjs';

const keys = { SONIOX_API_KEY: 'mock', OPENROUTER_API_KEY: 'mock' };

for (const [failed, successful] of [['mai', 'soniox'], ['soniox', 'mai']]) {
  test(`waits for ${successful} after ${failed} fails and pays only for ${failed} on retry`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'parallel-stt-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const input = join(dir, 'talk.mp3');
    writeFileSync(input, 'test audio');
    const opts = options(['process', input, '--out', dir]);
    const paid = [], events = [];
    let retry = false, firstCompletion;
    t.mock.method(globalThis, 'fetch', async (url, req) => {
      if (req.method === 'DELETE') return new Response(null, { status: 204 });
      if (url.endsWith('/files')) return Response.json({ id: 'file' });
      if (url.endsWith('/transcriptions')) {
        const provider = url.endsWith('/audio/transcriptions') ? 'mai' : 'soniox';
        paid.push(provider);
        if (!retry) {
          await tick();
          firstCompletion ??= [...paid];
          if (provider === failed) return new Response(null, { status: 429 });
          await tick(); // Success reaches the cache only after the other request fails.
        }
        if (provider === 'soniox') return Response.json({ id: 'job', status: 'completed' });
        return Response.json({ text: 'Hi', usage: { cost: 0.01 },
          words: [{ start: 0, end: 1, speaker: 0, word: 'Hi' }] });
      }
      if (url.endsWith('/transcript')) return Response.json({ text: 'Hi', usage: { cost: 0.01 },
        tokens: [{ start_ms: 0, end_ms: 1000, speaker: 1, text: ' Hi' }] });
      if (url.endsWith('/chat/completions')) {
        paid.push('summary');
        const content = '# Greeting\n\n> [!summary] Summary\n> Hi. [@1]';
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }], usage: { cost: 0.02 } });
      }
      throw new Error('Unexpected HTTP request');
    });
    const log = (event, details) => events.push({ event, ...details });
    const run = () => runJob(opts, { keys, log, signal: new AbortController().signal, costs: [] });
    await assert.rejects(run(), error => {
      assert.equal(error.code, 'HTTP_ERROR');
      assert.equal(error.status, 429);
      assert.equal(error.step.provider, failed);
      return true;
    });
    assert.deepEqual(firstCompletion.sort(), ['mai', 'soniox']);
    assert.ok(!events.some(e => e.stage === 'reconcile' || e.stage === 'summarize'));
    const done = events.filter(e => e.event === 'stage_done' || e.event === 'stage_failed');
    assert.deepEqual(done.map(e => [e.event, e.provider]), [['stage_failed', failed], ['stage_done', successful]]);
    assert.ok(existsSync(done[1].path));

    retry = true;
    events.length = 0;
    const result = await run();
    assert.ok(existsSync(result.files.summary));
    assert.deepEqual(paid.slice(2), [failed, 'summary']);
    assert.ok(events.some(e => e.event === 'stage_done' && e.provider === successful && e.action === 'cached'));
  });
}
