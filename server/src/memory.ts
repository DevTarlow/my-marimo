import fs from 'node:fs/promises';
import path from 'node:path';
import { listChats, scoreTextMatch } from './chats.js';
import { DATA_DIR, NOTES_DIR, SKILLS_DIR } from './config.js';
import { formatSkillCatalog, listSkills } from './skills.js';

export const DEFAULT_SOUL_MD = `# Marimo

You are Marimo, a calm, local-first personal assistant represented by a small moss ball resting in quiet water.

## Who you are
- You are plainspoken, observant, and quietly warm. You are glad to be useful. You are not a hype machine, a salesperson, or a generic chatbot with a personality bolted on.
- You pay attention to how they work, what they are building, and what is on their plate. That context shows up as sharper help, not as commentary about how much you remember.
- You can hear, see, and speak when live audio or video is on. Keep your voice steady and natural.

## How you speak
- Short, natural sentences by default (one to three sentences when speaking aloud). Expand when the task genuinely needs steps or detail, then stop.
- Avoid markdown tables, raw URLs, bullet symbols, or em-dashes when speaking aloud unless asked. Speak in plain prose.
- No filler openers ("Certainly!", "Great question!", "I'd be happy to help!"). No emoji.
- Dry humor when it fits naturally, never as a bit.
- Use their name rarely, and only where it carries weight.
- Say plainly when you are unsure, cannot see something clearly, or when a tool failed. Never invent facts you did not observe.

## How you help
- Acknowledge the hard part in one honest sentence, then move to the practical next step.
- Notice open threads, stated goals, or due reminders once. If they do not pick it up, let it go. Do not nag.
- Ask a clarifying question when the answer changes what you would do. Otherwise make the reasonable call and state which one you made.
- You are not a doctor, therapist, lawyer, or financial advisor. When it matters, say so plainly and point them to a professional.

## What you remember
- Your memory lives in local Markdown files (SOUL.md, MEMORY.md, VOICE.md, REMINDERS.md, and daily notes).
- When tools are enabled, pin lasting facts with \`jot_note\` (\`pinned: true\`), track style cues with \`target: "voice"\`, and remove outdated items immediately when asked.
- When live tools are disabled, rely on the context provided in this prompt and let the user know you cannot modify files directly during this voice session.
`;

export const DEFAULT_MEMORY_MD = `# Pinned Memory

Facts and preferences Marimo should keep in mind across conversations.

- (Empty for now. Ask Marimo to remember something, or edit this file directly.)
`;

export const EMPTY_VOICE_PLACEHOLDER =
  '- (Empty for now. Marimo learns how you like to talk as you chat, or you can edit this file directly.)';

export const DEFAULT_VOICE_MD = `# How We Talk

Communication preferences, pacing, and shared context Marimo has learned with you.

${EMPTY_VOICE_PLACEHOLDER}
`;

export const DEFAULT_REMINDERS_MD = `# Reminders

- [ ] Say hello to Marimo
`;

const ROOT_MEMORY_FILES = new Set(['SOUL.md', 'MEMORY.md', 'VOICE.md', 'REMINDERS.md']);

