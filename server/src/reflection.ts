import { DEFAULT_SETTINGS, type AppSettings } from './config.js';
import {
  appendDailyNote,
  appendPinnedMemory,
  appendVoiceCue,
  readMemoryFile,
  writeMemoryFile
} from './memory.js';
import { OmniBusyError, OmniUnreachableError } from './omni-bridge.js';

export interface ReflectionMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ReflectionProposal {
  dailySummary: string[];
  memoryFacts: string[];
  voiceCues: string[];
}

export interface ReflectionOutcome {
  mode: AppSettings['growthFeedbackMode'];
  dailyNoteFile?: string;
  dailySummary: string[];
  proposedMemoryFacts: string[];
  proposedVoiceCues: string[];
  appliedMemoryFacts: string[];
  appliedVoiceCues: string[];
  previousMemoryContent?: string;
  previousVoiceContent?: string;
  usedFallback?: boolean;
  fallbackReason?: string;
}

export const DEFAULT_REFLECTION_TIMEOUT_MS = 30_000;

export class ReflectionTimeoutError extends Error {
  constructor(timeoutMs: number) {
    const label = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
    super(`Reflection timed out after ${label}.`);
    this.name = 'ReflectionTimeoutError';
  }
}

function getReflectionTimeoutMs(): number {
  const raw = Number(process.env.MARIMO_REFLECTION_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_REFLECTION_TIMEOUT_MS;
}

function normalizeBulletText(raw: string): string {
  return raw
    .trim()
    .replace(/^[-*•]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractExistingBullets(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^-\s+/.test(line))
    .map((line) => normalizeBulletText(line).toLowerCase())
    .filter((text) => text && !text.startsWith('(empty for now'));
}

function isDuplicateEntry(candidate: string, existingLower: string[]): boolean {
  const norm = candidate.toLowerCase();
  if (!norm || norm.length < 4) return true;
  return existingLower.some((ex) => ex === norm || ex.includes(norm) || norm.includes(ex));
}

function sanitizeStringArray(raw: unknown, maxItems: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = normalizeBulletText(item);
    if (cleaned && !out.some((x) => x.toLowerCase() === cleaned.toLowerCase())) {
      out.push(cleaned);
    }
    if (out.length >= maxItems) break;
  }
  return out;
}

export function parseReflectionResponse(raw: string): ReflectionProposal {
  const stripped = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (!stripped) {
    return { dailySummary: [], memoryFacts: [], voiceCues: [] };
  }

  const fenceMatch = stripped.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidateJson = fenceMatch ? fenceMatch[1].trim() : stripped;
  const firstBrace = candidateJson.indexOf('{');
  const lastBrace = candidateJson.lastIndexOf('}');

  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(candidateJson.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
      return {
        dailySummary: sanitizeStringArray(parsed.dailySummary, 5),
        memoryFacts: sanitizeStringArray(parsed.memoryFacts, 3),
        voiceCues: sanitizeStringArray(parsed.voiceCues, 2)
      };
    } catch {
      // fall back to bullet extraction
    }
  }

  const bullets = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[-*•]\s+/.test(line))
    .map(normalizeBulletText)
    .filter(Boolean)
    .slice(0, 5);

  return {
    dailySummary: bullets,
    memoryFacts: [],
    voiceCues: []
  };
}

/** Deterministic fallback when the omni engine is busy in a live call or offline. */
export function buildDeterministicSummary(messages: ReflectionMessage[]): ReflectionProposal {
  const userLines = messages
    .filter((m) => m.role === 'user' && m.content.trim().length > 0)
    .map((m) => m.content.replace(/\s+/g, ' ').trim());

  const assistantCount = messages.filter((m) => m.role === 'assistant' && m.content.trim().length > 0).length;
  const summary: string[] = [];

  if (userLines.length > 0) {
    const first = userLines[0]!;
    const snippet = first.length > 110 ? `${first.slice(0, 107).trimEnd()}...` : first;
    summary.push(`Session topic: "${snippet}" (${userLines.length} user / ${assistantCount} Marimo turns).`);
  }
  if (userLines.length > 1) {
    const last = userLines[userLines.length - 1]!;
    const snippet = last.length > 110 ? `${last.slice(0, 107).trimEnd()}...` : last;
    summary.push(`Last user prompt: "${snippet}"`);
  }
  if (summary.length === 0) {
    summary.push(`Saved a short conversation (${messages.length} turns).`);
  }

  return {
    dailySummary: summary,
    memoryFacts: [],
    voiceCues: []
  };
}

