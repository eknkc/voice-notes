import { readFileSync } from 'node:fs';
import { resolve, parse } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { SPEECH_MODELS } from './speech.mjs';
import { SUMMARY_MODELS } from './summary.mjs';

const flags = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  json: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  offline: { type: 'boolean' },
  out: { type: 'string', short: 'o' },
  name: { type: 'string' },
  language: { type: 'string' },
  provider: { type: 'string' },
  'import-raw': { type: 'string' },
  model: { type: 'string' },
  prompt: { type: 'string' },
  pending: { type: 'boolean' },
  inbox: { type: 'string' },
};
const commands = ['transcribe', 'reconcile', 'summarize', 'process'];

export function usage(message, code = 'USAGE') {
  return Object.assign(new Error(message), { code, exitCode: 2 });
}

export function readKeys() {
  let env = {};
  try {
    env = parseEnv(readFileSync('.env', 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw usage('Cannot read .env in the current directory.', 'CONFIG');
  }
  const keys = {};
  for (const key of ['OPENROUTER_API_KEY', 'SONIOX_API_KEY']) {
    keys[key] = (process.env[key] ?? env[key] ?? '').trim();
  }
  return keys;
}

// Keep filenames portable and avoid Obsidian link delimiters and overlong paths.
export function safeLabel(input, limit = 72) {
  const plain = input.normalize('NFC').replace(/[[\]#\/\\|^:*?"<>\p{Cc}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  let label = '';
  for (const char of plain) {
    if (Buffer.byteLength(label + char) > limit) break;
    label += char;
  }
  return label.replace(/^[. ]+|[. ]+$/g, '') || 'Recording';
}

function summaryOptions({ model = 'sol', prompt = 'topics' }) {
  const modelId = Object.hasOwn(SUMMARY_MODELS, model) ? SUMMARY_MODELS[model] : model;
  if (!/^[\w.-]+\/[\w.:-]+(?:\/[\w.:-]+)*$/.test(modelId)) {
    throw usage('Use --model sol, opus or a full OpenRouter model ID.');
  }
  const builtin = ['topics', 'note', 'journal', 'brief'].includes(prompt);
  const path = builtin ? new URL('../prompts/' + prompt + '.txt', import.meta.url) : prompt;
  const styleText = readFileSync(path, 'utf8').trim();
  if (!styleText) throw usage('The prompt is empty.');
  return {
    modelId, styleText, style: safeLabel(parse(prompt).name, 32),
    modelLabel: safeLabel(model.replace(/[^\w.-]+/g, '-'), 48),
  };
}

export function options(args) {
  let parsed;
  try {
    parsed = parseArgs({ args, options: flags, allowPositionals: true, tokens: true });
  } catch (error) {
    throw usage(error.message);
  }
  const { values: v, positionals: [command, file, ...rest], tokens } = parsed;
  if (v.version) return { version: true };
  if (!args.length || v.help || command === 'help') return { help: true };
  if (!commands.includes(command)) throw usage('Expected a command. Run voice-notes --help.');
  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw usage('Duplicate option --' + token.name);
    if (token.value?.trim() === '') throw usage('Empty value for --' + token.name);
    seen.add(token.name);
  }
  if (rest.length || (v.pending ? file || command !== 'process' : !file)) {
    throw usage('Supply exactly one file, or use process --pending [--inbox DIR].');
  }
  if (v.inbox && !v.pending) throw usage('--inbox requires process --pending.');
  if (v.pending && (v.name || v['import-raw'])) throw usage('--name and --import-raw require a single input.');
  if (v.name && safeLabel(v.name) !== v.name.normalize('NFC')) {
    throw usage('Use a plain --name up to 72 UTF-8 bytes without link or path punctuation.');
  }
  const summary = command === 'process' || command === 'summarize';
  if (!summary && (v.model || v.prompt)) throw usage('--model and --prompt require process or summarize.');
  const isText = command === 'summarize' && /\.(md|txt)$/i.test(file);
  if (isText && (v.provider || v.language)) throw usage('Speech options only apply to MP3 files.');
  if (v['import-raw'] && !['transcribe', 'process'].includes(command)) {
    throw usage('Use --import-raw with transcribe or process.');
  }
  if (file && !isText && !/\.mp3$/i.test(file)) {
    throw usage('Expected an MP3 file. Only summarize also accepts .md and .txt transcripts.');
  }
  const provider = v.provider ?? 'both';
  if (provider !== 'both' && !Object.hasOwn(SPEECH_MODELS, provider)) {
    throw usage('Use --provider both, mai, soniox or scribe.');
  }
  if (command === 'reconcile' && provider !== 'both') throw usage('Reconciliation requires MAI and Soniox.');
  const language = (v.language ?? 'tr').toLowerCase();
  if (!/^(auto|[a-z]{2})$/.test(language)) throw usage('Use --language auto or a two-letter speech hint.');
  return {
    command, isText, language, provider, name: v.name?.normalize('NFC'),
    input: file && resolve(file), inbox: v.pending && resolve(v.inbox ?? 'inbox'),
    out: resolve(v.out ?? 'recordings'), rawDir: v['import-raw'] && resolve(v['import-raw']),
    dry: !!v['dry-run'], offline: !!v.offline,
    summary: summary && summaryOptions(v),
  };
}