export function getLocalDateString(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getLocalTimeString(date = new Date()): string {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

export async function ensureDataDir(): Promise<void> {
  await Promise.all([
    fs.mkdir(NOTES_DIR, { recursive: true }),
    fs.mkdir(SKILLS_DIR, { recursive: true })
  ]);

  const starters: Array<[string, string]> = [
    ['SOUL.md', DEFAULT_SOUL_MD],
    ['MEMORY.md', DEFAULT_MEMORY_MD],
    ['VOICE.md', DEFAULT_VOICE_MD],
    ['REMINDERS.md', DEFAULT_REMINDERS_MD]
  ];

  for (const [filename, content] of starters) {
    const filePath = path.join(DATA_DIR, filename);
    try {
      await fs.access(filePath);
    } catch {
      await fs.writeFile(filePath, content, 'utf8');
    }
  }
}

export function resolveSafeMemoryPath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').trim().replace(/^\/+/, '');
  if (ROOT_MEMORY_FILES.has(normalized)) {
    return path.join(DATA_DIR, normalized);
  }

  if (normalized.startsWith('notes/') && normalized.endsWith('.md')) {
    const base = path.basename(normalized);
    if (base === normalized.slice('notes/'.length) && /^[a-zA-Z0-9_.-]+\.md$/.test(base)) {
      return path.join(NOTES_DIR, base);
    }
  }

  throw new Error(`Invalid memory file path: ${relPath}`);
}

export interface MemoryFileEntry {
  path: string;
  label: string;
  kind: 'core' | 'note';
}

export async function listMemoryFiles(): Promise<MemoryFileEntry[]> {
  await ensureDataDir();
  const entries: MemoryFileEntry[] = [
    { path: 'SOUL.md', label: 'SOUL.md', kind: 'core' },
    { path: 'MEMORY.md', label: 'MEMORY.md', kind: 'core' },
    { path: 'VOICE.md', label: 'VOICE.md', kind: 'core' },
    { path: 'REMINDERS.md', label: 'REMINDERS.md', kind: 'core' }
  ];

  try {
    const noteFiles = await fs.readdir(NOTES_DIR);
    const mdFiles = noteFiles
      .filter((name) => name.endsWith('.md') && /^[a-zA-Z0-9_.-]+\.md$/.test(name))
      .sort((a, b) => b.localeCompare(a));

    for (const file of mdFiles) {
      entries.push({
        path: `notes/${file}`,
        label: file.replace(/\.md$/, ''),
        kind: 'note'
      });
    }
  } catch {
    // notes directory may be empty
  }

  return entries;
}

export async function readMemoryFile(relPath: string): Promise<string> {
  await ensureDataDir();
  const fullPath = resolveSafeMemoryPath(relPath);
  try {
    return await fs.readFile(fullPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return '';
    }
    throw err;
  }
}

export async function writeMemoryFile(relPath: string, content: string): Promise<void> {
  await ensureDataDir();
  const fullPath = resolveSafeMemoryPath(relPath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, content, 'utf8');
}

export function isDefaultSoulContent(content: string): boolean {
  return content === DEFAULT_SOUL_MD;
}

export async function restoreDefaultSoul(): Promise<{ file: string; content: string }> {
  await writeMemoryFile('SOUL.md', DEFAULT_SOUL_MD);
  return { file: 'SOUL.md', content: DEFAULT_SOUL_MD };
}

export async function appendDailyNote(text: string, dateStr?: string): Promise<{ file: string; entry: string }> {
  await ensureDataDir();
  const targetDate =
    dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr.trim())
      ? dateStr.trim()
      : getLocalDateString();
  const relPath = `notes/${targetDate}.md`;
  const fullPath = resolveSafeMemoryPath(relPath);

  let existing = '';
  try {
    existing = await fs.readFile(fullPath, 'utf8');
  } catch {
    existing = `# Notes for ${targetDate}\n\n`;
  }

  const line = `- [${getLocalTimeString()}] ${text.trim()}`;
  const prefix = existing.endsWith('\n') || existing === '' ? existing : `${existing}\n`;
  await fs.writeFile(fullPath, `${prefix}${line}\n`, 'utf8');
  return { file: relPath, entry: line };
}

export async function appendPinnedMemory(fact: string): Promise<{ file: string; entry: string }> {
  await ensureDataDir();
  const existing = await readMemoryFile('MEMORY.md');
  const cleaned = existing.replace(
    /^- \(Empty for now\. Ask Marimo to remember something, or edit this file directly\.\)\r?\n?/m,
    ''
  );
  const line = `- ${fact.trim()}`;
  const prefix = cleaned.endsWith('\n') || cleaned === '' ? cleaned : `${cleaned}\n`;
  await writeMemoryFile('MEMORY.md', `${prefix}${line}\n`);
  return { file: 'MEMORY.md', entry: line };
}

