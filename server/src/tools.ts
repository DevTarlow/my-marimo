import { searchChats } from './chats.js';
import {
  appendDailyNote,
  appendPinnedMemory,
  appendReminder,
  appendVoiceCue,
  getLocalDateString,
  listMemoryFiles,
  readMemoryFile,
  removePinnedMemory,
  removeReminder,
  removeVoiceCue,
  searchMarkdownFiles,
  setReminderCompleted,
  type RemoveEntryResult
} from './memory.js';
import type { McpConfig } from './config.js';
import type { McpManager, McpServerStatus } from './mcp.js';
import { snoozeReminder } from './reminders.js';
import { listSkills, loadSkillByName } from './skills.js';

export interface CapturedPhotoInfo {
  file: string;
  bytes: number;
  noteFile?: string;
  source: 'fresh' | 'cached';
}

export interface BuiltinToolContext {
  capturePhoto?: (options: {
    label?: string;
    note?: string;
    saveNote?: boolean;
  }) => Promise<CapturedPhotoInfo | null>;
}

export interface UnifiedTool {
  name: string;
  displayName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  source: 'builtin' | 'mcp';
  serverId?: string;
  serverName?: string;
  originalName?: string;
  requireConfirm: boolean;
  execute: (args: Record<string, unknown>) => Promise<string>;
  getWrittenFile?: (resultText: string) => string | undefined;
}

export interface OpenAiToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export const AMBIGUOUS_REMINDER_PREFIX = 'Ambiguous reminder match:';
export const MAX_MCP_INSTRUCTIONS_CHARS = 600;

function formatRemoveResult(
  singularLabel: string,
  pluralLabel: string,
  query: string,
  result: RemoveEntryResult
): string {
  if (result.status === 'not_found') {
    return `No ${singularLabel} matching "${query}" found in ${result.file}.`;
  }
  if (result.status === 'ambiguous') {
    return `Multiple ${pluralLabel} match "${query}". Be more specific:\n${result.matches.join('\n')}`;
  }
  return `Removed ${singularLabel} from ${result.file}: ${result.entry}`;
}

