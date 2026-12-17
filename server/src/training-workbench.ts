import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { getChat, listChats } from './chats.js';
import { loadSettings, normalizeEndpoint, type AppSettings } from './config.js';
import { resolveSamplingParams } from './llm.js';
import {
  DPO_JSONL_PATH,
  SFT_JSONL_PATH,
  TRAINING_DIR,
  buildCompactTrainingSystemPrompt,
  ensureTrainingDirs,
  getTrainingStats,
  lintTrainingReply,
  readJsonlLines,
  recordDpoExample,
  recordSftExample,
  stripThinkingTags,
  validateTrainingDatasets,
  type StoredDpoRecord,
  type StoredSftRecord
} from './training.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_EXAMPLE_PROMPTS_PATH = path.resolve(
  __dirname,
  '../../docs/training-prompts.example.json'
);

export const WORKBENCH_PROMPTS_PATH = path.join(TRAINING_DIR, 'prompts.json');
export const WORKBENCH_QUEUE_PATH = path.join(TRAINING_DIR, 'queue.json');

export interface PromptBankEntry {
  id: string;
  category: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
}

export interface StagedTrainingItem {
  id: string;
  source: 'prompt-bank' | 'chat';
  category: string;
  createdAt: string;
  model: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  candidate: string;
  flags: string[];
  teacherModel?: string;
  teacherDraft?: string;
  teacherFlags?: string[];
  status: 'pending' | 'saved-sft' | 'saved-dpo' | 'skipped';
}

function promptContextKey(messages: Array<{ role: 'user' | 'assistant'; content: string }>): string {
  return messages.map((m) => `${m.role}:${m.content.trim().toLowerCase()}`).join('\n');
}

async function seedPromptsFile(customPath?: string): Promise<PromptBankEntry[]> {
  await ensureTrainingDirs();
  const targetPath = customPath ? path.resolve(customPath) : WORKBENCH_PROMPTS_PATH;

  if (!customPath) {
    try {
      await fs.access(targetPath);
    } catch {
      const starter = await fs.readFile(DEFAULT_EXAMPLE_PROMPTS_PATH, 'utf8');
      await fs.writeFile(targetPath, starter, 'utf8');
      console.log(`Seeded starter prompt bank at ${targetPath}`);
    }
  }

  const raw = await fs.readFile(targetPath, 'utf8');
  const parsed = JSON.parse(raw) as PromptBankEntry[];
  if (!Array.isArray(parsed)) {
    throw new Error(`Prompt bank must be a JSON array: ${targetPath}`);
  }
  return parsed.filter(
    (entry) =>
      entry &&
      typeof entry.id === 'string' &&
      Array.isArray(entry.messages) &&
      entry.messages.length > 0 &&
      entry.messages[entry.messages.length - 1]?.role === 'user'
  );
}