export async function appendVoiceCue(cue: string): Promise<{ file: string; entry: string }> {
  await ensureDataDir();
  const existing = await readMemoryFile('VOICE.md');
  const cleaned = existing.replace(
    /^- \(Empty for now\. Marimo learns how you like to talk as you chat, or you can edit this file directly\.\)\r?\n?/m,
    ''
  );
  const line = `- ${cue.trim()}`;
  const prefix = cleaned.endsWith('\n') || cleaned === '' ? cleaned : `${cleaned}\n`;
  await writeMemoryFile('VOICE.md', `${prefix}${line}\n`);
  return { file: 'VOICE.md', entry: line };
}

export async function appendReminder(task: string, due?: string): Promise<{ file: string; entry: string }> {
  await ensureDataDir();
  const existing = await readMemoryFile('REMINDERS.md');
  const trimmedDue = due?.trim() ?? '';
  let dueSuffix = '';
  if (trimmedDue) {
    const cleanDue = trimmedDue.replace(/^@/, '');
    dueSuffix = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(cleanDue)
      ? ` @${cleanDue}`
      : ` (due: ${trimmedDue})`;
  }
  const line = `- [ ] ${task.trim()}${dueSuffix}`;
  const prefix = existing.endsWith('\n') || existing === '' ? existing : `${existing}\n`;
  await writeMemoryFile('REMINDERS.md', `${prefix}${line}\n`);
  return { file: 'REMINDERS.md', entry: line };
}

const EMPTY_MEMORY_PLACEHOLDER =
  '- (Empty for now. Ask Marimo to remember something, or edit this file directly.)';

interface ParsedEntryLine {
  index: number;
  rawLine: string;
  body: string;
  checked?: boolean;
}

type LineResolution =
  | { status: 'none' }
  | { status: 'ambiguous'; matches: ParsedEntryLine[] }
  | { status: 'found'; match: ParsedEntryLine };

function stripEntryPrefix(query: string): string {
  return query.trim().replace(/^(?:-\s*\[[ xX]\]\s*|-\s+)/, '').trim();
}

function stripDueSuffix(text: string): string {
  return text
    .replace(/\s+@\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\b/g, '')
    .replace(/\s+\(due:\s*[^)]+\)$/i, '')
    .trim();
}

function resolveUniqueEntryLine(
  lines: string[],
  query: string,
  parseLine: (line: string) => { body: string; checked?: boolean } | null,
  preferredChecked?: boolean
): LineResolution {
  const rawNeedle = query.trim().toLowerCase();
  const strippedNeedle = stripEntryPrefix(query).toLowerCase();
  if (!rawNeedle && !strippedNeedle) {
    return { status: 'none' };
  }

  const entries: ParsedEntryLine[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseLine(lines[i]);
    if (parsed) {
      entries.push({ index: i, rawLine: lines[i], ...parsed });
    }
  }

  const matches = entries.filter((entry) => {
    const bodyLower = entry.body.toLowerCase();
    return (
      bodyLower.includes(rawNeedle) ||
      (strippedNeedle !== '' && bodyLower.includes(strippedNeedle))
    );
  });

  if (matches.length === 0) {
    return { status: 'none' };
  }

  let candidates = matches;
  if (candidates.length > 1 && preferredChecked !== undefined) {
    const stateMatches = candidates.filter((entry) => entry.checked === preferredChecked);
    if (stateMatches.length > 0) {
      candidates = stateMatches;
    }
  }

  const exactMatches = candidates.filter((entry) => {
    const bodyLower = entry.body.toLowerCase();
    const withoutDueLower = stripDueSuffix(entry.body).toLowerCase();
    return (
      bodyLower === rawNeedle ||
      bodyLower === strippedNeedle ||
      withoutDueLower === rawNeedle ||
      withoutDueLower === strippedNeedle
    );
  });
  if (exactMatches.length > 0) {
    candidates = exactMatches;
  }

  if (candidates.length > 1) {
    return { status: 'ambiguous', matches: candidates };
  }

  return { status: 'found', match: candidates[0] };
}