export function getBuiltinTools(context?: BuiltinToolContext): UnifiedTool[] {
  return [
    {
      name: 'jot_note',
      displayName: 'jot_note',
      description:
        "Append a timestamped note to Marimo's daily Markdown file (notes/YYYY-MM-DD.md), save a lasting fact to MEMORY.md (pinned=true or target='memory'), or save a communication/style preference to VOICE.md (target='voice'). Local Marimo memory only.",
      inputSchema: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: 'The note, fact, or communication preference text to save.'
          },
          pinned: {
            type: 'boolean',
            description: 'Set true to save a lasting fact into MEMORY.md instead of today’s daily note.'
          },
          target: {
            type: 'string',
            enum: ['note', 'memory', 'voice'],
            description: 'Optional destination: "note" (daily note), "memory" (MEMORY.md), or "voice" (VOICE.md).'
          },
          date: {
            type: 'string',
            description: 'Optional YYYY-MM-DD date for daily notes (defaults to today).'
          }
        },
        required: ['text'],
        additionalProperties: false
      },
      source: 'builtin',
      requireConfirm: false,
      execute: async (args) => {
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!text) {
          return 'Error: "text" is required.';
        }
        const target = typeof args.target === 'string' ? args.target.trim().toLowerCase() : '';
        const pinned = Boolean(args.pinned);
        if (target === 'voice') {
          const saved = await appendVoiceCue(text);
          return `Saved style preference to ${saved.file}: ${saved.entry}`;
        }
        if (pinned || target === 'memory') {
          const saved = await appendPinnedMemory(text);
          return `Saved pinned fact to ${saved.file}: ${saved.entry}`;
        }
        const date = typeof args.date === 'string' ? args.date : undefined;
        const saved = await appendDailyNote(text, date);
        return `Added note to ${saved.file}: ${saved.entry}`;
      },
      getWrittenFile: (resultText) => {
        if (resultText.startsWith('Saved pinned fact to MEMORY.md:')) {
          return 'MEMORY.md';
        }
        if (resultText.startsWith('Saved style preference to VOICE.md:')) {
          return 'VOICE.md';
        }
        const noteMatch = resultText.match(/^Added note to (notes\/[a-zA-Z0-9_.-]+\.md):/);
        return noteMatch ? noteMatch[1] : undefined;
      }
    },
    {
      name: 'read_notes',
      displayName: 'read_notes',
      description:
        "Read Marimo's local Markdown files: today's daily note, a specific YYYY-MM-DD daily note, MEMORY.md, or REMINDERS.md. Local Marimo memory only, not external apps or dashboards.",
      inputSchema: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description:
              'What to read: "today", "memory" (MEMORY.md), "voice" (VOICE.md), "reminders" (REMINDERS.md), or a YYYY-MM-DD date.'
          }
        },
        additionalProperties: false
      },
      source: 'builtin',
      requireConfirm: false,
      execute: async (args) => {
        const rawTarget = typeof args.target === 'string' ? args.target.trim() : 'today';
        const lower = rawTarget.toLowerCase();

        let relPath: string;
        if (!rawTarget || lower === 'today') {
          relPath = `notes/${getLocalDateString()}.md`;
        } else if (lower === 'memory' || lower === 'memory.md') {
          relPath = 'MEMORY.md';
        } else if (lower === 'voice' || lower === 'voice.md') {
          relPath = 'VOICE.md';
        } else if (lower === 'reminders' || lower === 'reminders.md') {
          relPath = 'REMINDERS.md';
        } else if (/^\d{4}-\d{2}-\d{2}$/.test(rawTarget)) {
          relPath = `notes/${rawTarget}.md`;
        } else {
          return `Invalid target "${rawTarget}". Use "today", "memory", "voice", "reminders", or YYYY-MM-DD.`;
        }

        const content = await readMemoryFile(relPath);
        return content.trim()
          ? `Contents of ${relPath}:\n\n${content}`
          : `${relPath} does not exist yet or is empty.`;
      }
    },
    {
      name: 'add_reminder',
      displayName: 'add_reminder',
      description:
        "Append a Markdown checklist reminder item (- [ ] task) to Marimo's local REMINDERS.md file. Local Marimo checklist only, not external task trackers or dashboards.",
      inputSchema: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description: 'The reminder task description.'
          },
          due: {
            type: 'string',
            description:
              'Optional due date/time: use "YYYY-MM-DD HH:MM" for timed reminders (stored as @YYYY-MM-DD HH:MM) or a short note like "Friday".'
          }
        },
        required: ['task'],
        additionalProperties: false
      },
      source: 'builtin',
      requireConfirm: false,
      execute: async (args) => {
        const task = typeof args.task === 'string' ? args.task.trim() : '';
        if (!task) {
          return 'Error: "task" is required.';
        }
        const due = typeof args.due === 'string' ? args.due : undefined;
        const saved = await appendReminder(task, due);
        return `Added reminder to ${saved.file}: ${saved.entry}`;
      },
      getWrittenFile: (resultText) =>
        resultText.startsWith('Added reminder to REMINDERS.md:') ? 'REMINDERS.md' : undefined
    },
    {
      name: 'complete_reminder',
      displayName: 'complete_reminder',
      description:
        "Mark a single reminder in Marimo's local REMINDERS.md as done (- [x]) or not done (- [ ]) by matching its text. Only call this when the user uniquely identifies one reminder; if multiple active reminders match, stop and ask the user which one they meant instead of calling complete_reminder for each match.",
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Text or substring uniquely matching a single reminder task to update.'
          },
          done: {
            type: 'boolean',
            description: 'True to mark done (default), false to mark not done.'
          }
        },
        required: ['query'],
        additionalProperties: false
      },
      source: 'builtin',
      requireConfirm: false,
      execute: async (args) => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) {
          return 'Error: "query" is required.';
        }
        const done = typeof args.done === 'boolean' ? args.done : true;
        const result = await setReminderCompleted(query, done);
        if (result.status === 'not_found') {
          return `No reminder matching "${query}" found in ${result.file}.`;
        }
        if (result.status === 'ambiguous') {
          return `${AMBIGUOUS_REMINDER_PREFIX} ${result.matches.length} reminders match "${query}". No changes were made. Do not call complete_reminder again in this turn; ask the user which specific reminder to update:\n${result.matches.join('\n')}`;
        }
        if (result.status === 'unchanged') {
          return `Reminder in ${result.file} is already marked ${done ? 'done' : 'not done'}: ${result.entry}`;
        }
        return `Marked reminder as ${done ? 'done' : 'not done'} in ${result.file}: ${result.entry}`;
      },
      getWrittenFile: (resultText) =>
        resultText.startsWith('Marked reminder as ') ? 'REMINDERS.md' : undefined
    },
    {
      name: 'snooze_reminder',
      displayName: 'snooze_reminder',
      description:
        "Push a single active reminder in Marimo's local REMINDERS.md forward by a number of minutes (default 15) without removing and re-adding it. If multiple reminders match, stop and ask the user which one they meant.",
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Text or substring uniquely matching a single active reminder task.'
          },
          minutes: {
            type: 'number',
            description: 'Minutes to snooze forward (default 15, between 1 and 10080).'
          }
        },
        required: ['query'],
        additionalProperties: false
      },
      source: 'builtin',
      requireConfirm: false,
      execute: async (args) => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) {
          return 'Error: "query" is required.';
        }
        const rawMinutes = typeof args.minutes === 'number' && Number.isFinite(args.minutes) ? args.minutes : 15;
        const minutes = Math.round(Math.min(10_080, Math.max(1, rawMinutes)));
        const result = await snoozeReminder(query, minutes);
        if (result.status === 'not_found') {
          return `No active reminder matching "${query}" found in ${result.file}.`;
        }
        if (result.status === 'ambiguous') {
          return `${AMBIGUOUS_REMINDER_PREFIX} ${result.matches.length} reminders match "${query}". No changes were made. Do not call snooze_reminder again in this turn; ask the user which specific reminder to snooze:\n${result.matches.join('\n')}`;
        }
        return `Snoozed reminder in ${result.file} to @${result.dueLabel}: ${result.entry}`;
      },
      getWrittenFile: (resultText) =>
        resultText.startsWith('Snoozed reminder in REMINDERS.md') ? 'REMINDERS.md' : undefined
    },
    {
      name: 'list_notes',
      displayName: 'list_notes',
      description:
        "List Marimo's local Markdown files (core files plus recent daily notes in notes/YYYY-MM-DD.md, newest first). Local Marimo memory only.",
      inputSchema: {
        type: 'object',
        properties: {
          limit: {
            type: 'number',
            description: 'Maximum number of recent daily notes to list (default 14, between 1 and 60).'
          },
          includeCore: {
            type: 'boolean',
            description: 'Include SOUL.md, MEMORY.md, VOICE.md, and REMINDERS.md (default true).'
          }
        },
        additionalProperties: false
      },
      source: 'builtin',
      requireConfirm: false,
      execute: async (args) => {
        const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 14;
        const limit = Math.round(Math.min(60, Math.max(1, rawLimit)));
        const includeCore = typeof args.includeCore === 'boolean' ? args.includeCore : true;
        const files = await listMemoryFiles();
        const core = files.filter((f) => f.kind === 'core');
        const notes = files.filter((f) => f.kind === 'note');
        const shownNotes = notes.slice(0, limit);
        const lines: string[] = [];

        if (includeCore) {
          lines.push('Core files:');
          for (const entry of core) {
            lines.push(`- ${entry.path}`);
          }
        }
        if (shownNotes.length === 0) {
          lines.push(includeCore ? '\nDaily notes: (none yet)' : 'Daily notes: (none yet)');
        } else {
          const heading = includeCore ? '\nDaily notes (newest first):' : 'Daily notes (newest first):';
          lines.push(heading);
          for (const entry of shownNotes) {
            lines.push(`- ${entry.path}`);
          }
          if (notes.length > shownNotes.length) {
            lines.push(`...and ${notes.length - shownNotes.length} older daily notes.`);
          }
        }
        return lines.join('\n');
      }
    },
    {
      name: 'take_photo',
      displayName: 'take_photo',
      description:
        "Save a snapshot from the active live camera or screen-share stream to Marimo's local data/photos/ folder and optionally log it in today's daily note. Requires an active live video/screen call.",
      inputSchema: {
        type: 'object',
        properties: {
          label: {
            type: 'string',
            description: 'Short optional label for the filename (e.g. "whiteboard", "receipt", "plant").'
          },
          note: {
            type: 'string',
            description: 'Optional description to include alongside the saved photo in today’s daily note.'
          },
          saveNote: {
            type: 'boolean',
            description: 'Log the saved photo path in today’s daily note (default true).'
          }
        },
        additionalProperties: false
      },
      source: 'builtin',
      requireConfirm: false,
      execute: async (args) => {
        if (!context?.capturePhoto) {
          return 'No active camera or screen stream is available. Turn on camera or screen share during a live video call to take a photo.';
        }
        const label = typeof args.label === 'string' ? args.label.trim() : undefined;
        const note = typeof args.note === 'string' ? args.note.trim() : undefined;
        const saveNote = typeof args.saveNote === 'boolean' ? args.saveNote : true;
        const saved = await context.capturePhoto({ label, note, saveNote });
        if (!saved) {
          return 'No camera or screen frame is available right now. Ask the user to turn on their camera or screen share first.';
        }
        const kb = Math.max(1, Math.round(saved.bytes / 1024));
        const notePart = saved.noteFile ? ` and logged it in ${saved.noteFile}` : '';
        return `Saved photo to data/${saved.file} (${kb} KB, ${saved.source} frame)${notePart}.`;
      }
    },
    {
      name: 'remove_reminder',
      displayName: 'remove_reminder',
      description: "Remove a reminder line from Marimo's local REMINDERS.md by matching its text.",
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Text or substring matching the reminder to remove.'
          }
        },
        required: ['query'],
        additionalProperties: false
      },
      source: 'builtin',
      requireConfirm: false,
      execute: async (args) => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) {
          return 'Error: "query" is required.';
        }
        const result = await removeReminder(query);
        return formatRemoveResult('reminder', 'reminders', query, result);
      },
      getWrittenFile: (resultText) =>
        resultText.startsWith('Removed reminder from REMINDERS.md:') ? 'REMINDERS.md' : undefined
    },
    {
      name: 'remove_memory',
      displayName: 'remove_memory',
      description:
        "Remove a pinned fact from MEMORY.md (default) or a learned style preference from VOICE.md (target='voice') by matching its text.",
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Text or substring matching the memory or style entry to remove.'
          },
          target: {
            type: 'string',
            enum: ['memory', 'voice'],
            description: 'Which file to remove from: "memory" (MEMORY.md, default) or "voice" (VOICE.md).'
          }
        },
        required: ['query'],
        additionalProperties: false
      },
      source: 'builtin',
      requireConfirm: false,
      execute: async (args) => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) {
          return 'Error: "query" is required.';
        }
        const target = typeof args.target === 'string' ? args.target.trim().toLowerCase() : 'memory';
        if (target === 'voice') {
          const result = await removeVoiceCue(query);
          return formatRemoveResult('style preference', 'style preferences', query, result);
        }
        const result = await removePinnedMemory(query);
        return formatRemoveResult('pinned memory', 'pinned memories', query, result);
      },
      getWrittenFile: (resultText) => {
        if (resultText.startsWith('Removed pinned memory from MEMORY.md:')) {
          return 'MEMORY.md';
        }
        if (resultText.startsWith('Removed style preference from VOICE.md:')) {
          return 'VOICE.md';
        }
        return undefined;
      }
    },
    {
      name: 'search_notes',
      displayName: 'search_notes',
      description:
        "Ranked keyword search across Marimo's local Markdown files (SOUL.md, MEMORY.md, VOICE.md, REMINDERS.md, daily notes) and saved chat threads. Local Marimo files only.",
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Keyword or short phrase to search for.'
          }
        },
        required: ['query'],
        additionalProperties: false
      },
      source: 'builtin',
      requireConfirm: false,
      execute: async (args) => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) {
          return 'Error: "query" is required.';
        }
        const [mdMatches, chatMatches] = await Promise.all([
          searchMarkdownFiles(query, 20),
          searchChats(query, 8)
        ]);
        if (mdMatches.length === 0 && chatMatches.length === 0) {
          return `No matches found for "${query}".`;
        }
        const lines: string[] = [];
        for (const m of mdMatches) {
          lines.push(`${m.file}:${m.line}: ${m.text}`);
        }
        for (const c of chatMatches) {
          lines.push(`chat/${c.chatId} (${c.title}, ${c.role}): ${c.snippet}`);
        }
        return lines.join('\n');
      }
    },
    {
      name: 'load_skill',
      displayName: 'load_skill',
      description:
        'Load the full Markdown instructions for a local skill listed under Skills in context.',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'The skill name from the Skills list.'
          }
        },
        required: ['name'],
        additionalProperties: false
      },
      source: 'builtin',
      requireConfirm: false,
      execute: async (args) => {
        const name = typeof args.name === 'string' ? args.name.trim() : '';
        if (!name) {
          return 'Error: "name" is required.';
        }
        const skill = await loadSkillByName(name);
        if (!skill) {
          const available = await listSkills();
          if (available.length === 0) {
            return `Skill "${name}" not found. No skills are installed in data/skills/.`;
          }
          return `Skill "${name}" not found. Available skills: ${available.map((s) => s.name).join(', ')}.`;
        }
        return `# Skill: ${skill.name}\n\n${skill.body}`;
      }
    }
  ];
}

