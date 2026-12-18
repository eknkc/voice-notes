import { align } from './alignment.mjs';

// A clip's speaker IDs only make sense within that clip. Carry the original
// IDs alongside provisional global ones for full-recording Soniox alignment.
function absoluteWords({ raw, start }, part) {
  if (!Array.isArray(raw?.words)) {
    if (typeof raw?.text === 'string' && !raw.text.trim()) return [];
    throw new Error('Missing timed words in transcription part ' + (part + 1));
  }
  const absolute = time => Number((start + time).toFixed(6));
  return raw.words.flatMap(w => {
    const timed = Number.isFinite(w?.start) && w.start >= 0 && Number.isFinite(w.end) && w.end >= w.start;
    const event = w?.type === 'audio_event';
    if (event && !timed) return [];
    const localSpeaker = typeof w?.speaker === 'string' && /^\d+$/.test(w.speaker) ? Number(w.speaker) : w?.speaker;
    const validSpeaker = Number.isSafeInteger(localSpeaker) && localSpeaker >= 0;
    if (!timed || (!event && (!validSpeaker || typeof w.word !== 'string' || !w.word.trim()))) {
      throw new Error('Invalid timed word in transcription part ' + (part + 1));
    }
    return [{ ...w, part, localSpeaker, start: absolute(w.start), end: absolute(w.end) }];
  });
}

function overlap(words, start, end) {
  const entries = [];
  for (let i = words.findLastIndex(w => w.start < start) + 1; i < words.length; i++) {
    const w = words[i];
    if (w.start >= end) break;
    if (w.type === 'audio_event') continue;
    const key = w.word.trim().normalize('NFKC').toLowerCase().replaceAll('\u0307', '')
      .replace(/^[“"'(]+|[.,!?:;”"')]+$/gu, '');
    entries.push({ ...w, i, key, rank: entries.length });
  }
  return entries;
}

function identities(pairs) {
  const mapping = new Map();
  const old = new Map(), local = new Map(), votes = new Map();
  const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  for (const [a, b] of pairs) {
    count(old, a.speaker);
    count(local, b.localSpeaker);
    if (!votes.has(b.localSpeaker)) votes.set(b.localSpeaker, new Map());
    count(votes.get(b.localSpeaker), a.speaker);
  }
  // Only reuse an ID with at least two shared words and a reciprocal
  // two-thirds majority. Otherwise allocate a fresh ID for this clip.
  for (const [id, row] of votes) {
    for (const [speaker, n] of row) {
      if (n >= 2 && 3 * n >= 2 * Math.max(old.get(speaker), local.get(id))) mapping.set(id, speaker);
    }
  }
  return mapping;
}

function joinPoint(previous, next, start, end) {
  const left = overlap(previous, start, end);
  const right = overlap(next, start, end);
  const pairs = align(left, right).map(({ i, j }) => [left[i], right[j]]);
  const mapping = identities(pairs);
  const seam = (i, j) => ({ i, append: next.slice(j), mapping });
  const middle = (start + end) / 2;
  // Prefer a shared word near the middle. Keep exactly one copy, choosing
  // the side that preserves time order when model timestamps differ.
  // Among nearby anchors, prefer the seam that keeps more speech when
  // one side dropped a word. Ignore extra audio events in this score.
  const distance = ([a]) => Math.abs(a.start - middle);
  const retained = ([a, b]) => a.rank - b.rank;
  const closest = pairs.reduce((min, pair) => Math.min(min, distance(pair)), Infinity);
  pairs.sort((a, b) => {
    if (Math.max(distance(a), distance(b)) <= closest + 1) {
      return retained(b) - retained(a) || distance(a) - distance(b);
    }
    return distance(a) - distance(b);
  });
  for (const [a, b] of pairs) {
    if (!next[b.i + 1] || next[b.i + 1].start >= a.start) return seam(a.i + 1, b.i + 1);
    if (!previous[a.i - 1] || previous[a.i - 1].start <= b.start) return seam(a.i, b.i);
  }
  // No common words. Keep the whole overlap if only one side caught speech.
  const before = (words, time) => words.findLastIndex(w => w.start < time) + 1;
  let cut = middle;
  if (left.length && !right.length) cut = end;
  else if (right.length && !left.length) cut = start;
  else if (left.at(-1)?.end <= right[0]?.start) cut = (left.at(-1).end + right[0].start) / 2;
  else if (right.at(-1)?.end <= left[0]?.start) {
    // The next clip heard the earlier phrase and the previous clip heard the
    // later one. A single cut in the usual direction could discard both.
    cut = (right.at(-1).end + left[0].start) / 2;
    const early = next.slice(0, before(next, cut));
    const late = previous.slice(before(previous, cut));
    return { i: before(previous, start), append: early.concat(late, next.slice(before(next, end))), mapping };
  }
  return seam(before(previous, cut), before(next, cut));
}

export function mergeParts(parts) {
  const words = [];
  let nextId = 0;
  for (const [part, clip] of parts.entries()) {
    if (!Number.isFinite(clip.start) || !Number.isFinite(clip.end) || clip.start < 0 || clip.end <= clip.start
        || (part && clip.start <= parts[part - 1].start)) throw new Error('Invalid transcription part bounds');
    const items = absoluteWords(clip, part);
    const { i, append, mapping } = part
      ? joinPoint(words, items, clip.start, parts[part - 1].end)
      : { i: 0, append: items, mapping: new Map() };
    words.length = i;
    for (const item of append) {
      const id = item.localSpeaker;
      if (item.part === part && Number.isSafeInteger(id) && id >= 0) {
        if (!mapping.has(id)) mapping.set(id, part ? nextId++ : id);
        item.speaker = mapping.get(id);
        nextId = Math.max(nextId, item.speaker + 1);
        if (/^speaker_\d+$/.test(item.speaker_label)) item.speaker_label = 'speaker_' + item.speaker;
      }
      words.push(item);
    }
  }
  const text = words.filter(w => w.type !== 'audio_event').map(w => w.word).join(' ');
  return { mergeVersion: 2, words, text, duration: parts.at(-1)?.end ?? 0 };
}