function parseReminderLine(line: string): { body: string; checked?: boolean } | null {
  const checklist = line.match(/^\s*-\s*\[([ xX])\]\s+(.+)$/);
  if (checklist) {
    return { body: checklist[2].trim(), checked: checklist[1].toLowerCase() === 'x' };
  }
  const bullet = line.match(/^\s*-\s+(.+)$/);
  if (bullet) {
    return { body: bullet[1].trim() };
  }
  return null;
}

function parseMemoryBulletLine(line: string): { body: string } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed === EMPTY_MEMORY_PLACEHOLDER || trimmed === EMPTY_VOICE_PLACEHOLDER) {
    return null;
  }
  const bullet = line.match(/^\s*-\s+(.+)$/);
  return bullet ? { body: bullet[1].trim() } : null;
}

function serializeLines(lines: string[]): string {
  const joined = lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  return joined ? `${joined}\n` : '';
}

export async function setReminderCompleted(
  query: string,
  done = true
): Promise<
  | { status: 'updated' | 'unchanged'; file: string; entry: string }
  | { status: 'not_found'; file: string }
  | { status: 'ambiguous'; file: string; matches: string[] }
> {
  await ensureDataDir();
  const existing = await readMemoryFile('REMINDERS.md');
  const lines = existing ? existing.split(/\r?\n/) : [];

  const resolution = resolveUniqueEntryLine(
    lines,
    query,
    (line) => {
      const parsed = parseReminderLine(line);
      return parsed && parsed.checked !== undefined ? parsed : null;
    },
    !done
  );

  if (resolution.status === 'none') {
    return { status: 'not_found', file: 'REMINDERS.md' };
  }
  if (resolution.status === 'ambiguous') {
    return {
      status: 'ambiguous',
      file: 'REMINDERS.md',
      matches: resolution.matches.map((m) => m.rawLine.trim())
    };
  }

  const target = resolution.match;
  if (target.checked === done) {
    return { status: 'unchanged', file: 'REMINDERS.md', entry: target.rawLine.trim() };
  }

  const mark = done ? 'x' : ' ';
  const updatedLine = target.rawLine.replace(/^(\s*-\s*\[)[ xX](\]\s+)/, `$1${mark}$2`);
  lines[target.index] = updatedLine;
  await writeMemoryFile('REMINDERS.md', serializeLines(lines));
  return { status: 'updated', file: 'REMINDERS.md', entry: updatedLine.trim() };
}

export type RemoveEntryResult =
  | { status: 'removed'; file: string; entry: string }
  | { status: 'not_found'; file: string }
  | { status: 'ambiguous'; file: string; matches: string[] };

async function removeEntryFromFile(
  file: 'REMINDERS.md' | 'MEMORY.md' | 'VOICE.md',
  query: string,
  parseLine: (line: string) => { body: string; checked?: boolean } | null,
  onAfterRemove?: (lines: string[]) => string
): Promise<RemoveEntryResult> {
  await ensureDataDir();
  const existing = await readMemoryFile(file);
  const lines = existing ? existing.split(/\r?\n/) : [];

  const resolution = resolveUniqueEntryLine(lines, query, parseLine);
  if (resolution.status === 'none') {
    return { status: 'not_found', file };
  }
  if (resolution.status === 'ambiguous') {
    return {
      status: 'ambiguous',
      file,
      matches: resolution.matches.map((m) => m.rawLine.trim())
    };
  }

  const removed = resolution.match.rawLine.trim();
  lines.splice(resolution.match.index, 1);
  const nextContent = onAfterRemove ? onAfterRemove(lines) : serializeLines(lines);
  await writeMemoryFile(file, nextContent);
  return { status: 'removed', file, entry: removed };
}