export function getActiveTools(
  mcpManager: Pick<McpManager, 'getStatuses' | 'callTool'>,
  mcpConfig: McpConfig,
  context?: BuiltinToolContext
): UnifiedTool[] {
  const builtins = getBuiltinTools(context);
  // Reserve built-in tool names first so colliding MCP tools are prefixed instead of renaming built-ins.
  const usedNames = new Set(builtins.map((t) => t.name));
  const mcpTools: UnifiedTool[] = [];

  for (const server of mcpManager.getStatuses(mcpConfig)) {
    if (!server.enabled || !server.connected) continue;
    for (const mcpTool of server.tools) {
      if (!mcpTool.enabled) continue;

      let exposedName = mcpTool.name;
      if (usedNames.has(exposedName)) {
        exposedName = `${server.id}__${mcpTool.name}`;
      }
      usedNames.add(exposedName);

      mcpTools.push({
        name: exposedName,
        displayName: mcpTool.name,
        description: mcpTool.description || `MCP tool ${mcpTool.name} from ${server.name}`,
        inputSchema: mcpTool.inputSchema,
        source: 'mcp',
        serverId: server.id,
        serverName: server.name,
        originalName: mcpTool.name,
        requireConfirm: mcpTool.requireConfirm,
        execute: (args) => mcpManager.callTool(server.id, mcpTool.name, args)
      });
    }
  }

  // Expose active MCP tools before local Markdown tools so external integrations are not overshadowed.
  return [...mcpTools, ...builtins];
}

