// MPEG Layer III frame sizes. MPEG-2 and 2.5 share the lower bitrate table.
const mpeg1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const mpeg2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const rates = [44100, 48000, 32000];

function invalid(reason, offset) {
  throw Object.assign(new Error(`Cannot split MP3 at byte ${offset}. ${reason}`),
    { code: 'INVALID_MP3', exitCode: 2 });
}

function skipId3(bytes) {
  let offset = 0;
  while (bytes.toString('latin1', offset, offset + 3) === 'ID3') {
    const version = bytes[offset + 3];
    if (offset + 10 > bytes.length || version < 2 || version > 4) invalid('Invalid ID3 header.', offset);
    let size = 0;
    for (const digit of bytes.subarray(offset + 6, offset + 10)) {
      if (digit >= 128) invalid('Invalid ID3 size.', offset);
      size = size * 128 + digit;
    }
    const footer = version === 4 && (bytes[offset + 5] & 0x10) ? 10 : 0;
    offset += 10 + size + footer;
    if (offset > bytes.length) invalid('Truncated ID3 tag.', offset);
  }
  return offset;
}

// Keep every complete audio frame. Resynchronizing after a corrupt frame
// would silently drop speech and shift every subsequent timestamp.
function scanFrames(bytes, { index = false } = {}) {
  const offsets = index ? [] : undefined;
  let count = 0;
  let offset = skipId3(bytes);
  let end = bytes.length;
  if (end >= 128 && bytes.toString('latin1', end - 128, end - 125) === 'TAG') end -= 128;
  let rate, samples;
  while (offset < end) {
    if (offset + 4 > end) invalid('Truncated frame header.', offset);
    const header = bytes.readUInt32BE(offset);
    const version = (header >>> 19) & 3;
    const bitrate = (version === 3 ? mpeg1 : mpeg2)[(header >>> 12) & 15];
    const hz = rates[(header >>> 10) & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4);
    if ((header >>> 21) !== 0x7ff || ((header >>> 17) & 3) !== 1 || version === 1 || !hz || !bitrate) {
      invalid('Expected an MPEG Layer III frame. Check for damaged or unsupported audio.', offset);
    }
    if (rate && rate !== hz) invalid('Sample rate changes inside the recording.', offset);
    samples = version === 3 ? 1152 : 576;
    const padding = (header >>> 9) & 1;
    const length = Math.floor(samples * 125 * bitrate / hz) + padding;
    if (offset + length > end) invalid('Truncated audio frame.', offset);
    if (!rate) {
      // The Xing/Info seek table describes the whole file. Never copy its
      // duration into an individual part or count it as a frame of speech.
      rate = hz;
      const mono = ((header >>> 6) & 3) === 3;
      const sideBytes = version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
      const tag = offset + 4 + sideBytes + ((header >>> 16) & 1 ? 0 : 2);
      const marker = bytes.toString('latin1', tag, tag + 4);
      if (marker === 'Info' || marker === 'Xing') {
        offset += length;
        continue;
      }
    }
    offsets?.push(offset);
    count++;
    offset += length;
  }
  if (!count) invalid('No audio frames found.', offset);
  offsets?.push(end);
  return { count, samples, rate, offsets };
}

export function mp3Duration(bytes) {
  try {
    const { count, samples, rate } = scanFrames(bytes);
    return count * samples / rate;
  } catch (error) {
    // Providers can accept files that our stricter splitter cannot index.
    if (error.code !== 'INVALID_MP3') throw error;
  }
}

function lowerBound(offsets, value) {
  let lo = 0, hi = offsets.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsets[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// All positions are measured from the same frame clock, including VBR audio.
// Overlapping context lets the next decoder prime its bit reservoir and lets
// transcription reconcile speaker labels without risking words at a cut.
export function splitMp3(bytes, { maxBytes = 10_000_000, maxSeconds = 2250, overlapSeconds = 12 } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || !Number.isFinite(maxSeconds) || maxSeconds <= 0
      || !Number.isFinite(overlapSeconds) || overlapSeconds < 0) throw new RangeError('Invalid MP3 split limits');
  const { count, samples, rate, offsets } = scanFrames(bytes, { index: true });
  const maxFrames = Math.floor(maxSeconds * rate / samples);
  const overlap = Math.round(overlapSeconds * rate / samples);
  const part = (from, to) => ({
    audio: bytes.subarray(offsets[from], offsets[to]),
    start: from * samples / rate,
    end: to * samples / rate,
  });

  // Pack from the end to find the minimum number of parts and earliest
  // feasible starts. Then balance durations without exceeding either cap.
  const earliest = [];
  let end = count;
  while (true) {
    const from = Math.max(end - maxFrames, lowerBound(offsets, offsets[end] - maxBytes));
    if (!from) break;
    if (from + overlap >= end) throw new RangeError('MP3 part limits leave no room for the requested overlap');
    earliest.push(from);
    end = from + overlap;
  }
  const parts = [];
  let start = 0;
  while (earliest.length) {
    const ideal = start + Math.ceil((count - start - overlap) / (earliest.length + 1));
    const byteLimit = lowerBound(offsets, offsets[start] + maxBytes + 1) - 1;
    const latest = Math.min(byteLimit, start + maxFrames) - overlap;
    const next = Math.min(latest, Math.max(earliest.pop(), ideal));
    parts.push(part(start, next + overlap));
    start = next;
  }
  parts.push(part(start, count));
  return parts;
}