export async function readQueue(): Promise<StagedTrainingItem[]> {
  await ensureTrainingDirs();
  try {
    const raw = await fs.readFile(WORKBENCH_QUEUE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as StagedTrainingItem[];
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

export async function writeQueue(items: StagedTrainingItem[]): Promise<void> {
  await ensureTrainingDirs();
  await fs.writeFile(WORKBENCH_QUEUE_PATH, `${JSON.stringify(items, null, 2)}\n`, 'utf8');
}

async function getExistingPromptKeys(queue: StagedTrainingItem[]): Promise<Set<string>> {
  const [sft, dpo] = await Promise.all([
    readJsonlLines<StoredSftRecord>(SFT_JSONL_PATH),
    readJsonlLines<StoredDpoRecord>(DPO_JSONL_PATH)
  ]);

  const keys = new Set<string>();
  for (const item of queue) {
    keys.add(promptContextKey(item.messages));
  }
  for (const record of sft) {
    const msgs = record.messages
      .filter((m): m is { role: 'user' | 'assistant'; content: string } => m.role !== 'system')
      .slice(0, -1);
    if (msgs.length > 0) keys.add(promptContextKey(msgs));
  }
  for (const record of dpo) {
    const msgs = record.messages.filter(
      (m): m is { role: 'user' | 'assistant'; content: string } => m.role !== 'system'
    );
    if (msgs.length > 0) keys.add(promptContextKey(msgs));
  }
  return keys;
}

async function requestCompletion(input: {
  endpoint: string;
  model: string;
  systemPrompt: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  settings: AppSettings;
  enableThinking: boolean;
}): Promise<string> {
  const endpoint = normalizeEndpoint(input.endpoint);
  const sampling = resolveSamplingParams(input.settings, input.enableThinking);

  const resp = await fetch(`${endpoint}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: input.model,
      stream: false,
      chat_template_kwargs: { enable_thinking: input.enableThinking },
      ...sampling,
      messages: [{ role: 'system', content: input.systemPrompt }, ...input.messages]
    }),
    signal: AbortSignal.timeout(90_000)
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`LLM HTTP ${resp.status} at ${endpoint}: ${body.slice(0, 200)}`);
  }

  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const rawContent = data.choices?.[0]?.message?.content ?? '';
  return stripThinkingTags(rawContent);
}

async function cmdGenerate(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      prompts: { type: 'string' },
      limit: { type: 'string' },
      endpoint: { type: 'string' },
      model: { type: 'string' },
      'teacher-endpoint': { type: 'string' },
      'teacher-model': { type: 'string' },
      thinking: { type: 'boolean', default: false },
      regenerate: { type: 'boolean', default: false }
    }
  });

  const settings = await loadSettings();
  const endpoint = values.endpoint ? normalizeEndpoint(values.endpoint) : settings.endpoint;
  const model = values.model?.trim() || settings.model;
  const teacherModel = values['teacher-model']?.trim();
  const teacherEndpoint = values['teacher-endpoint']
    ? normalizeEndpoint(values['teacher-endpoint'])
    : endpoint;
  const limit = values.limit ? Math.max(1, Number(values.limit)) : Infinity;

  const prompts = await seedPromptsFile(values.prompts);
  const systemPrompt = await buildCompactTrainingSystemPrompt();
  const queue = values.regenerate ? [] : await readQueue();
  const existingKeys = await getExistingPromptKeys(queue);

  const pendingPrompts = prompts.filter(
    (entry) => values.regenerate || !existingKeys.has(promptContextKey(entry.messages))
  );
  const batch = pendingPrompts.slice(0, limit);

  if (batch.length === 0) {
    console.log('All prompts in the prompt bank are already queued or saved. Nothing to generate.');
    return;
  }

  console.log(
    `Generating ${batch.length} example(s) from ${endpoint} (${model})${teacherModel ? ` + teacher ${teacherModel}` : ''}...`
  );

  for (let i = 0; i < batch.length; i += 1) {
    const entry = batch[i];
    process.stdout.write(`[${i + 1}/${batch.length}] ${entry.id}... `);

    const candidate = await requestCompletion({
      endpoint,
      model,
      systemPrompt,
      messages: entry.messages,
      settings,
      enableThinking: Boolean(values.thinking)
    });
    const flags = lintTrainingReply(candidate);

    let teacherDraft: string | undefined;
    let teacherFlags: string[] | undefined;
    if (teacherModel) {
      teacherDraft = await requestCompletion({
        endpoint: teacherEndpoint,
        model: teacherModel,
        systemPrompt,
        messages: entry.messages,
        settings,
        enableThinking: Boolean(values.thinking)
      });
      teacherFlags = lintTrainingReply(teacherDraft);
    }

    queue.push({
      id: entry.id,
      source: 'prompt-bank',
      category: entry.category,
      createdAt: new Date().toISOString(),
      model,
      messages: entry.messages,
      candidate,
      flags,
      ...(teacherDraft !== undefined ? { teacherModel, teacherDraft, teacherFlags } : {}),
      status: 'pending'
    });

    await writeQueue(queue);
    console.log(flags.length > 0 ? `flagged (${flags.join(', ')})` : 'clean');
  }

  console.log(`\nQueue updated: ${WORKBENCH_QUEUE_PATH}`);
  console.log('Run `npm run training -- review` to approve, edit, or skip staged replies.');
}

async function cmdImportChats(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      limit: { type: 'string', default: '20' }
    }
  });
  const maxItems = Math.max(1, Number(values.limit) || 20);
  const settings = await loadSettings();
  const summaries = await listChats();
  const queue = await readQueue();
  const existingKeys = await getExistingPromptKeys(queue);

  let added = 0;
  for (const summary of summaries) {
    if (added >= maxItems) break;
    const chat = await getChat(summary.id);
    if (!chat) continue;
    const convo: Array<{ role: 'user' | 'assistant'; content: string }> = [];

    for (const msg of chat.messages) {
      if (msg.role === 'user' && msg.content.trim()) {
        convo.push({ role: 'user', content: msg.content.trim() });
        continue;
      }

      if (msg.role === 'assistant' && msg.content.trim()) {
        const hadTools = Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0;
        if (!hadTools && convo.length > 0 && convo[convo.length - 1].role === 'user') {
          const contextSlice = convo.slice(-15);
          const key = promptContextKey(contextSlice);
          if (!existingKeys.has(key)) {
            const candidate = msg.content.trim();
            queue.push({
              id: `chat-${chat.id}-${msg.id}`,
              source: 'chat',
              category: 'organic-chat',
              createdAt: chat.updatedAt,
              model: settings.model,
              messages: contextSlice,
              candidate,
              flags: lintTrainingReply(candidate),
              status: 'pending'
            });
            existingKeys.add(key);
            added += 1;
            if (added >= maxItems) break;
          }
        }
        convo.push({ role: 'assistant', content: msg.content.trim() });
      }
    }
  }

  await writeQueue(queue);
  console.log(`Imported ${added} clean text turn(s) into ${WORKBENCH_QUEUE_PATH}.`);
}

async function cmdReview(): Promise<void> {
  const queue = await readQueue();
  const pendingIndices = queue
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => item.status === 'pending');

  if (pendingIndices.length === 0) {
    console.log('No pending items in queue. Run `generate` or `import-chats` first.');
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (let pos = 0; pos < pendingIndices.length; pos += 1) {
      const { item, idx } = pendingIndices[pos];
      console.log('\n============================================================');
      console.log(
        `[${pos + 1}/${pendingIndices.length}] ${item.id} (${item.category}, model: ${item.model})`
      );
      for (const msg of item.messages) {
        console.log(`${msg.role === 'user' ? 'User' : 'Marimo'}: ${msg.content}`);
      }
      console.log(`\nCandidate reply:\n  ${item.candidate}`);
      if (item.flags.length > 0) {
        console.log(`Flags: ${item.flags.join(', ')}`);
      }
      if (item.teacherDraft) {
        console.log(`\nTeacher draft (${item.teacherModel}):\n  ${item.teacherDraft}`);
        if (item.teacherFlags && item.teacherFlags.length > 0) {
          console.log(`Teacher flags: ${item.teacherFlags.join(', ')}`);
        }
      }

      const actions = [
        '[k] Keep as SFT',
        ...(item.teacherDraft ? ['[t] DPO (teacher chosen vs candidate)'] : []),
        '[d] Write ideal DPO chosen (vs candidate)',
        '[e] Write clean SFT reply',
        '[s] Skip',
        '[q] Quit'
      ];
      console.log(`\nActions: ${actions.join(' | ')}`);

      const choice = (await rl.question('> ')).trim().toLowerCase();
      if (choice === 'q') {
        break;
      }

      if (choice === 'k') {
        await recordSftExample([...item.messages, { role: 'assistant', content: item.candidate }]);
        queue[idx].status = 'saved-sft';
        await writeQueue(queue);
        console.log('Saved to data/training/sft.jsonl.');
      } else if (choice === 't' && item.teacherDraft) {
        await recordDpoExample({
          messages: item.messages,
          chosen: item.teacherDraft,
          rejected: item.candidate
        });
        queue[idx].status = 'saved-dpo';
        await writeQueue(queue);
        console.log('Saved DPO pair (teacher chosen vs candidate rejected).');
      } else if (choice === 'd') {
        const chosen = (await rl.question('Ideal chosen reply: ')).trim();
        if (!chosen) {
          console.log('Empty reply, leaving item pending.');
          continue;
        }
        const chosenFlags = lintTrainingReply(chosen);
        if (chosenFlags.length > 0) {
          console.log(`Warning: chosen reply still triggers [${chosenFlags.join(', ')}].`);
        }
        await recordDpoExample({
          messages: item.messages,
          chosen,
          rejected: item.candidate
        });
        queue[idx].status = 'saved-dpo';
        await writeQueue(queue);
        console.log('Saved DPO pair to data/training/dpo.jsonl.');
      } else if (choice === 'e') {
        const edited = (await rl.question('Clean SFT reply: ')).trim();
        if (!edited) {
          console.log('Empty reply, leaving item pending.');
          continue;
        }
        await recordSftExample([...item.messages, { role: 'assistant', content: edited }]);
        queue[idx].status = 'saved-sft';
        await writeQueue(queue);
        console.log('Saved edited SFT example to data/training/sft.jsonl.');
      } else if (choice === 's') {
        queue[idx].status = 'skipped';
        await writeQueue(queue);
        console.log('Skipped.');
      } else {
        console.log('Unrecognized choice, leaving item pending.');
      }
    }
  } finally {
    rl.close();
  }
}

async function cmdValidate(): Promise<void> {
  const report = await validateTrainingDatasets();
  console.log(`SFT records: ${report.sftCount}`);
  console.log(`DPO pairs:   ${report.dpoCount}`);
  if (report.issues.length === 0) {
    console.log('Validation passed: no schema, duplicate, or style lint issues found.');
    return;
  }

  console.log(`\nFound ${report.issues.length} issue(s):`);
  for (const issue of report.issues) {
    console.log(`- [${issue.dataset} line ${issue.line}] (${issue.kind}) ${issue.detail}`);
  }
  process.exitCode = 1;
}

async function cmdStats(): Promise<void> {
  const [stats, queue] = await Promise.all([getTrainingStats(), readQueue()]);
  const pending = queue.filter((q) => q.status === 'pending').length;
  console.log(`SFT examples:    ${stats.sftCount}`);
  console.log(`DPO pairs:       ${stats.dpoCount}`);
  console.log(`Queue pending:   ${pending} (${queue.length} total)`);
  console.log(
    `GGUF adapters:   ${stats.adapters.length > 0 ? stats.adapters.join(', ') : '(none)'}`
  );
}

function printHelp(): void {
  console.log(`My Marimo fine-tune dataset workbench

Usage:
  npm run training -- <command> [options]

Commands:
  generate       Run prompt bank against local LLM and stage replies in data/training/queue.json
    --prompts <path>            Custom prompt bank JSON (defaults to data/training/prompts.json)
    --limit <n>                 Max prompts to generate in this run
    --endpoint <url>            Target OpenAI-compatible /v1 endpoint
    --model <id>                Target model ID (e.g. MiniCPM5-2B)
    --teacher-endpoint <url>    Optional teacher /v1 endpoint for draft chosen replies
    --teacher-model <id>        Optional teacher model ID (e.g. MiniCPM5-15B-A2.5B)
    --thinking                  Enable thinking mode during generation (default off)
    --regenerate                Clear existing queue and regenerate from scratch
  import-chats   Pull text-only turns from data/chats/*.json into the review queue
    --limit <n>                 Max turns to import (default 20)
  review         Interactively approve, edit for DPO/SFT, or skip queued items
  validate       Audit sft.jsonl and dpo.jsonl for schema, duplicates, and style lint
  stats          Show dataset, queue, and adapter counts`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case 'generate':
      await cmdGenerate(rest);
      break;
    case 'import-chats':
      await cmdImportChats(rest);
      break;
    case 'review':
      await cmdReview();
      break;
    case 'validate':
      await cmdValidate();
      break;
    case 'stats':
      await cmdStats();
      break;
    case '--help':
    case '-h':
    case undefined:
      printHelp();
      break;
    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exitCode = 1;
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