function normalizeMcpInstructions(raw?: string): string {
  if (!raw) return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= MAX_MCP_INSTRUCTIONS_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_MCP_INSTRUCTIONS_CHARS - 3).trimEnd()}...`;
}

/**
 * Build a concise system-prompt routing block summarizing connected MCP servers
 * and their exact callable tool names whenever at least one MCP tool is active.
 */
export function formatMcpRoutingSection(
  activeTools: UnifiedTool[],
  statuses: McpServerStatus[]
): string {
  const toolsByServer = new Map<string, string[]>();
  for (const tool of activeTools) {
    if (tool.source !== 'mcp' || !tool.serverId) continue;
    const list = toolsByServer.get(tool.serverId) ?? [];
    list.push(tool.name);
    toolsByServer.set(tool.serverId, list);
  }

  if (toolsByServer.size === 0) {
    return '';
  }

  const serverLines: string[] = [];
  for (const server of statuses) {
    if (!server.enabled || !server.connected) continue;
    const toolNames = toolsByServer.get(server.id);
    if (!toolNames || toolNames.length === 0) continue;

    const toolList = toolNames.map((name) => `\`${name}\``).join(', ');
    const instructions = normalizeMcpInstructions(server.instructions);
    serverLines.push(
      instructions
        ? `  - \`${server.name}\` (tools: ${toolList}): ${instructions}`
        : `  - \`${server.name}\` (tools: ${toolList})`
    );
  }

  if (serverLines.length === 0) {
    return '';
  }

  return [
    '## Tool Routing & Connected MCP Servers',
    '- Prefer connected MCP tools whenever the user names or refers to an external app, service, or dashboard matching an MCP server or its instructions.',
    '- Use Marimo\'s built-in local Markdown tools (`jot_note`, `read_notes`, `list_notes`, `add_reminder`, `complete_reminder`, `snooze_reminder`, `remove_reminder`, `remove_memory`, `search_notes`, `take_photo`) only for Marimo\'s own local files (`MEMORY.md`, `REMINDERS.md`, `notes/YYYY-MM-DD.md`, `photos/`), or when no connected MCP tool applies.',
    '- Connected MCP servers:',
    ...serverLines
  ].join('\n');
}

