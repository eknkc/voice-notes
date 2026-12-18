import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeParts } from '../src/merge.mjs';
import { turns } from '../src/speech.mjs';

const word = (start, word, speaker = 0) => ({ start, end: start + 0.2, word, speaker });
const clip = (start, end, ...words) => ({ start, end, raw: { words } });

test('joins on common words and remaps swapped local speakers across a 12-second overlap', () => {
  const parts = [
    clip(0, 22, word(1, 'İlk.'), word(12, 'Tamam'), word(14, 'peki,'), word(16, 'iyi.'),
      word(18, 'Olur', 1), word(19, 'bence.', 1)),
    clip(10, 34, word(2.1, 'tamam', 1), word(4.1, 'Peki', 1), word(5.9, 'İyi', 1),
      word(8.1, 'olur'), word(9, 'bence.'), word(14, 'Son.', '1')),
  ];
  const saved = structuredClone(parts);
  const merged = mergeParts(parts);
  assert.deepEqual(parts, saved);
  assert.equal(merged.duration, 34);
  assert.equal(merged.text, 'İlk. Tamam peki, iyi. olur bence. Son.');
  assert.deepEqual(merged.words.map(w => w.start), [1, 12, 14, 16, 18.1, 19, 24]);
  assert.deepEqual(merged.words.map(w => w.speaker), [0, 0, 0, 0, 1, 1, 0]);
  assert.deepEqual(merged.words.map(w => w.localSpeaker), [0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(merged.words.map(w => w.part), [0, 0, 0, 0, 1, 1, 1]);
  assert.equal(merged.words.at(-1).end, 24.2);
  assert.equal(turns(merged).at(-1).speaker, 'Speaker 1');
});

test('a missing middle word near the seam survives on either side', () => {
  for (const missing of [0, 1]) {
    const parts = [0, 1].map(i => clip(i * 10, i * 10 + 22,
      word(15.5 - i * 10, 'a'), ...(missing === i ? [] : [word(16 - i * 10, 'b')]), word(16.5 - i * 10, 'c')));
    assert.equal(mergeParts(parts).text, 'a b c');
  }
});

test('matches the closest repetition and keeps the repeated word from the original speech', () => {
  const left = clip(0, 22, word(15.9, 'no'), word(16.3, 'no'));
  const right = clip(10, 32, word(6.35, 'no'), word(7, 'thanks'));
  const merged = mergeParts([left, right]);
  assert.equal(merged.text, 'no no thanks');
  assert.notEqual(merged.words[0].speaker, merged.words.at(-1).speaker, 'a single match cannot prove identity');
});

test('two repeated digits in both clips survive a timestamp shift and identify the speaker', () => {
  const merged = mergeParts([
    clip(0, 22, word(1, 'intro'), word(15.8, '5'), word(16.2, '5')),
    clip(10, 32, word(5.5, '5', 1), word(5.9, '5', 1), word(14, 'outro', 1)),
  ]);
  assert.equal(merged.text, 'intro 5 5 outro');
  assert.deepEqual(merged.words.map(w => w.speaker), [0, 0, 0, 0]);
  assert.ok(merged.words[1].start < merged.words[2].start);
});

test('merges three clips without accumulating timestamp errors or assuming local IDs persist', () => {
  const merged = mergeParts([
    clip(0, 22, word(1, 'intro'), word(19, 'a'), word(20, 'b')),
    clip(10, 32, word(9, 'a', 1), word(10, 'b', 1), word(15, 'c', 1), word(16, 'd', 1)),
    clip(20, 42, word(5, 'c', 2), word(6, 'd', 2), word(19, 'closing', 2), word(21.2, 'bye', 0)),
  ]);
  assert.equal(merged.text, 'intro a b c d closing bye');
  assert.deepEqual(merged.words.map(w => w.speaker), [0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(merged.words.slice(-2).map(w => w.start), [39, 41.2]);
});

test('time fallback keeps speech beside silence, retains timed events and omits them from text', () => {
  const merged = mergeParts([
    clip(0, 22, word(21, 'before')),
    { start: 10, end: 42, raw: { text: '' } },
    clip(30, 52, { type: 'audio_event', start: 0.1, end: 0.5, word: '[noise]' }, word(2, 'after')),
  ]);
  assert.equal(merged.text, 'before after');
  assert.equal(merged.words[1].type, 'audio_event');
  assert.equal(merged.words[1].start, 30.1);
  assert.equal(merged.words.at(-1).start, 32);
  assert.deepEqual(turns(merged).map(t => t.text), ['before', 'after']);
  assert.equal(mergeParts([clip(0, 20), clip(8, 30)]).text, '');
});

test('disjoint speech within the overlap survives even on one side of its midpoint', () => {
  const merged = mergeParts([clip(0, 22, word(11, 'before')), clip(10, 32, word(2, 'after'))]);
  assert.equal(merged.text, 'before after');
});

test('disjoint speech heard in reverse clip order keeps both phrases and their distinct speakers', () => {
  const merged = mergeParts([
    clip(0, 22, word(1, 'intro'), word(18, 'later'), word(19, 'phrase')),
    clip(10, 32, word(4, 'earlier'), word(5, 'phrase'), word(14, 'outro')),
  ]);
  assert.equal(merged.text, 'intro earlier phrase later phrase outro');
  assert.deepEqual(merged.words.map(w => w.start), [1, 14, 15, 18, 19, 24]);
  assert.deepEqual(merged.words.map(w => w.speaker), [0, 1, 1, 0, 0, 1]);
  assert.deepEqual(merged.words.map(w => w.part), [0, 1, 1, 0, 0, 1]);
});

test('no matched words uses a time cut and fresh speaker IDs', () => {
  const merged = mergeParts([
    clip(0, 22, word(15, 'left'), word(17, 'unwanted')),
    clip(10, 36, word(5, 'unwanted'), word(7, 'right')),
  ]);
  assert.equal(merged.text, 'left right');
  assert.deepEqual(merged.words.map(w => w.speaker), [0, 1]);
});

test('invalid timed words or missing timing cannot silently discard a clip', () => {
  assert.throws(() => mergeParts([clip(0, 2, word(-1, 'a'))]), /Invalid timed word/);
  assert.throws(() => mergeParts([{ start: 0, end: 2, raw: { text: 'a' } }]), /Missing timed words/);
});
