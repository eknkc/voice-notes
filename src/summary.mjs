import { readFileSync } from 'node:fs';

export const SUMMARY_MODELS = Object.freeze({
  sol: 'openai/gpt-6.2-sol',
  opus: 'anthropic/claude-opus-5.5',
});

const callouts = new Map([
  ['summary', 'Summary'], ['abstract', 'Summary'], ['todo', 'Action items'],
  ['question', 'Open questions'], ['note', 'Details'], ['quote', 'Quote'],
]);

function label(speaker) {
  if (speaker === 'Cihaz sesi') return 'Device';
  return speaker.replace(/^Konuşmacı (\d+)$/, 'Speaker $1');
}

// Read both a plain Plaud export and Markdown transcripts, including our own
// linked source notes. Turn IDs get regenerated even if the user edited a turn.
export function parseTranscript(markdown) {
  const rows = [];
  const blocks = markdown.trim().split(/\r?\n\s*\r?\n/);
  for (let block of blocks) {
    if (!block) continue;
    if (!rows.length && /^(?:#{1,2}|>) /.test(block)) {
      const firstTurn = block.search(/^(?:\*\*)?\d{2,}:\d\d:\d\d/m);
      if (firstTurn === -1) continue;
      block = block.slice(firstTurn);
    }
    const [header, ...lines] = block.split(/\r?\n/);
    const match = /^(?:\*\*)?(\d{2,}):([0-5]\d):([0-5]\d)\s+(?:·\s+)?(.+?)(?:\*\*)?\s*$/.exec(header);
    // Fold wrapped lines without changing spaces in the generated transcript.
    const text = lines.map(line => line.trim()).join(' ').replace(/(?:^| )\^t\d+$/, '');
    if (!match || !text) {
      throw new SyntaxError(`Expected HH:MM:SS and speaker above transcript paragraph ${rows.length + 1}`);
    }
    const [, hours, minutes, seconds, speaker] = match;
    const start = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
    if (!Number.isSafeInteger(start)) throw new SyntaxError('Invalid transcript timestamp');
    rows.push({ start, speaker: label(speaker), text });
  }
  if (!rows.length) throw new SyntaxError('Empty transcript');
  return rows;
}

function clock(start) {
  const seconds = Math.floor(start);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
}

export function sourceNote(rows, sourceTitle) {
  const turns = rows.map(({ start, speaker, text }, index) =>
    `**${clock(start)} · ${label(speaker)}**  \n${text} ^t${index + 1}`);
  return [`# ${sourceTitle}`, ...turns].join('\n\n') + '\n';
}

export function summaryPayload(rows, modelId, styleText) {
  const base = readFileSync(new URL('../prompts/base.txt', import.meta.url), 'utf8');
  const numbered = rows.map(({ speaker, text }, index) =>
    `[@${index + 1}] ${label(speaker)} — ${text}`).join('\n');
  const data = {
    model: modelId,
    max_tokens: 6000,
    messages: [
      { role: 'system', content: base.trim() + '\n\n' + styleText.trim() },
      { role: 'user', content: numbered },
    ],
  };
  if (Object.values(SUMMARY_MODELS).includes(modelId)) {
    data.reasoning = { effort: 'low', exclude: true };
  }
  return data;
}

// A cluster of nearby citations links to the first block in each 90 s span.
// Link by turn number because multiple turns can start in the same second.
function links(cluster, rows, sourceTitle, separator) {
  const ids = new Set(Array.from(cluster.matchAll(/\[@(\d+)\]/g), m => Number(m[1])));
  const spans = [];
  for (const id of [...ids].sort((a, b) => a - b)) {
    if (id < 1 || id > rows.length) throw new Error('Unknown source in summary');
    const time = Math.floor(rows[id - 1].start);
    const stamp = clock(time).replace(/^00:/, '');
    const previous = spans.at(-1);
    if (!previous || time - previous.time > 90 || time < previous.time) {
      spans.push({ id, time, first: stamp, last: stamp });
    } else {
      previous.last = stamp;
    }
  }
  return spans.map(({ id, first, last }) => {
    const range = first === last ? first : first + '–' + last;
    return `[[${sourceTitle}#^t${id}${separator}${range}]]`;
  }).join(' ');
}

function validateTask(line) {
  const action = line.replace(/\[@\d+\]/g, '').trimEnd();
  if (!/^> - \[ \] \S/.test(action) || !/\[@\d+\]/.test(line)) {
    throw new Error('Expected an unchecked task with a source in Action items');
  }
  // Fold Turkish accents for variants such as KONUŞMACI and Konusmaci.
  const task = action.toLowerCase().normalize('NFD').replace(/\p{M}|[*_]/gu, '').replaceAll('ı', 'i');
  if (/\b(?:speaker|konusmaci|participant|katilimci)[\s#:.(\p{Pd}]*\d+\b/u.test(task)) {
    throw new Error('Task mentions a numbered speaker');
  }
}

export function renderSummary(text, rows, { model, style, sourceTitle, duration }) {
  const body = text.trim().replaceAll('\r\n', '\n');
  if (!/^# \S/.test(body) || !/^> \[!(?:summary|abstract)\]/m.test(body)) {
    throw new Error('Expected a Markdown title and Summary callout');
  }
  const referenceDefinition = /^[ \t]*(?:(?:>|[-+*]|\d+[.)])[ \t]*)*\[(?:\\.|[^\[\]\\])+\]:/m;
  if (/\[\[|!\[|\]\(|```|~~~|<\/?[a-zA-Z]/.test(body) || referenceDefinition.test(body)) {
    throw new Error('Unexpected links, HTML or code in summary');
  }
  if (/\[@(?!\d+\])/.test(body)) throw new Error('Malformed source marker in summary');

  // Tables can omit both outer pipes. The delimiter row identifies their header.
  const tableDivider = /^\s*(?:>\s*)?(?:\|\s*)?:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
  let inTable = false;
  let inTasks = false;
  let todoSeen = false;
  let taskSeen = false;
  let cited = false;
  const output = body.split('\n').map((line, index, lines) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed === '>') inTable = false;
    else if (line.includes('|') && tableDivider.test(lines[index + 1])) inTable = true;
    const header = /^> \[!(\w+)\]([-+]?)(?:\s.*)?$/.exec(line);
    if (header) {
      const [, kind, fold] = header;
      if (!callouts.has(kind)) throw new Error('Unsupported summary callout');
      inTasks = kind === 'todo';
      if (inTasks && todoSeen) throw new Error('Duplicate Action items callout');
      if (inTasks) todoSeen = true;
      return `> [!${kind}]${fold} ${callouts.get(kind)}`;
    }
    if (line.includes('[!')) throw new Error('Malformed summary callout');
    if (!line.startsWith('>')) inTasks = false;
    if (inTasks && trimmed !== '>') {
      validateTask(line);
      taskSeen = true;
    }
    if (!inTasks && /^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[.\]/.test(line)) {
      throw new Error('Expected tasks inside an Action items callout');
    }
    const separator = inTable || /^\s*(?:>\s*)?\|/.test(line) ? '\\|' : '|';
    return line.replace(/\[@\d+\](?:[ \t]*\[@\d+\])*/g, cluster => {
      cited = true;
      return links(cluster, rows, sourceTitle, separator);
    });
  });
  if (todoSeen && !taskSeen) throw new Error('Empty Action items callout');
  if (!cited) throw new Error('Missing sources in summary');
  const properties = { model, prompt: style, source: `[[${sourceTitle}]]` };
  if (duration != null) properties.duration = clock(Math.round(duration));
  const frontmatter = Object.entries(properties).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  return ['---', 'tags:', '  - voice-note', ...frontmatter, '---', '', ...output, ''].join('\n');
}