export function toOpenAiTools(tools: UnifiedTool[]): OpenAiToolDefinition[] {
  return tools.map((t) => {
    const prefix = t.source === 'mcp' && t.serverName ? `[MCP: ${t.serverName}] ` : '';
    const description =
      prefix && !t.description.startsWith(prefix) ? `${prefix}${t.description}` : t.description;
    return {
      type: 'function',
      function: {
        name: t.name,
        description,
        parameters: t.inputSchema
      }
    };
  });
}

export interface ParsedTextToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

const MAX_TEXT_TOOL_RESULT_CHARS = 3_000;
const MAX_COMPACT_DESC_CHARS = 110;

function formatCompactParamType(schema: unknown): string {
  if (!schema || typeof schema !== 'object') return 'any';
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s.enum) && s.enum.length > 0 && s.enum.length <= 5) {
    return s.enum.map((v) => JSON.stringify(v)).join('|');
  }
  const t = s.type;
  if (t === 'string') return 'str';
  if (t === 'integer') return 'int';
  if (t === 'number') return 'num';
  if (t === 'boolean') return 'bool';
  if (t === 'array') return 'arr';
  if (t === 'object') return 'obj';
  if (Array.isArray(t)) {
    const nonNull = t.filter((x) => x !== 'null');
    if (nonNull.length > 0) return nonNull.map((x) => (x === 'string' ? 'str' : String(x))).join('|');
  }
  if (Array.isArray(s.anyOf)) {
    const nonNull = s.anyOf
      .map((item) => formatCompactParamType(item))
      .filter((label) => label !== 'null' && label !== 'any');
    if (nonNull.length > 0) return Array.from(new Set(nonNull)).join('|');
  }
  return 'any';
}

