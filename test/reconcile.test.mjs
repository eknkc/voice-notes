import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcile } from '../src/reconcile.mjs';

// [timestamp in seconds, MAI speaker, Soniox speaker, words]
function pair(lines) {
  const words = [], tokens = [];
  for (const [time, mai, soniox, text] of lines) {
    for (const [index, word] of text.split(' ').entries()) {
      const start = time + 0.3 * index;
      words.push({ start, end: start + 0.2, speaker: mai, word });
      tokens.push({ start_ms: start * 1000 + 100, end_ms: start * 1000 + 300,
        speaker: String(soniox), text: ' ' + word });
    }
  }
  return [{ words }, { tokens }];
}

// IDs intentionally reversed. Establish the mapping before disagreements.
const agreement = [
  [0, 0, 2, 'One two three four five six seven eight.'],
  [4, 1, 1, 'Eight seven six five four three two one.'],
];

test('maps independent speaker IDs, splits a merged turn and preserves the MAI text and timing', () => {
  const inputs = pair([
    ...agreement, [9, 0, 2, 'Sen bilirsin.'], [10, 0, 1, 'Fark etmez ya, olabilir.'],
    [20, 1, 2, 'E gidelim o zaman.'],
  ]);
  const saved = structuredClone(inputs);
  const { rows, report } = reconcile(...inputs);
  assert.deepEqual(inputs, saved);
  assert.deepEqual(report.speakerMap, { 'Speaker 1': 'Speaker 2', 'Speaker 2': 'Speaker 1' });
  assert.deepEqual(report.differences, []);
  assert.equal(report.changes.length, 2);
  assert.deepEqual(rows.slice(-3).map(({ start, speaker, text }) => [start, speaker, text]), [
    [9, 'Speaker 1', 'Sen bilirsin.'], [10, 'Speaker 2', 'Fark etmez ya, olabilir.'],
    [20, 'Speaker 1', 'E gidelim o zaman.'],
  ]);
  assert.equal(rows.map(t => t.text).join(' '), inputs[0].words.map(w => w.word).join(' '));
});

test('lists changed numbers, missing words, and extra speech without importing guesses', () => {
  const [mai, soniox] = pair([[0, 0, 1, 'İndirimli hali 1900. Evet. Evet.']]);
  soniox.tokens[0].text = ' indirimli';
  soniox.tokens[2].text = ' 2.700.';
  soniox.tokens[4].start_ms += 6000;
  soniox.tokens[4].end_ms += 6000;
  const { rows, report } = reconcile(mai, soniox);
  assert.equal(rows[0].text, 'İndirimli hali 1900. Evet. Evet.');
  assert.equal(report.matchedWords, 3);
  assert.equal(report.differences[0].kind, 'number');
  assert.equal(report.differences[0].mai, '1900.');
  assert.equal(report.differences[0].soniox, '2.700.');
  assert.equal(report.differences[1].mai, 'Evet.');
  assert.equal(report.differences[1].soniox, 'Evet.');
});

test('a timestamp shift between identical repeated digits creates no number disagreement', () => {
  const [mai, soniox] = pair([[1, 0, 1, 'Code'], [15.8, 0, 1, '5'], [16.2, 0, 1, '5']]);
  for (const token of soniox.tokens.slice(1)) {
    token.start_ms -= 400;
    token.end_ms -= 400;
  }
  const { report } = reconcile(mai, soniox);
  assert.equal(report.matchedWords, 3);
  assert.deepEqual(report.differences, []);
  assert.deepEqual(report.speakerMap, { 'Speaker 1': 'Speaker 1' });
});

test('each repetition is used once, choosing the closest match within 800 ms', () => {
  const [mai, soniox] = pair([[1, 0, 1, '5 5'], [2.3, 0, 1, 'word'], [5, 0, 1, '5']]);
  soniox.tokens.shift();
  soniox.tokens[1].start_ms = 3100;
  soniox.tokens[1].end_ms = 3300;
  soniox.tokens.at(-1).start_ms = 5801;
  soniox.tokens.at(-1).end_ms = 5901;
  const { report } = reconcile(mai, soniox);
  assert.equal(report.matchedWords, 2);
  assert.deepEqual(report.differences.map(d => [d.start, d.mai, d.soniox]), [[1, '5', ''], [5, '5', '5']]);
});

test('low global speaker agreement leaves IDs unresolved', () => {
  const [mai, soniox] = pair([[0, 0, 1, 'first three words'], [2, 1, 1, 'next three words']]);
  const { rows, report } = reconcile(mai, soniox);
  assert.deepEqual(report.speakerMap, {});
  assert.deepEqual(report.changes, []);
  assert.equal(report.unresolvedSpeakers[1].reason, 'unmapped_speaker');
  assert.equal(rows[1].speaker, 'Speaker 2');
});

test('isolated echoes and mid-sentence splits are flagged without changing speakers', () => {
  const [mai, soniox] = pair([
    ...agreement, [11, 0, 1, 'What?'], [16, 0, 2, 'I think'], [16.6, 0, 1, 'so too.'],
  ]);
  const { rows, report } = reconcile(mai, soniox);
  assert.deepEqual(report.changes, []);
  assert.deepEqual(report.unresolvedSpeakers.map(s => s.reason), ['few_matches', 'unclear_boundary']);
  assert.equal(rows.at(-1).text, 'I think so too.');
});

