import { align } from './alignment.mjs';
import { groupTurns, sameSpeakerRun, words } from './speech.mjs';

// Keep the original words for the transcript. Only the comparison key ignores
// case and surrounding punctuation. Preserve decimal points, signs and units.
function prepare(raw) {
  const items = words(raw);
  for (const item of items) {
    item.key = item.text.normalize('NFKC').toLowerCase().replaceAll('\u0307', '')
      .replace(/^\p{P}+/u, prefix => prefix.replace(/[^%.,+-]/g, ''))
      .replace(/\p{P}+$/u, suffix => suffix.replace(/[^%+-]/g, ''));
  }
  return items;
}

function markRuns(items) {
  let run;
  for (const [index, item] of items.entries()) {
    const previous = items[index - 1];
    if (!sameSpeakerRun(previous, item) || previous.identity !== item.identity) {
      run = { first: index };
    }
    run.last = index;
    item.run = run;
  }
}

// Speaker numbers are independent between services. Require at least three
// anchors and a two-thirds majority in BOTH directions before mapping an ID.
function mapSpeakers(mai, soniox, pairs, speaker = word => word.speaker) {
  const votes = new Map();
  const counts = new Map();
  for (const { i, j } of pairs) {
    const a = speaker(mai[i]);
    const b = soniox[j].speaker;
    if (!votes.has(b)) votes.set(b, new Map());
    const row = votes.get(b);
    row.set(a, (row.get(a) ?? 0) + 1);
    counts.set(a, (counts.get(a) ?? 0) + 1);
  }
  const mapping = {};
  for (const [b, row] of votes) {
    const total = [...row.values()].reduce((sum, n) => sum + n, 0);
    for (const [a, n] of row) {
      if (n >= 3 && 3 * n >= 2 * Math.max(total, counts.get(a))) mapping[b] = a;
    }
  }
  return mapping;
}

// A speaker may be silent throughout the overlap or receive a different ID in
// each MAI request. Use the entire part to match against uninterrupted Soniox
// IDs before applying the ordinary, short-range speaker corrections.
function normalizeParts(raw, mai, soniox, pairs) {
  if (!raw.words?.some(w => w.part > 0)) return;
  const source = raw.words.filter(w => w.type !== 'audio_event');
  if (source.some(w => !Number.isInteger(w.part) || !Number.isInteger(w.localSpeaker))) return;
  if (source.every(w => w.part === source[0].part)) return;
  const parts = new Map();
  let highest = 0;
  for (const [index, item] of mai.entries()) {
    const { part } = source[index];
    const localSpeaker = 'Speaker ' + (source[index].localSpeaker + 1);
    if (!parts.has(part)) parts.set(part, { identities: new Map(), pairs: [] });
    const { identities } = parts.get(part);
    if (!identities.has(localSpeaker)) {
      identities.set(localSpeaker, { part, localSpeaker, mergedSpeaker: item.speaker, sonioxSpeaker: null });
      highest = Math.max(highest, Number(source[index].speaker) + 1);
    }
    item.identity = identities.get(localSpeaker);
  }
  for (const pair of pairs) parts.get(mai[pair.i].identity.part).pairs.push(pair);

  const canonical = new Map();
  const claimed = new Set();
  const aliases = new Map();
  for (const part of parts.values()) {
    const mapping = mapSpeakers(mai, soniox, part.pairs, word => word.identity.localSpeaker);
    for (const [sonioxSpeaker, local] of Object.entries(mapping)) {
      const id = part.identities.get(local);
      if (!canonical.has(sonioxSpeaker)) {
        // Retain the first reliable MAI number unless the overlap merge
        // already assigned it to another confirmed Soniox speaker.
        const name = claimed.has(id.mergedSpeaker) ? 'Speaker ' + ++highest : id.mergedSpeaker;
        claimed.add(name);
        canonical.set(sonioxSpeaker, name);
      }
      id.sonioxSpeaker = sonioxSpeaker;
      id.speaker = canonical.get(sonioxSpeaker);
      const prior = aliases.get(id.mergedSpeaker);
      aliases.set(id.mergedSpeaker, prior === undefined || prior === id.speaker ? id.speaker : null);
    }
  }

  const partSpeakers = [];
  for (const part of parts.values()) {
    const speakers = [...part.identities.values()];
    const used = new Set(speakers.map(s => s.speaker).filter(Boolean));
    for (const id of speakers) {
      // For short appearances keep a reliable overlap link. Conflicting
      // overlap links or a label already assigned here need their own ID.
      const alias = aliases.has(id.mergedSpeaker) ? aliases.get(id.mergedSpeaker) : id.mergedSpeaker;
      id.speaker ??= alias && !used.has(alias) ? alias : 'Speaker ' + ++highest;
      used.add(id.speaker);
      partSpeakers.push(id);
    }
  }
  for (const word of mai) word.speaker = word.identity.speaker;
  return partSpeakers;
}