function formatCompactToolSignature(tool: UnifiedTool): string {
  const schema = tool.inputSchema ?? {};
  const properties =
    schema.properties && typeof schema.properties === 'object'
      ? (schema.properties as Record<string, unknown>)
      : {};
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((x): x is string => typeof x === 'string') : []
  );
  const params = Object.entries(properties)
    .map(([key, prop]) => `${key}${required.has(key) ? '' : '?'}: ${formatCompactParamType(prop)}`)
    .join(', ');
  const rawDesc = tool.description.replace(/\s+/g, ' ').trim();
  const shortDesc =
    rawDesc.length <= MAX_COMPACT_DESC_CHARS
      ? rawDesc
      : `${rawDesc.slice(0, MAX_COMPACT_DESC_CHARS - 3).trimEnd()}...`;
  const src = tool.source === 'mcp' && tool.serverName ? ` [${tool.serverName}]` : ' [local]';
  return `- ${tool.name}(${params})${src}: ${shortDesc}`;
}

/**
 * Compact prompt-based tool spec for turn_based text chat (llama-omni-server's
 * turn_based mode does not parse native fc_duplex tool schemas).
 */
export function formatTextToolPromptSection(tools: UnifiedTool[]): string {
  if (tools.length === 0) return '';
  return [
    '## Tool Calling (Text Chat)',
    'To call a tool, reply with ONLY: <tool_call>{"name":"TOOL","arguments":{}}</tool_call>',
    'Wait for the tool result before answering. Otherwise answer directly in plain text.',
    'Tools:',
    ...tools.map(formatCompactToolSignature)
  ].join('\n');
}