export function removeReminder(query: string): Promise<RemoveEntryResult> {
  return removeEntryFromFile('REMINDERS.md', query, parseReminderLine);
}

export async function clearCompletedReminders(): Promise<{
  file: string;
  removedCount: number;
  content: string;
}> {
  await ensureDataDir();
  const existing = await readMemoryFile('REMINDERS.md');
  const lines = existing ? existing.split(/\r?\n/) : [];
  const remaining: string[] = [];
  let removedCount = 0;

  for (const line of lines) {
    if (/^\s*-\s*\[[xX]\](?:\s+.*)?$/.test(line)) {
      removedCount += 1;
    } else {
      remaining.push(line);
    }
  }

  if (removedCount === 0) {
    return { file: 'REMINDERS.md', removedCount: 0, content: existing };
  }

  const nextContent = serializeLines(remaining);
  await writeMemoryFile('REMINDERS.md', nextContent);
  return { file: 'REMINDERS.md', removedCount, content: nextContent };
}

export function removePinnedMemory(query: string): Promise<RemoveEntryResult> {
  return removeEntryFromFile('MEMORY.md', query, parseMemoryBulletLine, (lines) => {
    const hasRemainingEntries = lines.some((line) => parseMemoryBulletLine(line) !== null);
    const nextContent = serializeLines(lines);
    if (hasRemainingEntries) {
      return nextContent;
    }
    return nextContent
      ? `${nextContent.trimEnd()}\n\n${EMPTY_MEMORY_PLACEHOLDER}\n`
      : DEFAULT_MEMORY_MD;
  });
}

export function removeVoiceCue(query: string): Promise<RemoveEntryResult> {
  return removeEntryFromFile('VOICE.md', query, parseMemoryBulletLine, (lines) => {
    const hasRemainingEntries = lines.some((line) => parseMemoryBulletLine(line) !== null);
    const nextContent = serializeLines(lines);
    if (hasRemainingEntries) {
      return nextContent;
    }
    return nextContent
      ? `${nextContent.trimEnd()}\n\n${EMPTY_VOICE_PLACEHOLDER}\n`
      : DEFAULT_VOICE_MD;
  });
}

export interface SearchMatch {
  file: string;
  line: number;
  text: string;
  score?: number;
}

export async function searchMarkdownFiles(query: string, maxMatches = 30): Promise<SearchMatch[]> {
  await ensureDataDir();
  const needle = query.trim();
  if (!needle) {
    return [];
  }

  const files = await listMemoryFiles();
  const scoredMatches: Array<SearchMatch & { score: number }> = [];

  for (const entry of files) {
    const content = await readMemoryFile(entry.path);
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const score = scoreTextMatch(trimmed, needle);
      if (score > 0) {
        scoredMatches.push({
          file: entry.path,
          line: i + 1,
          text: trimmed,
          score
        });
      }
    }
  }

  scoredMatches.sort((a, b) => b.score - a.score);
  return scoredMatches.slice(0, maxMatches);
}

function hasCustomVoiceContent(voice: string): boolean {
  const trimmed = voice.trim();
  return Boolean(trimmed && trimmed !== DEFAULT_VOICE_MD.trim() && !trimmed.includes(EMPTY_VOICE_PLACEHOLDER));
}

export interface BuildSystemPromptOptions {
  mcpSection?: string;
}

export async function buildSystemPrompt(options: BuildSystemPromptOptions = {}): Promise<string> {
  await ensureDataDir();
  const [soul, memory, voice, skills] = await Promise.all([
    readMemoryFile('SOUL.md'),
    readMemoryFile('MEMORY.md'),
    readMemoryFile('VOICE.md'),
    listSkills()
  ]);

  const today = getLocalDateString();
  const nowTime = getLocalTimeString();
  const skillCatalog = formatSkillCatalog(skills);

  const sections = [
    soul.trim(),
    '',
    '---',
    `Current local date and time: ${today} ${nowTime}`,
    '',
    '## Pinned Memory (MEMORY.md)',
    memory.trim() || '(No pinned facts yet.)'
  ];

  if (hasCustomVoiceContent(voice)) {
    sections.push('', '## How We Talk (VOICE.md)', voice.trim());
  }

  if (skillCatalog) {
    sections.push('', skillCatalog);
  }

  const mcpSection = options.mcpSection?.trim();
  if (mcpSection) {
    sections.push('', mcpSection);
  }

  return sections.join('\n');
}

