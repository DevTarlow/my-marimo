import { normalizeEndpoint, type AppSettings } from './config.js';
import {
  formatLlmUnreachableMessage,
  isLlmUnreachableError,
  resolveLlamaLoraField,
  resolveSamplingParams,
  type ClientChatMessage
} from './llm.js';
import {
  appendDailyNote,
  appendPinnedMemory,
  appendVoiceCue,
  readMemoryFile,
  writeMemoryFile
} from './memory.js';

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
}

export const DEFAULT_REFLECTION_TIMEOUT_MS = 30_000;

export class ReflectionTimeoutError extends Error {
  constructor(timeoutMs: number) {
    const label = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
    super(`Reflection timed out after ${label}. The local model may be busy; try again.`);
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
  const stripped = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();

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

export async function generateReflection(
  messages: ClientChatMessage[],
  settings: AppSettings,
  requestSignal?: AbortSignal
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

  const systemInstruction = [
    'You review a chat between the user and Marimo (their local desktop companion) and extract compact structured takeaways.',
    detailRule,
    'Return ONLY valid JSON with three string arrays:',
    '{',
    '  "dailySummary": ["2 to 4 bullets summarizing key decisions, progress, or topics for today\'s daily note"],',
    '  "memoryFacts": ["0 to 3 lasting facts about the user, projects, tools, or goals NOT already in MEMORY.md"],',
    '  "voiceCues": ["0 to 2 observations about how the user prefers Marimo to talk, pace, format, or respond NOT already in VOICE.md"]',
    '}',
    'If nothing new belongs in memoryFacts or voiceCues, return []. Never invent facts.',
    '',
    'Current MEMORY.md:',
    existingMemory.trim() || '(empty)',
    '',
    'Current VOICE.md:',
    existingVoice.trim() || '(empty)'
  ].join('\n');

  const endpoint = normalizeEndpoint(settings.endpoint);
  const sampling = resolveSamplingParams(settings, false);
  const timeoutMs = getReflectionTimeoutMs();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = requestSignal
    ? AbortSignal.any([requestSignal, timeoutSignal])
    : timeoutSignal;

  let raw = '';
  try {
    // Always bypass persona LoRAs for reflection so structured JSON output stays clean.
    const loraField = await resolveLlamaLoraField(endpoint, settings.activeLoraAdapter, {
      disableAdapter: true,
      signal
    });
    const requestBody: Record<string, unknown> = {
      model: settings.model,
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
      ...sampling,
      messages: [
        { role: 'system', content: systemInstruction },
        { role: 'user', content: transcript }
      ]
    };
    if (loraField !== undefined) {
      requestBody.lora = loraField;
    }

    const resp = await fetch(`${endpoint}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify(requestBody)
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(
        `LLM server returned HTTP ${resp.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`
      );
    }

    const body = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string | null } }>;
    };
    raw = body.choices?.[0]?.message?.content ?? '';
  } catch (err) {
    if (requestSignal?.aborted) {
      throw new Error('Reflection cancelled.');
    }
    if (timeoutSignal.aborted) {
      throw new ReflectionTimeoutError(timeoutMs);
    }
    if (isLlmUnreachableError(err)) {
      throw new Error(formatLlmUnreachableMessage(endpoint));
    }
    throw err;
  }

  const parsed = parseReflectionResponse(raw);

  if (
    parsed.dailySummary.length === 0 &&
    parsed.memoryFacts.length === 0 &&
    parsed.voiceCues.length === 0
  ) {
    throw new Error('Model returned an empty reflection.');
  }

  const existingMemoryLower = extractExistingBullets(existingMemory);
  const existingVoiceLower = extractExistingBullets(existingVoice);

  const proposedMemoryFacts = parsed.memoryFacts.filter(
    (fact) => !isDuplicateEntry(fact, existingMemoryLower)
  );
  const proposedVoiceCues = parsed.voiceCues.filter(
    (cue) => !isDuplicateEntry(cue, existingVoiceLower)
  );

  let dailyNoteFile: string | undefined;
  if (parsed.dailySummary.length > 0) {
    const indented = parsed.dailySummary.map((line) => `  - ${line}`).join('\n');
    const saved = await appendDailyNote(`Session reflection:\n${indented}`);
    dailyNoteFile = saved.file;
  }

  if (settings.growthFeedbackMode === 'review') {
    return {
      mode: settings.growthFeedbackMode,
      dailyNoteFile,
      dailySummary: parsed.dailySummary,
      proposedMemoryFacts,
      proposedVoiceCues,
      appliedMemoryFacts: [],
      appliedVoiceCues: []
    };
  }

  const applied = await applyReflectionSelections({
    memoryFacts: proposedMemoryFacts,
    voiceCues: proposedVoiceCues
  });

  return {
    mode: settings.growthFeedbackMode,
    dailyNoteFile,
    dailySummary: parsed.dailySummary,
    proposedMemoryFacts,
    proposedVoiceCues,
    appliedMemoryFacts: applied.appliedMemoryFacts,
    appliedVoiceCues: applied.appliedVoiceCues,
    previousMemoryContent: applied.previousMemoryContent,
    previousVoiceContent: applied.previousVoiceContent
  };
}

export async function applyReflectionSelections(input: {
  memoryFacts?: string[];
  voiceCues?: string[];
}): Promise<{
  appliedMemoryFacts: string[];
  appliedVoiceCues: string[];
  previousMemoryContent: string;
  previousVoiceContent: string;
}> {
  const [previousMemoryContent, previousVoiceContent] = await Promise.all([
    readMemoryFile('MEMORY.md'),
    readMemoryFile('VOICE.md')
  ]);

  const existingMemoryLower = extractExistingBullets(previousMemoryContent);
  const existingVoiceLower = extractExistingBullets(previousVoiceContent);

  const appliedMemoryFacts: string[] = [];
  for (const raw of input.memoryFacts ?? []) {
    const fact = normalizeBulletText(raw);
    if (!fact || isDuplicateEntry(fact, [...existingMemoryLower, ...appliedMemoryFacts.map((x) => x.toLowerCase())])) {
      continue;
    }
    await appendPinnedMemory(fact);
    appliedMemoryFacts.push(fact);
  }

  const appliedVoiceCues: string[] = [];
  for (const raw of input.voiceCues ?? []) {
    const cue = normalizeBulletText(raw);
    if (!cue || isDuplicateEntry(cue, [...existingVoiceLower, ...appliedVoiceCues.map((x) => x.toLowerCase())])) {
      continue;
    }
    await appendVoiceCue(cue);
    appliedVoiceCues.push(cue);
  }

  return {
    appliedMemoryFacts,
    appliedVoiceCues,
    previousMemoryContent,
    previousVoiceContent
  };
}

export async function undoReflectionSnapshot(input: {
  previousMemoryContent?: string;
  previousVoiceContent?: string;
}): Promise<void> {
  if (typeof input.previousMemoryContent === 'string') {
    await writeMemoryFile('MEMORY.md', input.previousMemoryContent);
  }
  if (typeof input.previousVoiceContent === 'string') {
    await writeMemoryFile('VOICE.md', input.previousVoiceContent);
  }
}
