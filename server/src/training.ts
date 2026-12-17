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

export async function ensureTrainingDirs(): Promise<void> {
  await Promise.all([
    fs.mkdir(TRAINING_DIR, { recursive: true }),
    fs.mkdir(ADAPTERS_DIR, { recursive: true })
  ]);
}

export async function buildCompactTrainingSystemPrompt(): Promise<string> {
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

/** Strip `<think>...</think>` blocks if a local endpoint embeds reasoning inline in `content`. */
export function stripThinkingTags(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

const REPLY_LINT_RULES: Array<{ label: string; test: RegExp }> = [
  { label: 'em-dash', test: /—/ },
  {
    label: 'filler-opener',
    test: /^(?:certainly|great question|totally understand|i'?d be happy to|sure thing|of course)[!,.]/i
  },
  {
    label: 'support-closer',
    test: /\b(?:how can i help|let me know if you need|want me to\b|just say the word|say which and i'?ll|anything else i can)\b/i
  },
  {
    label: 'literal-persona-disclaimer',
    test: /\b(?:i'?m just a moss ball|as an ai|as a moss ball)\b/i
  }
];

/** Flag style habits in a candidate or target reply that contradict Marimo's voice rules. */
export function lintTrainingReply(text: string): string[] {
  const trimmed = text.trim();
  const flags: string[] = [];
  for (const rule of REPLY_LINT_RULES) {
    if (rule.test.test(trimmed)) {
      flags.push(rule.label);
    }
  }
  return flags;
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

export async function readJsonlLines<T>(filePath: string): Promise<T[]> {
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

export interface DatasetIssue {
  dataset: 'sft' | 'dpo';
  line: number;
  kind: 'malformed' | 'invalid' | 'duplicate-prompt' | 'lint';
  detail: string;
}

export interface DatasetValidationReport {
  sftCount: number;
  dpoCount: number;
  issues: DatasetIssue[];
}

async function inspectJsonlFile(
  dataset: 'sft' | 'dpo',
  filePath: string
): Promise<{
  records: Array<{ line: number; data: Record<string, unknown> }>;
  issues: DatasetIssue[];
}> {
  const issues: DatasetIssue[] = [];
  const records: Array<{ line: number; data: Record<string, unknown> }> = [];

  let raw = '';
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { records, issues };
    }
    throw err;
  }

  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== 'object') {
        issues.push({ dataset, line: i + 1, kind: 'malformed', detail: 'Line is not a JSON object.' });
      } else {
        records.push({ line: i + 1, data: parsed as Record<string, unknown> });
      }
    } catch {
      issues.push({ dataset, line: i + 1, kind: 'malformed', detail: 'Invalid JSON syntax.' });
    }
  }
  return { records, issues };
}

function getLastUserPromptKey(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as { role?: unknown; content?: unknown } | undefined;
    if (msg?.role === 'user' && typeof msg.content === 'string') {
      return msg.content.trim().toLowerCase();
    }
  }
  return '';
}

/** Audit SFT and DPO training logs for schema issues, duplicates, and leaked style habits. */
export async function validateTrainingDatasets(): Promise<DatasetValidationReport> {
  const [sftInspection, dpoInspection] = await Promise.all([
    inspectJsonlFile('sft', SFT_JSONL_PATH),
    inspectJsonlFile('dpo', DPO_JSONL_PATH)
  ]);

  const issues: DatasetIssue[] = [...sftInspection.issues, ...dpoInspection.issues];
  const seenSftPrompts = new Set<string>();
  let sftCount = 0;

  for (const { line, data } of sftInspection.records) {
    const msgs = Array.isArray(data.messages) ? (data.messages as TrainingMessage[]) : [];
    const last = msgs[msgs.length - 1];
    if (msgs.length === 0 || last?.role !== 'assistant' || !last.content?.trim()) {
      issues.push({ dataset: 'sft', line, kind: 'invalid', detail: 'Missing final assistant reply.' });
      continue;
    }
    sftCount += 1;

    const promptKey = getLastUserPromptKey(msgs);
    if (promptKey && seenSftPrompts.has(promptKey)) {
      issues.push({ dataset: 'sft', line, kind: 'duplicate-prompt', detail: `Duplicate prompt: "${promptKey.slice(0, 60)}"` });
    } else if (promptKey) {
      seenSftPrompts.add(promptKey);
    }

    const flags = lintTrainingReply(last.content);
    if (flags.length > 0) {
      issues.push({ dataset: 'sft', line, kind: 'lint', detail: `Assistant reply flags: ${flags.join(', ')}` });
    }
  }

  const seenDpoPrompts = new Set<string>();
  let dpoCount = 0;

  for (const { line, data } of dpoInspection.records) {
    const msgs = Array.isArray(data.messages) ? (data.messages as TrainingMessage[]) : [];
    const chosen = typeof data.chosen === 'string' ? data.chosen.trim() : '';
    const rejected = typeof data.rejected === 'string' ? data.rejected.trim() : '';
    const last = msgs[msgs.length - 1];
    if (msgs.length === 0 || last?.role !== 'user' || !chosen || !rejected) {
      issues.push({ dataset: 'dpo', line, kind: 'invalid', detail: 'Requires messages ending in user plus chosen and rejected.' });
      continue;
    }
    if (chosen === rejected) {
      issues.push({ dataset: 'dpo', line, kind: 'invalid', detail: 'Chosen and rejected replies are identical.' });
    }
    dpoCount += 1;

    const promptKey = getLastUserPromptKey(msgs);
    if (promptKey && seenDpoPrompts.has(promptKey)) {
      issues.push({ dataset: 'dpo', line, kind: 'duplicate-prompt', detail: `Duplicate prompt: "${promptKey.slice(0, 60)}"` });
    } else if (promptKey) {
      seenDpoPrompts.add(promptKey);
    }

    const flags = lintTrainingReply(chosen);
    if (flags.length > 0) {
      issues.push({ dataset: 'dpo', line, kind: 'lint', detail: `Chosen reply flags: ${flags.join(', ')}` });
    }
  }

  return { sftCount, dpoCount, issues };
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