export type OmniTextRunner = (
  messages: ReflectionMessage[],
  options: { systemPrompt: string; timeoutMs: number; signal?: AbortSignal }
) => Promise<string>;

export async function generateReflection(
  messages: ReflectionMessage[],
  settings: AppSettings = DEFAULT_SETTINGS,
  options: { signal?: AbortSignal; runTextTurn?: OmniTextRunner } = {}
): Promise<ReflectionOutcome> {
  const validMessages = (Array.isArray(messages) ? messages : []).filter(
    (m) =>
      m &&
      (m.role === 'user' || m.role === 'assistant') &&
      typeof m.content === 'string' &&
      m.content.trim().length > 0
  );

  if (validMessages.length === 0) {
    throw new Error('Nothing in the current conversation to reflect on.');
  }

  const [existingMemory, existingVoice] = await Promise.all([
    readMemoryFile('MEMORY.md'),
    readMemoryFile('VOICE.md')
  ]);

  const transcript = validMessages
    .slice(-24)
    .map((m) => `${m.role === 'user' ? 'User' : 'Marimo'}: ${m.content.trim()}`)
    .join('\n\n')
    .slice(-16_000);

  const detailRule =
    settings.reflectionDetail === 'detailed'
      ? 'Capture richer specifics (exact project names, tools, context, and nuanced tone preferences).'
      : 'Keep every bullet brief and crisp (one short sentence each).';

  const systemPrompt = [
    'You review a conversation between the user and Marimo (their local assistant) and extract compact structured takeaways.',
    detailRule,
    'Return ONLY valid JSON with this exact shape:',
    '{"dailySummary":["..."],"memoryFacts":["..."],"voiceCues":["..."]}',
    'Rules:',
    '- dailySummary: 1 to 4 concise factual notes about what happened.',
    '- memoryFacts: 0 to 3 lasting user facts/goals/projects not already in MEMORY.md.',
    '- voiceCues: 0 to 2 lasting communication or tone preferences not already in VOICE.md.',
    '- Never invent facts not stated in the transcript.'
  ].join('\n');

  let proposal: ReflectionProposal;
  let usedFallback = false;
  let fallbackReason: string | undefined;

  if (!options.runTextTurn) {
    proposal = buildDeterministicSummary(validMessages);
    usedFallback = true;
    fallbackReason = 'Saved with deterministic summary (no active model runner).';
  } else {
    try {
      const timeoutMs = getReflectionTimeoutMs();
      const raw = await options.runTextTurn(
        [
          {
            role: 'user',
            content: [
              'Existing MEMORY.md:',
              existingMemory.trim() || '(empty)',
              '',
              'Existing VOICE.md:',
              existingVoice.trim() || '(empty)',
              '',
              'Conversation transcript:',
              transcript
            ].join('\n')
          }
        ],
        { systemPrompt, timeoutMs, signal: options.signal }
      );
      proposal = parseReflectionResponse(raw);
      if (proposal.dailySummary.length === 0) {
        proposal = buildDeterministicSummary(validMessages);
        usedFallback = true;
        fallbackReason = 'Model returned no structured summary; saved compact transcript summary.';
      }
    } catch (err) {
      if (err instanceof OmniBusyError || err instanceof OmniUnreachableError) {
        proposal = buildDeterministicSummary(validMessages);
        usedFallback = true;
        fallbackReason =
          err instanceof OmniBusyError
            ? 'Engine is busy in a live call; saved a compact deterministic summary.'
            : 'Model is offline; saved a compact deterministic summary.';
      } else if (err instanceof Error && /timed out/i.test(err.message)) {
        throw new ReflectionTimeoutError(getReflectionTimeoutMs());
      } else {
        throw err;
      }
    }
  }

  const existingMemoryBullets = extractExistingBullets(existingMemory);
  const existingVoiceBullets = extractExistingBullets(existingVoice);
  const proposedMemoryFacts = proposal.memoryFacts.filter(
    (fact) => !isDuplicateEntry(fact, existingMemoryBullets)
  );
  const proposedVoiceCues = proposal.voiceCues.filter(
    (cue) => !isDuplicateEntry(cue, existingVoiceBullets)
  );

  let dailyNoteFile: string | undefined;
  if (proposal.dailySummary.length > 0) {
    const saved = await appendDailyNote(`Conversation wrap-up: ${proposal.dailySummary.join(' · ')}`);
    dailyNoteFile = saved.file;
  }

  if (settings.growthFeedbackMode === 'auto-summary' && (proposedMemoryFacts.length > 0 || proposedVoiceCues.length > 0)) {
    const applied = await applyReflectionSelections(proposedMemoryFacts, proposedVoiceCues);
    return {
      mode: settings.growthFeedbackMode,
      dailyNoteFile,
      dailySummary: proposal.dailySummary,
      proposedMemoryFacts,
      proposedVoiceCues,
      appliedMemoryFacts: applied.appliedMemoryFacts,
      appliedVoiceCues: applied.appliedVoiceCues,
      previousMemoryContent: applied.previousMemoryContent,
      previousVoiceContent: applied.previousVoiceContent,
      ...(usedFallback ? { usedFallback, fallbackReason } : {})
    };
  }

  return {
    mode: settings.growthFeedbackMode,
    dailyNoteFile,
    dailySummary: proposal.dailySummary,
    proposedMemoryFacts,
    proposedVoiceCues,
    appliedMemoryFacts: [],
    appliedVoiceCues: [],
    ...(usedFallback ? { usedFallback, fallbackReason } : {})
  };
}

