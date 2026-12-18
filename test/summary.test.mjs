import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  SUMMARY_MODELS, parseTranscript, renderSummary, sourceNote, summaryPayload,
} from '../src/summary.mjs';

const rows = [
  { start: 65, speaker: 'A', text: 'Ödemeyi sordum.' },
  { start: 65, speaker: 'B', text: 'Yarın ara.' },
];
const note = `# Ödeme

> [!summary] Summary
> Ödeme soruldu. [@1]

> [!todo] Action items
> - [ ] Yarın aramak. [@2]`;

function render(text = note, turns = rows) {
  return renderSummary(text, turns, {
    model: SUMMARY_MODELS.sol, style: 'topics', sourceTitle: 'Trip - Transcript',
  });
}

test('parse Plaud and Markdown, normalize generic labels and preserve names', () => {
  assert.deepEqual(parseTranscript('\uFEFF00:00:00 Ekin\r\nNerede?\r\n\r\n00:00:01 Cihaz sesi\r\nSolda.'), [
    { start: 0, speaker: 'Ekin', text: 'Nerede?' },
    { start: 1, speaker: 'Device', text: 'Solda.' },
  ]);
  const markdown = '# Trip\n\n> Context\n\n**01:01:01 · Konuşmacı 2**  \nTwo\n lines.';
  assert.deepEqual(parseTranscript(markdown), [{ start: 3661, speaker: 'Speaker 2', text: 'Two lines.' }]);
  for (const invalid of [
    '', 'only prose', '00:60:00 A\nText.', '00:00:00 A\nText.\n\nbad paragraph',
    '9007199254740992:00:00 A\nText.', '00:00:00 A\n^t1',
  ]) {
    assert.throws(() => parseTranscript(invalid), SyntaxError);
  }
});

test('source note roundtrip does not duplicate block IDs for simultaneous turns', () => {
  const source = sourceNote(rows, 'Trip - Transcript');
  assert.deepEqual(parseTranscript(source), rows);
  assert.ok(source.includes('**00:01:05 · B**  \nYarın ara. ^t2'));
  assert.ok(render().includes('Ödeme soruldu. [[Trip - Transcript#^t1|01:05]]'));
  assert.ok(render().includes('> - [ ] Yarın aramak. [[Trip - Transcript#^t2|01:05]]'));
});

test('preserve the first turn immediately after a heading or quote', () => {
  for (const preamble of ['# Trip', '## Trip\r\n> Context', '# Trip\r\n19:00 Recording']) {
    const parsed = parseTranscript(preamble + '\r\n**00:00:01 · A**\r\nFirst.\r\n\r\n00:00:02 B\r\nSecond.');
    assert.deepEqual(parsed, [
      { start: 1, speaker: 'A', text: 'First.' },
      { start: 2, speaker: 'B', text: 'Second.' },
    ]);
  }
});

test('generated transcripts preserve spaces inside a turn across stages', () => {
  const turns = [{ start: 10, speaker: 'A', text: 'Total  1\u202f000\u202f€\ttomorrow.' }];
  const source = sourceNote(turns, 'Trip');
  assert.deepEqual(parseTranscript(source), turns);
  assert.equal(sourceNote(parseTranscript(source), 'Trip'), source);
});

test('source titles beginning with @ do not count as malformed model markers', () => {
  const options = { model: SUMMARY_MODELS.sol, style: 'topics', sourceTitle: '@Trip - Transcript' };
  assert.ok(renderSummary(note, rows, options).includes('[[@Trip - Transcript#^t1|01:05]]'));
  assert.throws(() => renderSummary(note + ' [@oops]', rows, options), /Malformed source/);
});

test('all styles keep English system instructions, number turns and let spoken language guide content', () => {
  const input = parseTranscript('00:00:00 Konuşmacı 1\nCall tomorrow.\n\n00:00:03 B\nSure.');
  for (const style of ['brief', 'journal', 'note', 'topics']) {
    const prompt = readFileSync(new URL(`../prompts/${style}.txt`, import.meta.url), 'utf8');
    const data = summaryPayload(input, SUMMARY_MODELS.sol, prompt);
    assert.equal(data.model, 'openai/gpt-6.2-sol');
    assert.equal(data.max_tokens, 6000);
    assert.equal(data.messages[0].role, 'system');
    assert.match(data.messages[0].content, /main language/);
    assert.ok(data.messages[0].content.endsWith(prompt.trim()));
    assert.deepEqual(data.messages[1], { role: 'user', content: '[@1] Speaker 1 — Call tomorrow.\n[@2] B — Sure.' });
    assert.deepEqual(data.reasoning, { effort: 'low', exclude: true });
  }
  assert.equal(summaryPayload(input, SUMMARY_MODELS.opus, 'Custom').reasoning.effort, 'low');
  assert.equal(summaryPayload(input, 'vendor/other', 'Custom').reasoning, undefined);
});