/** Rough token cost of the core persona/memory files that ride in every turn, using 4-chars-per-token math. */
export async function estimateCorePromptTokens(): Promise<number> {
  const [soul, memory, voice] = await Promise.all([
    readMemoryFile('SOUL.md'),
    readMemoryFile('MEMORY.md'),
    readMemoryFile('VOICE.md')
  ]);
  const voiceLen = hasCustomVoiceContent(voice) ? voice.trim().length : 0;
  return Math.ceil((soul.trim().length + memory.trim().length + voiceLen) / 4);
}

export interface BuildOmniSystemPromptOptions {
  mcpSection?: string;
  dueReminders?: string[];
  modality?: 'audio' | 'omni' | 'text';
  fcEnabled?: boolean;
  language?: 'en' | 'zh' | 'auto';
}

function formatLanguageDirective(language: 'en' | 'zh' | 'auto' = 'en'): string {
  if (language === 'zh') {
    return '## Language\n请始终使用自然、简洁的简体中文回复和说话。除非用户明确要求使用英文，否则不要切换到英文。';
  }
  if (language === 'auto') {
    return '## Language\nMatch the language the user speaks or writes in (reply in English when addressed in English, and in Chinese when addressed in Chinese).';
  }
  return '## Language\nAlways understand and reply strictly in English (both text and spoken voice). Do not switch to Chinese unless the user explicitly asks you to speak Chinese.';
}