function phrase(items) {
  return items.map(word => word.text).join(' ');
}

// Avoid cutting a sentence in half when an uncertain word sits between speakers.
function boundary(items, i) {
  const prev = items[i - 1], next = items[i];
  return !prev || !next || prev.run !== next.run || next.start - prev.end >= 0.5
    || /[.!?…。！？]$/u.test(prev.text);
}

// Every unmatched span is reviewable, including omissions from either stream.
function differences(mai, soniox, pairs) {
  const result = [];
  let a = 0, b = 0;
  for (const { i, j } of [...pairs, { i: mai.length, j: soniox.length }]) {
    if (i !== a || j !== b) {
      const left = mai.slice(a, i), right = soniox.slice(b, j);
      const start = Math.min(left[0]?.start ?? Infinity, right[0]?.start ?? Infinity);
      const end = Math.max(left.at(-1)?.end ?? 0, right.at(-1)?.end ?? 0);
      const kind = [...left, ...right].some(word => /\p{N}/u.test(word.text)) ? 'number' : 'wording';
      result.push({ start, end, kind, mai: phrase(left), soniox: phrase(right) });
    }
    a = i + 1;
    b = j + 1;
  }
  return result;
}

export function reconcile(maiRaw, sonioxRaw) {
  const mai = prepare(maiRaw), soniox = prepare(sonioxRaw);
  const pairs = align(mai, soniox);
  const partSpeakers = normalizeParts(maiRaw, mai, soniox, pairs);
  markRuns(mai);
  markRuns(soniox);
  const speakerMap = mapSpeakers(mai, soniox, pairs);
  const changes = [], unresolvedSpeakers = [];
  // A change may split a MAI turn, but cannot cross a pause or a speaker
  // boundary in either transcript. Never borrow evidence from a different run.
  for (let p = 0; p < pairs.length;) {
    const first = pairs[p];
    const a = mai[first.i], b = soniox[first.j];
    let q = p + 1;
    while (q < pairs.length && mai[pairs[q].i].run === a.run && soniox[pairs[q].j].run === b.run
        && pairs[q].i - pairs[q - 1].i <= 4 && pairs[q].j - pairs[q - 1].j <= 4) q++;
    const last = pairs[q - 1];
    const matches = q - p;
    const to = speakerMap[b.speaker];
    let left = first.i, right = last.i;
    // Include a short unmatched edge only if timing and the neighboring
    // anchors agree that it belongs to this speaker's turn.
    if ((!p || pairs[p - 1].i < a.run.first) && a.start - mai[a.run.first].start <= 1
        && mai[a.run.first].start >= soniox[b.run.first].start - 0.5) left = a.run.first;
    if ((q === pairs.length || pairs[q].i > a.run.last) && mai[a.run.last].start - mai[right].start <= 1
        && mai[a.run.last].start <= soniox[b.run.last].start + 0.5) right = a.run.last;
    p = q;
    if (to === a.speaker) continue;
    const span = mai.slice(left, right + 1);
    const entry = { start: span[0].start, end: span.at(-1).end, from: a.speaker,
      sonioxSpeaker: b.speaker, to: to ?? null, matches, text: phrase(span) };
    let reason;
    if (!to) reason = 'unmapped_speaker';
    else if (matches < 2 || 2 * matches < Math.max(span.length, last.j - first.j + 1)) reason = 'few_matches';
    else if (!boundary(mai, left) || !boundary(mai, right + 1)) reason = 'unclear_boundary';
    if (reason) {
      unresolvedSpeakers.push({ ...entry, reason });
      continue;
    }
    changes.push(entry);
    for (const word of span) word.speaker = to;
  }
  const report = {
    maiWords: mai.length, sonioxWords: soniox.length, matchedWords: pairs.length,
    speakerMap, changes, unresolvedSpeakers, differences: differences(mai, soniox, pairs),
  };
  if (partSpeakers) {
    report.partSpeakers = partSpeakers;
    report.partSpeakerChanges = partSpeakers.filter(id => id.speaker !== id.mergedSpeaker).length;
  }
  return { rows: groupTurns(mai), report };
}