test('English properties and callouts, conversation language in the body', () => {
  const result = render(note.replace('Summary', 'Kısaca').replace('Action items', 'Yapılacaklar')
    + '\n\n> [!note]- Ayrıntılar\n> Yarın. [@2]\n\n> [!question] Sorular\n> Ne zaman? [@1]'
    + '\n\n> [!quote] Alıntı\n> Yarın ara. [@2]');
  assert.ok(result.startsWith('---\ntags:\n  - voice-note\nmodel: "openai/gpt-6.2-sol"\nprompt: "topics"\nsource: "[[Trip - Transcript]]"\n---\n\n# Ödeme'));
  assert.ok(result.includes('> [!summary] Summary\n> Ödeme soruldu.'));
  assert.ok(result.includes('> [!todo] Action items\n> - [ ] Yarın aramak.'));
  assert.ok(result.includes('> [!note]- Details\n> Yarın.'));
  assert.ok(result.includes('> [!question] Open questions\n> Ne zaman?'));
  assert.ok(result.includes('> [!quote] Quote\n> Yarın ara.'));
  assert.ok(!render('# Payment\n\n> [!summary] Summary\n> Payment discussed. [@1]').includes('[ ]'));
});

test('reject tasks without sources, completed tasks and numbered speaker references', () => {
  for (const task of [
    'Konuşmacı 2', 'KATILIMCI #1', 'Call Speaker 1', '**Participant 2**',
    'Speaker-2: send memo', 'Konuşmacı–1: Gönder', 'Participant (2)', 'Speaker: #2',
  ]) {
    assert.throws(() => render(note.replace('Yarın aramak.', task)), /numbered speaker/);
  }
  assert.throws(() => render(note.replace('[@2]', '')), /source/);
  assert.throws(() => render(note.replace('Yarın aramak. ', '')), /unchecked/);
  assert.throws(() => render(note.split('\n> - [ ]')[0]), /Empty Action items/);
  assert.throws(() => render(note + '\n\n> [!todo] Extra'), /Duplicate Action items/);
  assert.throws(() => render(note.replace('- [ ]', '- [x]')), /unchecked/);
  assert.throws(() => render(note.replace('> [!todo] Action items\n', '')), /Action items/);
  for (const task of ['1. [ ] Speaker 2: Call.', '> 2) [x] Done.']) {
    assert.throws(() => render(note + '\n\n' + task), /Action items/);
  }
});

test('reject malformed evidence and unsafe model output', () => {
  for (const invalid of [
    note.replace('[@2]', '[@0]'), note.replace('[@1]', '[@8]'), note + ' [@1-2]',
    '# Summary\n\n> [!summary] Summary\n> No sources.', 'No Markdown',
    note + '\n![[file]]', note + ' [click](url)', note + ' <script>', note + '\n> [!other]',
    note + '\n\n[click][ref]\n\n[ref]: https://example.org/',
    note + '\n\n> [ref]\n>\n> [ref]:\n>   https://example.org/',
  ]) assert.throws(() => render(invalid));
});

test('table evidence sorts and merges nearby citations, escaping pipes', () => {
  const turns = [
    ...rows, { start: 77.9, speaker: 'B', text: 'Sonra.' }, { start: 4205, speaker: 'A', text: 'Peki.' },
  ];
  const result = render(note + '\n\n| [@3] [@2] [@4][@2] |', turns);
  assert.ok(result.includes('[[Trip - Transcript#^t2\\|01:05–01:17]] [[Trip - Transcript#^t4\\|01:10:05]]'));
});

test('tables without outer pipes escape source links but ordinary prose does not', () => {
  const result = render(note + '\n\nDevice | Price\n:--- | ---:\nMac | 1,000 [@1]\nPC | 500 [@2]\n\nA | B [@1]');
  assert.ok(result.includes('Mac | 1,000 [[Trip - Transcript#^t1\\|01:05]]'));
  assert.ok(result.includes('PC | 500 [[Trip - Transcript#^t2\\|01:05]]'));
  assert.ok(result.includes('A | B [[Trip - Transcript#^t1|01:05]]'));
});