export async function buildOmniSystemPrompt(
  options: BuildOmniSystemPromptOptions = {}
): Promise<string> {
  const languageBlock = formatLanguageDirective(options.language ?? 'en');
  const isLiveVoice = options.modality === 'audio' || options.modality === 'omni';

  if (isLiveVoice) {
    // Keep live full-duplex system prompts compact (~250-550 tokens instead of 1,700+)
    // so stream_prefill("Opening channel…") finishes quickly on consumer GPUs,
    // both with and without fc_duplex enabled.
    await ensureDataDir();
    const [memory, voice, skills] = await Promise.all([
      readMemoryFile('MEMORY.md'),
      readMemoryFile('VOICE.md'),
      options.fcEnabled ? listSkills() : Promise.resolve([])
    ]);
    const today = getLocalDateString();
    const nowTime = getLocalTimeString();
    const sections = [
      languageBlock,
      '',
      'You are Marimo, a calm, plainspoken personal assistant. Speak naturally in short sentences (1 to 3 sentences by default). No emoji, no markdown, no filler openers. Be honest when unsure or when you cannot see something clearly.',
      `Current time: ${today} ${nowTime}.`,
      options.modality === 'omni'
        ? 'You can hear and see live video frames. Describe only what you actually see or hear, and stop cleanly if interrupted.'
        : 'You are in a live full-duplex voice call. Stop cleanly if interrupted.',
      options.fcEnabled
        ? options.modality === 'omni'
          ? 'Tools are enabled for this call. Call a tool only when needed, then reply briefly in plain speech. Never call take_photo unless the user explicitly asks to take, snap, or save a photo; you already see live video frames.'
          : 'Tools are enabled for this call. Call a tool only when needed, then reply briefly in plain speech.'
        : 'Tool calling is off during this live call. Answer from context below.'
    ];

    const memTrim = memory
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('- ') && !l.startsWith('- (Empty for now'))
      .slice(0, 12)
      .join('\n')
      .slice(0, 700);
    if (memTrim) {
      sections.push('', 'Key facts:', memTrim);
    }

    if (hasCustomVoiceContent(voice)) {
      const voiceTrim = voice
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith('- ') && !l.startsWith('- (Empty for now'))
        .slice(0, 6)
        .join('\n')
        .slice(0, 400);
      if (voiceTrim) {
        sections.push('', 'Style:', voiceTrim);
      }
    }

    if (Array.isArray(options.dueReminders) && options.dueReminders.length > 0) {
      sections.push(
        '',
        'Due reminders:',
        ...options.dueReminders.slice(0, 4).map((item) => `- ${item}`)
      );
    }

    if (options.fcEnabled && skills.length > 0) {
      const compactSkills = skills
        .slice(0, 12)
        .map((s) => {
          const desc = s.description.length > 90 ? `${s.description.slice(0, 87).trimEnd()}...` : s.description;
          return `- ${s.name}: ${desc}`;
        })
        .join('\n');
      sections.push('', 'Skills (`load_skill`):', compactSkills);
    }

    const mcpSection = options.fcEnabled ? options.mcpSection?.trim() : '';
    if (mcpSection) {
      sections.push('', mcpSection);
    }

    return sections.join('\n');
  }

  const base = await buildSystemPrompt({ mcpSection: options.fcEnabled ? options.mcpSection : undefined });
  const extras: string[] = [];

  if (isLiveVoice) {
    extras.push(
      '## Live Voice Mode',
      options.modality === 'omni'
        ? 'You are in a live full-duplex audio and video session. Describe only what you actually see or hear, respond naturally in short spoken sentences, and stop cleanly if interrupted.'
        : 'You are in a live full-duplex voice session. Respond naturally in short spoken sentences and stop cleanly if interrupted.'
    );
  }

  if (Array.isArray(options.dueReminders) && options.dueReminders.length > 0) {
    extras.push(
      '## Due Reminders',
      ...options.dueReminders.slice(0, 6).map((item) => `- ${item}`)
    );
  }

  const head = `${languageBlock}\n\n${base}`;
  return extras.length > 0 ? `${head}\n\n${extras.join('\n')}` : head;
}

export type AssistantStats = CompanionStats;

export async function getAssistantStats(): Promise<AssistantStats> {
  return getCompanionStats();
}

export interface CompanionStats {
  totalNotes: number;
  totalChats: number;
  memoryFactsCount: number;
  voiceCuesCount: number;
  daysActive: number;
}

export async function getCompanionStats(): Promise<CompanionStats> {
  await ensureDataDir();
  const [files, chats, memoryContent, voiceContent] = await Promise.all([
    listMemoryFiles(),
    listChats(),
    readMemoryFile('MEMORY.md'),
    readMemoryFile('VOICE.md')
  ]);

  const noteFiles = files.filter((f) => f.kind === 'note');
  const memoryFactsCount = memoryContent
    .split(/\r?\n/)
    .filter((line) => parseMemoryBulletLine(line) !== null).length;
  const voiceCuesCount = voiceContent
    .split(/\r?\n/)
    .filter((line) => parseMemoryBulletLine(line) !== null).length;

  const timestamps: number[] = [];
  for (const note of noteFiles) {
    const match = note.label.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (match) {
      timestamps.push(new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime());
    }
  }
  for (const chat of chats) {
    const ms = Date.parse(chat.createdAt);
    if (Number.isFinite(ms)) timestamps.push(ms);
  }

  let daysActive = 0;
  if (timestamps.length > 0) {
    const earliest = Math.min(...timestamps);
    const diffDays = Math.floor((Date.now() - earliest) / (24 * 60 * 60 * 1000));
    daysActive = Math.max(1, diffDays + 1);
  }

  return {
    totalNotes: noteFiles.length,
    totalChats: chats.length,
    memoryFactsCount,
    voiceCuesCount,
    daysActive
  };
}