test('a missing phrase cannot shift the next match or change its speaker', () => {
  const [mai, soniox] = pair([[0, 0, 1, 'One two three four five six.']]);
  soniox.tokens.splice(2, 2);
  soniox.tokens.unshift({ start_ms: 0, end_ms: 10, text: ' First.', speaker: '1' });
  const { report } = reconcile(mai, soniox);
  assert.equal(report.matchedWords, 4);
  assert.deepEqual(report.differences.map(d => [d.mai, d.soniox]), [['', 'First.'], ['three four', '']]);
  assert.equal(report.changes.length, 0);
});

test('does not suppress a difference in decimal position or sign', () => {
  const [mai, soniox] = pair([[0, 0, 1, '.5 and -2%']]);
  soniox.tokens[0].text = ' 5';
  soniox.tokens[2].text = ' 2%';
  const { report } = reconcile(mai, soniox);
  assert.deepEqual(report.differences.map(d => [d.kind, d.mai, d.soniox]), [
    ['number', '.5', '5'], ['number', '-2%', '2%'],
  ]);
});

test('does not extend speaker evidence across an omitted sentence', () => {
  const [mai, soniox] = pair([...agreement, [11, 0, 1, 'Hello there. This phrase is missing. Bye now.']]);
  soniox.tokens.splice(18, 4);
  const { rows } = reconcile(mai, soniox);
  assert.deepEqual(rows.slice(-3).map(r => r.speaker), ['Speaker 2', 'Speaker 1', 'Speaker 2']);
  assert.equal(rows.at(-2).text, 'This phrase is missing.');
});

// [time, global MAI speaker, Soniox speaker, words, part, local MAI speaker]
function multipart(lines) {
  const [mai, soniox] = pair(lines);
  for (const item of mai.words) {
    const line = lines.findLast(([start]) => item.start >= start);
    item.part = line[4];
    item.localSpeaker = line[5];
  }
  return [mai, soniox];
}

test('uses whole-part matches to rejoin speakers whose local IDs restart across clips', () => {
  const inputs = multipart([
    [0, 0, 2, 'A first speaker.', 0, 0],
    [4, 1, 1, 'A second speaker.', 0, 1],
    [30, 2, 1, 'Second voice returns after silence.', 1, 0],
    [36, 3, 2, 'First voice returns after silence.', 1, 1],
  ]);
  inputs[0].words.splice(6, 0, { type: 'audio_event', start: 20, end: 21, word: '[sound]' });
  inputs[1].tokens.at(-1).text = ' quiet.';
  const saved = structuredClone(inputs);
  const { rows, report } = reconcile(...inputs);
  assert.deepEqual(inputs, saved);
  assert.deepEqual(rows.map(row => row.speaker), ['Speaker 1', 'Speaker 2', 'Speaker 2', 'Speaker 1']);
  assert.equal(rows.at(-1).text, 'First voice returns after silence.');
  assert.equal(report.partSpeakerChanges, 2);
  assert.deepEqual(report.partSpeakers.at(-1), {
    part: 1, localSpeaker: 'Speaker 2', mergedSpeaker: 'Speaker 4',
    sonioxSpeaker: 'Speaker 2', speaker: 'Speaker 1',
  });
  assert.deepEqual(report.changes, []);
});

test('a mistaken overlap merge cannot assign one label to distinct confirmed voices', () => {
  const inputs = multipart([
    [0, 0, 1, 'First voice speaking.', 0, 0],
    [2, 0, 2, 'Different voice speaking.', 1, 0],
    [4, 2, 2, 'Same voice returning.', 2, 0],
  ]);
  const { rows, report } = reconcile(...inputs);
  const labels = report.partSpeakers.map(s => s.speaker);
  assert.notEqual(labels[0], labels[1]);
  assert.equal(labels[1], labels[2]);
  assert.equal(rows.length, 2);
});

test('a weakly matched local ID remains separate when a confirmed identity takes its label', () => {
  const inputs = multipart([
    [0, 0, 1, 'First voice speaking.', 0, 0],
    [20, 0, 2, 'Maybe.', 1, 0],
    [21, 1, 1, 'First voice returns.', 1, 1],
  ]);
  const { rows, report } = reconcile(...inputs);
  assert.equal(rows[0].speaker, rows[2].speaker);
  assert.notEqual(rows[1].speaker, rows[2].speaker);
  assert.equal(report.partSpeakers[1].sonioxSpeaker, null);
  assert.equal(report.unresolvedSpeakers[0].reason, 'unmapped_speaker');
});

test('one clip gives the same report as a whole recording', () => {
  const inputs = multipart(agreement.map(line => [...line, 0, line[1]]));
  assert.deepEqual(reconcile(...inputs), reconcile(...pair(agreement)));
});

test('carries a confirmed identity through an overlap when the next appearance is short', () => {
  const [mai, soniox] = multipart([
    [0, 0, 1, 'First voice speaking.', 0, 0],
    [20, 2, 1, 'First voice returning.', 1, 1],
    [40, 2, 1, 'Yes.', 2, 0],
  ]);
  const { rows, report } = reconcile(mai, soniox);
  assert.equal(report.partSpeakers[2].sonioxSpeaker, null);
  assert.deepEqual(rows.map(row => row.speaker), ['Speaker 1', 'Speaker 1', 'Speaker 1']);
});
