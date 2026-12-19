import assert from 'node:assert/strict';
import test from 'node:test';
import { mp3Duration, splitMp3 } from '../src/mp3.mjs';

// MPEG-2, Layer III, 16 kHz mono. 36 ms per frame.
function frame(id, bitrateIndex = 4, padded = false) {
  const bytes = Buffer.alloc(36 * bitrateIndex + Number(padded), id);
  bytes.set([0xff, 0xf3, (bitrateIndex << 4) + 8 + 2 * Number(padded), 0xc4]);
  return bytes;
}

test('drops file-level tags and balances CBR slices with overlapping frames', () => {
  const header = Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 1, 0]); // 128 bytes of ID3v2 data
  const info = frame(0, 5);
  info.write('Info', 13);
  const footer = Buffer.alloc(128);
  footer.write('TAG');
  const audio = Buffer.concat(Array.from({ length: 28 }, (_, i) => frame(i + 1)));
  const tagged = Buffer.concat([header, Buffer.alloc(128), info, audio, footer]);
  assert.equal(mp3Duration(tagged), 1.008);
  const parts = splitMp3(tagged, { maxBytes: 12 * 144, overlapSeconds: 0.072 });
  assert.equal(parts.length, 3);
  const expected = [[0, 11], [9, 20], [18, 28]];
  for (const [i, [from, to]] of expected.entries()) {
    assert.deepEqual(parts[i].audio, audio.subarray(from * 144, to * 144));
    assert.equal(parts[i].start, from * 36 / 1000);
    assert.equal(parts[i].end, to * 36 / 1000);
  }
});

test('respects simultaneous duration and byte ceilings for VBR including padding', () => {
  const frames = Array.from({ length: 200 }, (_, i) => frame(i, i < 70 ? 1 : (i % 7) + 1, i % 3 === 0));
  const input = Buffer.concat(frames);
  assert.equal(mp3Duration(input), 7.2);
  const parts = splitMp3(input, { maxSeconds: 1, maxBytes: 2700, overlapSeconds: 0.108 });
  let previousEnd = 0;
  for (const { audio, start, end } of parts) {
    const i = Math.round(start / 0.036);
    const j = Math.round(end / 0.036);
    assert.equal(i, previousEnd ? previousEnd - 3 : 0);
    assert.ok(j > previousEnd);
    assert.ok(audio.length <= 2700);
    assert.ok(end - start <= 1);
    assert.deepEqual(audio, Buffer.concat(frames.slice(i, j)));
    previousEnd = j;
  }
  assert.equal(previousEnd, frames.length);
});

test('handles MPEG-1 stereo with Xing, MPEG-2.5 and frame-accurate zero overlap', () => {
  const stereo = Buffer.alloc(417);
  stereo.set([0xff, 0xfb, 0x90, 0]); // 44.1 kHz, 128 kbps
  const xing = Buffer.from(stereo);
  xing.write('Xing', 36);
  const parts = splitMp3(Buffer.concat([xing, stereo, stereo]), { maxBytes: 417, overlapSeconds: 0 });
  assert.deepEqual(parts, [
    { audio: stereo, start: 0, end: 1152 / 44100 },
    { audio: stereo, start: 1152 / 44100, end: 2304 / 44100 },
  ]);
  const low = Buffer.alloc(288);
  low.set([0xff, 0xe3, 0x48, 0xc0]); // 8 kHz, 32 kbps
  assert.deepEqual(splitMp3(low), [{ audio: low, start: 0, end: 0.072 }]);
});

test('rejects damaged or unsupported data and never skips an unrecognized gap', () => {
  for (const invalid of [
    Buffer.alloc(0), Buffer.from('ID3'), Buffer.from('not audio'),
    Buffer.concat([frame(1), Buffer.alloc(8), frame(2)]),
    Buffer.concat([frame(1), frame(2).subarray(0, 30)]),
    Buffer.concat([frame(1), Buffer.from([0xff, 0xfb, 0x90, 0]), Buffer.alloc(413)]),
  ]) {
    assert.equal(mp3Duration(invalid), undefined);
    assert.throws(() => splitMp3(invalid), { code: 'INVALID_MP3' });
  }
  assert.throws(() => splitMp3(frame(1), { maxBytes: 100 }), /overlap/);
  assert.throws(() => splitMp3(frame(1), { overlapSeconds: -1 }), /Invalid MP3/);
});
