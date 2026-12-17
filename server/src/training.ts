import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { readMemoryFile } from './memory.js';

export const TRAINING_DIR = path.join(DATA_DIR, 'training');
export const ADAPTERS_DIR = path.join(DATA_DIR, 'adapters');
export const SFT_JSONL_PATH = path.join(TRAINING_DIR, 'sft.jsonl');
export const DPO_JSONL_PATH = path.join(TRAINING_DIR, 'dpo.jsonl');

export interface TrainingMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface StoredSftRecord {
  id: string;
  createdAt: string;
  messages: TrainingMessage[];
}

export interface StoredDpoRecord {
  id: string;
  createdAt: string;
  messages: TrainingMessage[];
  chosen: string;
  rejected: string;
}

export interface TrainingStats {
  sftCount: number;
  dpoCount: number;
  adapters: string[];
}

const SECRET_SCRUB_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi, 'Bearer [REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, 'sk-[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED_TOKEN]']
];

export function scrubSensitiveText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_SCRUB_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

async function ensureTrainingDirs(): Promise<void> {
  await Promise.all([
    fs.mkdir(TRAINING_DIR, { recursive: true }),
    fs.mkdir(ADAPTERS_DIR, { recursive: true })
  ]);
}

async function buildCompactTrainingSystemPrompt(): Promise<string> {
  const [soul, voice] = await Promise.all([
    readMemoryFile('SOUL.md'),
    readMemoryFile('VOICE.md')
  ]);
  const parts = [soul.trim()];
  if (voice.trim() && !voice.includes('(Empty for now.')) {
    parts.push('## How We Talk (VOICE.md)\n' + voice.trim());
  }
  return scrubSensitiveText(parts.filter(Boolean).join('\n\n'));
}

function sanitizeConversationMessages(
  rawMessages: Array<{ role: 'user' | 'assistant'; content: string }>
): TrainingMessage[] {
  return (Array.isArray(rawMessages) ? rawMessages : [])
    .filter(
      (m) =>
        m &&
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.content === 'string' &&
        m.content.trim().length > 0
    )
    .slice(-16)
    .map((m) => ({
      role: m.role,
      content: scrubSensitiveText(m.content.trim())
    }));
}

export async function recordSftExample(
  rawMessages: Array<{ role: 'user' | 'assistant'; content: string }>
): Promise<StoredSftRecord> {
  await ensureTrainingDirs();
  const convo = sanitizeConversationMessages(rawMessages);
  if (convo.length === 0 || convo[convo.length - 1].role !== 'assistant') {
    throw new Error('SFT example must end with an assistant reply.');
  }

  const systemContent = await buildCompactTrainingSystemPrompt();
  const record: StoredSftRecord = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    messages: [{ role: 'system', content: systemContent }, ...convo]
  };

  await fs.appendFile(SFT_JSONL_PATH, `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

export async function recordDpoExample(input: {
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  chosen: string;
  rejected: string;
}): Promise<StoredDpoRecord> {
  await ensureTrainingDirs();
  const convo = sanitizeConversationMessages(input.messages);
  const chosen = scrubSensitiveText(String(input.chosen ?? '').trim());
  const rejected = scrubSensitiveText(String(input.rejected ?? '').trim());

  if (convo.length === 0 || convo[convo.length - 1].role !== 'user') {
    throw new Error('DPO prompt context must end with a user message.');
  }
  if (!chosen || !rejected) {
    throw new Error('Both "chosen" and "rejected" replies are required.');
  }

  const systemContent = await buildCompactTrainingSystemPrompt();
  const record: StoredDpoRecord = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    messages: [{ role: 'system', content: systemContent }, ...convo],
    chosen,
    rejected
  };

  await fs.appendFile(DPO_JSONL_PATH, `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

async function readJsonlLines<T>(filePath: string): Promise<T[]> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const items: T[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        items.push(JSON.parse(trimmed) as T);
      } catch {
        // ignore malformed line
      }
    }
    return items;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

export async function listGgufAdapters(): Promise<string[]> {
  await ensureTrainingDirs();
  try {
    const entries = await fs.readdir(ADAPTERS_DIR);
    return entries.filter((name) => name.toLowerCase().endsWith('.gguf')).sort();
  } catch {
    return [];
  }
}

export async function getTrainingStats(): Promise<TrainingStats> {
  const [sft, dpo, adapters] = await Promise.all([
    readJsonlLines<StoredSftRecord>(SFT_JSONL_PATH),
    readJsonlLines<StoredDpoRecord>(DPO_JSONL_PATH),
    listGgufAdapters()
  ]);

  return {
    sftCount: sft.length,
    dpoCount: dpo.length,
    adapters
  };
}

export async function exportTrainingJsonl(format: 'sft' | 'dpo'): Promise<string> {
  if (format === 'dpo') {
    const records = await readJsonlLines<StoredDpoRecord>(DPO_JSONL_PATH);
    return records
      .map((r) =>
        JSON.stringify({
          messages: r.messages,
          chosen: r.chosen,
          rejected: r.rejected
        })
      )
      .join('\n')
      .concat(records.length > 0 ? '\n' : '');
  }

  const records = await readJsonlLines<StoredSftRecord>(SFT_JSONL_PATH);
  return records
    .map((r) => JSON.stringify({ messages: r.messages }))
    .join('\n')
    .concat(records.length > 0 ? '\n' : '');
}

export async function clearTrainingLogs(): Promise<void> {
  await Promise.all([
    fs.rm(SFT_JSONL_PATH, { force: true }),
    fs.rm(DPO_JSONL_PATH, { force: true })
  ]);
}
