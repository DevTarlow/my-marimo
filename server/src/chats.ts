import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const CHATS_DIR = path.join(DATA_DIR, 'chats');

export interface StoredToolCall {
  toolCallId: string;
  runId?: string;
  toolName: string;
  serverName?: string;
  source?: 'builtin' | 'mcp';
  arguments: Record<string, unknown>;
  status: 'pending_confirm' | 'running' | 'completed' | 'denied' | 'error';
  result?: string;
}

export interface StoredChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  attachmentName?: string;
  toolCalls?: StoredToolCall[];
  savedFiles?: string[];
}

export type ChatMode = 'text' | 'voice' | 'omni';

export interface ChatThread {
  id: string;
  title: string;
  mode?: ChatMode;
  createdAt: string;
  updatedAt: string;
  reflectedAt?: string;
  messages: StoredChatMessage[];
}

export interface ChatThreadSummary {
  id: string;
  title: string;
  mode?: ChatMode;
  createdAt: string;
  updatedAt: string;
  reflectedAt?: string;
  messageCount: number;
  preview: string;
}

const SAFE_CHAT_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

export function sanitizeChatId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '-');
  if (!SAFE_CHAT_ID_RE.test(cleaned)) {
    throw new Error(`Invalid chat id: ${raw}`);
  }
  return cleaned;
}

export function deriveChatTitle(messages: StoredChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === 'user' && m.content.trim().length > 0);
  const seed = firstUser ?? messages.find((m) => m.role === 'assistant' && m.content.trim().length > 0);
  if (!seed) {
    return 'New conversation';
  }
  const singleLine = seed.content.replace(/\s+/g, ' ').trim();
  return singleLine.length > 48 ? `${singleLine.slice(0, 45).trimEnd()}...` : singleLine;
}

function derivePreview(messages: StoredChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const text = messages[i]?.content?.replace(/\s+/g, ' ').trim();
    if (text) {
      return text.length > 80 ? `${text.slice(0, 77).trimEnd()}...` : text;
    }
  }
  return '';
}

function resolveChatPath(id: string): string {
  return path.join(CHATS_DIR, `${sanitizeChatId(id)}.json`);
}

async function ensureChatsDir(): Promise<void> {
  await fs.mkdir(CHATS_DIR, { recursive: true });
}

export async function listChats(): Promise<ChatThreadSummary[]> {
  await ensureChatsDir();
  let entries: string[];
  try {
    entries = await fs.readdir(CHATS_DIR);
  } catch {
    return [];
  }

  const summaries: ChatThreadSummary[] = [];
  for (const file of entries) {
    if (!file.endsWith('.json')) continue;
    const fullPath = path.join(CHATS_DIR, file);
    try {
      const raw = await fs.readFile(fullPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ChatThread>;
      if (!parsed.id || !Array.isArray(parsed.messages)) continue;
      summaries.push({
        id: parsed.id,
        title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title : deriveChatTitle(parsed.messages),
        ...(parsed.mode === 'text' || parsed.mode === 'voice' || parsed.mode === 'omni'
          ? { mode: parsed.mode }
          : {}),
        createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date(0).toISOString(),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
        ...(typeof parsed.reflectedAt === 'string' ? { reflectedAt: parsed.reflectedAt } : {}),
        messageCount: parsed.messages.length,
        preview: derivePreview(parsed.messages)
      });
    } catch {
      // ignore corrupted thread file
    }
  }

  summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return summaries;
}

export async function getChat(id: string): Promise<ChatThread | null> {
  await ensureChatsDir();
  const fullPath = resolveChatPath(id);
  try {
    const raw = await fs.readFile(fullPath, 'utf8');
    const parsed = JSON.parse(raw) as ChatThread;
    if (!parsed || !Array.isArray(parsed.messages)) {
      return null;
    }
    return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export async function saveChat(input: {
  id?: string;
  title?: string;
  mode?: ChatMode;
  createdAt?: string;
  reflectedAt?: string;
  messages: StoredChatMessage[];
}): Promise<ChatThread> {
  await ensureChatsDir();
  const id = input.id ? sanitizeChatId(input.id) : `chat-${crypto.randomUUID().slice(0, 12)}`;
  const existing = await getChat(id);
  const nowIso = new Date().toISOString();

  const messages = (Array.isArray(input.messages) ? input.messages : []).filter(
    (m): m is StoredChatMessage =>
      Boolean(m && typeof m === 'object' && (m.role === 'user' || m.role === 'assistant'))
  );

  const mode = input.mode ?? existing?.mode;

  const thread: ChatThread = {
    id,
    title:
      typeof input.title === 'string' && input.title.trim()
        ? input.title.trim().slice(0, 100)
        : existing?.title && existing.title !== 'New conversation'
          ? existing.title
          : deriveChatTitle(messages),
    ...(mode ? { mode } : {}),
    createdAt: existing?.createdAt ?? input.createdAt ?? nowIso,
    updatedAt: nowIso,
    ...(input.reflectedAt ?? existing?.reflectedAt
      ? { reflectedAt: input.reflectedAt ?? existing?.reflectedAt }
      : {}),
    messages
  };

  const fullPath = resolveChatPath(id);
  const tmpPath = `${fullPath}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(thread, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, fullPath);
  return thread;
}

export async function deleteChat(id: string): Promise<boolean> {
  await ensureChatsDir();
  const fullPath = resolveChatPath(id);
  try {
    await fs.unlink(fullPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

export interface ChatSearchMatch {
  chatId: string;
  title: string;
  updatedAt: string;
  role: 'user' | 'assistant';
  snippet: string;
  score: number;
}

export function scoreTextMatch(text: string, query: string): number {
  const lower = text.toLowerCase();
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;

  const terms = needle.split(/\s+/).filter((t) => t.length >= 2);
  let score = 0;

  if (lower.includes(needle)) {
    score += 10;
  }

  if (terms.length > 0) {
    let matchedTerms = 0;
    for (const term of terms) {
      if (lower.includes(term)) {
        matchedTerms += 1;
        score += 3;
      }
    }
    if (matchedTerms === terms.length) {
      score += 4;
    }
  }

  return score;
}

export async function searchChats(query: string, maxMatches = 12): Promise<ChatSearchMatch[]> {
  await ensureChatsDir();
  const needle = query.trim();
  if (!needle) return [];

  let entries: string[];
  try {
    entries = await fs.readdir(CHATS_DIR);
  } catch {
    return [];
  }

  const matches: ChatSearchMatch[] = [];
  for (const file of entries) {
    if (!file.endsWith('.json')) continue;
    try {
      const raw = await fs.readFile(path.join(CHATS_DIR, file), 'utf8');
      const thread = JSON.parse(raw) as ChatThread;
      if (!thread || !Array.isArray(thread.messages)) continue;

      for (const msg of thread.messages) {
        if (!msg.content) continue;
        const score = scoreTextMatch(msg.content, needle);
        if (score > 0) {
          const singleLine = msg.content.replace(/\s+/g, ' ').trim();
          const snippet = singleLine.length > 140 ? `${singleLine.slice(0, 137).trimEnd()}...` : singleLine;
          matches.push({
            chatId: thread.id,
            title: thread.title,
            updatedAt: thread.updatedAt,
            role: msg.role,
            snippet,
            score
          });
        }
      }
    } catch {
      // ignore bad file
    }
  }

  matches.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));
  return matches.slice(0, maxMatches);
}