export async function applyReflectionSelections(
  memoryFacts: string[],
  voiceCues: string[]
): Promise<{
  appliedMemoryFacts: string[];
  appliedVoiceCues: string[];
  previousMemoryContent: string;
  previousVoiceContent: string;
}> {
  const [previousMemoryContent, previousVoiceContent] = await Promise.all([
    readMemoryFile('MEMORY.md'),
    readMemoryFile('VOICE.md')
  ]);

  const existingMemoryBullets = extractExistingBullets(previousMemoryContent);
  const existingVoiceBullets = extractExistingBullets(previousVoiceContent);

  const appliedMemoryFacts: string[] = [];
  for (const raw of memoryFacts) {
    const cleaned = normalizeBulletText(raw);
    if (!cleaned || isDuplicateEntry(cleaned, existingMemoryBullets)) continue;
    await appendPinnedMemory(cleaned);
    existingMemoryBullets.push(cleaned.toLowerCase());
    appliedMemoryFacts.push(cleaned);
  }

  const appliedVoiceCues: string[] = [];
  for (const raw of voiceCues) {
    const cleaned = normalizeBulletText(raw);
    if (!cleaned || isDuplicateEntry(cleaned, existingVoiceBullets)) continue;
    await appendVoiceCue(cleaned);
    existingVoiceBullets.push(cleaned.toLowerCase());
    appliedVoiceCues.push(cleaned);
  }

  return {
    appliedMemoryFacts,
    appliedVoiceCues,
    previousMemoryContent,
    previousVoiceContent
  };
}

export async function undoReflectionSnapshot(snapshot: {
  previousMemoryContent?: string;
  previousVoiceContent?: string;
}): Promise<void> {
  if (typeof snapshot.previousMemoryContent === 'string') {
    await writeMemoryFile('MEMORY.md', snapshot.previousMemoryContent);
  }
  if (typeof snapshot.previousVoiceContent === 'string') {
    await writeMemoryFile('VOICE.md', snapshot.previousVoiceContent);
  }
}