export function parseTextToolCall(text: string): ParsedTextToolCall | null {
  const match = text.match(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/i);
  if (!match) return null;
  let body = match[1].trim();
  const fenced = body.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) {
    body = fenced[1].trim();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name) return null;
  let args: Record<string, unknown> = {};
  if (obj.arguments && typeof obj.arguments === 'object' && !Array.isArray(obj.arguments)) {
    args = obj.arguments as Record<string, unknown>;
  } else if (typeof obj.arguments === 'string') {
    try {
      const parsedArgs = JSON.parse(obj.arguments) as unknown;
      if (parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
        args = parsedArgs as Record<string, unknown>;
      }
    } catch {
      args = {};
    }
  }
  return { name, arguments: args };
}

export interface TextToolRunResult {
  reply: string;
  usedTools: Array<{ name: string; source: 'builtin' | 'mcp'; serverName?: string }>;
}

export async function runTextChatWithTools(
  initialMessages: Array<{ role: 'user' | 'assistant'; content: string }>,
  options: {
    tools: UnifiedTool[];
    systemPrompt: string;
    answerSystemPrompt?: string;
    runTextTurn: (
      messages: Array<{ role: 'user' | 'assistant'; content: string }>,
      turnOptions: { systemPrompt: string; timeoutMs?: number }
    ) => Promise<string>;
    maxSteps?: number;
    timeoutMs?: number;
  }
): Promise<TextToolRunResult> {
  const toolMap = new Map(options.tools.map((t) => [t.name, t]));
  const maxSteps = options.maxSteps ?? 4;
  const conversation = initialMessages.map((m) => ({ role: m.role, content: m.content }));
  const usedTools: Array<{ name: string; source: 'builtin' | 'mcp'; serverName?: string }> = [];

  for (let step = 0; step < maxSteps; step += 1) {
    const reply = (
      await options.runTextTurn(conversation, {
        systemPrompt: options.systemPrompt,
        timeoutMs: options.timeoutMs ?? 60_000
      })
    ).trim();

    const call = options.tools.length > 0 ? parseTextToolCall(reply) : null;
    if (!call) {
      return { reply, usedTools };
    }

    const tool = toolMap.get(call.name);
    let toolResult: string;
    let toolSucceeded = false;
    if (!tool) {
      const validNames = options.tools.map((t) => t.name).join(', ');
      toolResult = `Error: Unknown tool "${call.name}". Available tools: ${validNames}.`;
    } else if (tool.requireConfirm) {
      return {
        reply: `I need your confirmation before running \`${tool.displayName}\`${tool.serverName ? ` (from \`${tool.serverName}\`)` : ''}. Approval prompts aren't supported in typed chat yet — run it in a live voice call or set \`requireConfirm: false\` in \`data/mcp.json\`.`,
        usedTools
      };
    } else {
      usedTools.push({
        name: tool.name,
        source: tool.source,
        ...(tool.serverName ? { serverName: tool.serverName } : {})
      });
      try {
        toolResult = await tool.execute(call.arguments);
        toolSucceeded = true;
      } catch (err) {
        toolResult = `Tool error: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (toolResult.length > MAX_TEXT_TOOL_RESULT_CHARS) {
        toolResult = `${toolResult.slice(0, MAX_TEXT_TOOL_RESULT_CHARS)}\n...(truncated)`;
      }
    }

    conversation.push({ role: 'assistant', content: reply });
    conversation.push({
      role: 'user',
      content: `[Tool result for ${call.name}]\n${toolResult}\n\nNow answer the user directly and concisely using this tool result.`
    });

    // Skip re-prefilling tool schemas on the answer pass once a tool succeeded.
    if (toolSucceeded && options.answerSystemPrompt) {
      const answer = (
        await options.runTextTurn(conversation, {
          systemPrompt: options.answerSystemPrompt,
          timeoutMs: options.timeoutMs ?? 60_000
        })
      ).trim();
      return { reply: answer, usedTools };
    }
  }

  const finalReply = (
    await options.runTextTurn(conversation, {
      systemPrompt: options.answerSystemPrompt ?? options.systemPrompt,
      timeoutMs: options.timeoutMs ?? 60_000
    })
  ).trim();
  return { reply: finalReply, usedTools };
}
