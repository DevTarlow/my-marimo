import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'marimo-capabilities-test-'));
process.env.MARIMO_DATA_DIR = tmpDir;

const config = await import('./config.js');
const memory = await import('./memory.js');
const skills = await import('./skills.js');
const reminders = await import('./reminders.js');
const tools = await import('./tools.js');
const llm = await import('./llm.js');
const chats = await import('./chats.js');
const reflection = await import('./reflection.js');
const training = await import('./training.js');

before(async () => {
  await memory.ensureDataDir();
});

after(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('SKILL.md frontmatter parsing and load_skill', () => {
  it('parses YAML frontmatter name, description, and body and ignores missing descriptions', () => {
    const parsed = skills.parseSkillMarkdown(
      `---\r\nname: "focus-check"\r\ndescription: 'Short focus reset routine.'\r\n---\r\n\r\n# Focus Check\r\n\r\nTake one breath and pick the top task.\r\n`,
      'fallback-dir'
    );
    assert.deepEqual(parsed, {
      name: 'focus-check',
      description: 'Short focus reset routine.',
      body: '# Focus Check\n\nTake one breath and pick the top task.'
    });

    const missingDesc = skills.parseSkillMarkdown('---\nname: broken\n---\n\nBody', 'broken');
    assert.equal(missingDesc, null);
  });

  it('injects only compact 1-line catalog into system prompt and loads full body on demand', async () => {
    const skillDir = path.join(tmpDir, 'skills', 'quick-standup');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      `---\nname: quick-standup\ndescription: Summarize yesterday, today, and blockers in 3 bullets.\n---\n\n# Quick Standup\n\nRead yesterday's note and list 3 concise bullets.\nSECRET_SKILL_BODY_MARKER\n`,
      'utf8'
    );

    const prompt = await memory.buildSystemPrompt();
    assert.ok(
      prompt.includes('- quick-standup: Summarize yesterday, today, and blockers in 3 bullets.')
    );
    assert.equal(prompt.includes('SECRET_SKILL_BODY_MARKER'), false);

    const loadSkillTool = tools.getBuiltinTools().find((t) => t.name === 'load_skill');
    assert.ok(loadSkillTool, 'load_skill tool should exist');

    const loaded = await loadSkillTool.execute({ name: 'quick-standup' });
    assert.ok(loaded.includes('# Skill: quick-standup'));
    assert.ok(loaded.includes('SECRET_SKILL_BODY_MARKER'));

    const missing = await loadSkillTool.execute({ name: 'nonexistent-skill' });
    assert.ok(missing.includes('Available skills: quick-standup'));
  });

  it('rejects path traversal and symlinks outside data/skills and caps long skill bodies', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'marimo-outside-skill-'));
    try {
      await fs.writeFile(
        path.join(outsideDir, 'SKILL.md'),
        '---\nname: escaped\ndescription: Should never load.\n---\n\nTOP_SECRET\n',
        'utf8'
      );

      const symlinkDir = path.join(tmpDir, 'skills', 'symlinked-dir');
      await fs.symlink(outsideDir, symlinkDir);

      const fileSymlinkDir = path.join(tmpDir, 'skills', 'symlinked-file');
      await fs.mkdir(fileSymlinkDir, { recursive: true });
      await fs.symlink(path.join(outsideDir, 'SKILL.md'), path.join(fileSymlinkDir, 'SKILL.md'));

      assert.equal(await skills.loadSkillByName('../MEMORY.md'), null);
      assert.equal(await skills.loadSkillByName('quick-standup/../../MEMORY.md'), null);
      assert.equal(await skills.loadSkillByName('symlinked-dir'), null);
      assert.equal(await skills.loadSkillByName('symlinked-file'), null);
      assert.equal(await skills.loadSkillByName('escaped'), null);

      const listedNames = (await skills.listSkills()).map((s) => s.name);
      assert.equal(listedNames.includes('escaped'), false);

      const hugeDir = path.join(tmpDir, 'skills', 'huge-skill');
      await fs.mkdir(hugeDir, { recursive: true });
      const longBody = 'A'.repeat(skills.MAX_SKILL_BODY_CHARS + 500);
      await fs.writeFile(
        path.join(hugeDir, 'SKILL.md'),
        `---\nname: huge-skill\ndescription: Oversized skill.\n---\n\n${longBody}\n`,
        'utf8'
      );

      const loadedHuge = await skills.loadSkillByName('huge-skill');
      assert.ok(loadedHuge);
      assert.equal(loadedHuge.truncated, true);
      assert.ok(loadedHuge.body.includes('[Truncated: skill body exceeded'));
      assert.ok(loadedHuge.body.length < longBody.length);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('due reminders, notified-state deduplication, and snooze', () => {
  it('parses @YYYY-MM-DD HH:MM on active items and ignores untagged or completed lines', () => {
    const parsed = reminders.parseScheduledReminders(
      [
        '# Reminders',
        '- [ ] Take dog out @2026-12-08 09:00',
        '- [ ] Send invoice',
        '- [x] Already done @2026-12-08 08:00',
        '- [ ] Invalid date @2026-02-31 25:00'
      ].join('\n')
    );

    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].task, 'Take dog out');
    assert.equal(parsed[0].dueLabel, '2026-12-08 09:00');
  });

  it('deduplicates notifications in reminder-state.json across repeated checks', async () => {
    await fs.rm(reminders.REMINDER_STATE_PATH, { force: true });
    await memory.writeMemoryFile(
      'REMINDERS.md',
      '# Reminders\n\n- [ ] Take dog out @2026-12-08 09:00\n- [ ] Future task @2026-12-08 18:00\n- [ ] Send invoice\n'
    );

    const checkTime = new Date(2026, 11, 8, 9, 5, 0, 0);
    const first = await reminders.checkDueReminders(checkTime);
    assert.equal(first.due.length, 1);
    assert.equal(first.newlyDue.length, 1);
    assert.equal(first.newlyDue[0].task, 'Take dog out');

    const second = await reminders.checkDueReminders(new Date(2026, 11, 8, 9, 6, 0, 0));
    assert.equal(second.due.length, 1);
    assert.equal(second.newlyDue.length, 0);

    const stateRaw = JSON.parse(await fs.readFile(reminders.REMINDER_STATE_PATH, 'utf8')) as {
      notified: Record<string, string>;
    };
    assert.ok(stateRaw.notified['2026-12-08 09:00|take dog out']);
  });

  it('listDueReminders peeks due items without mutating reminder-state.json', async () => {
    await fs.rm(reminders.REMINDER_STATE_PATH, { force: true });
    await memory.writeMemoryFile(
      'REMINDERS.md',
      '# Reminders\n\n- [ ] Water plants @2026-12-08 09:00\n'
    );

    const checkTime = new Date(2026, 11, 8, 9, 5, 0, 0);
    const peeked = await reminders.listDueReminders(checkTime);
    assert.equal(peeked.due.length, 1);
    assert.equal(peeked.due[0].task, 'Water plants');

    await assert.rejects(fs.access(reminders.REMINDER_STATE_PATH));

    const checked = await reminders.checkDueReminders(checkTime);
    assert.equal(checked.newlyDue.length, 1);
  });

  it('snoozeReminder bumps @YYYY-MM-DD HH:MM by 15m and triggers fresh notification when new time arrives', async () => {
    await memory.writeMemoryFile(
      'REMINDERS.md',
      '# Reminders\n\n- [ ] Take dog out @2026-12-08 09:00\n- [ ] Send invoice\n'
    );

    const now = new Date(2026, 11, 8, 9, 2, 0, 0);
    await reminders.checkDueReminders(now);

    const snoozed = await reminders.snoozeReminder('- [ ] Take dog out @2026-12-08 09:00', 15, now);
    assert.equal(snoozed.status, 'snoozed');
    if (snoozed.status === 'snoozed') {
      assert.equal(snoozed.dueLabel, '2026-12-08 09:17');
      assert.equal(snoozed.entry, '- [ ] Take dog out @2026-12-08 09:17');
    }

    const beforeSnoozeEnds = await reminders.checkDueReminders(new Date(2026, 11, 8, 9, 10, 0, 0));
    assert.equal(beforeSnoozeEnds.due.length, 0);
    assert.equal(beforeSnoozeEnds.newlyDue.length, 0);

    const afterSnoozeEnds = await reminders.checkDueReminders(new Date(2026, 11, 8, 9, 17, 0, 0));
    assert.equal(afterSnoozeEnds.due.length, 1);
    assert.equal(afterSnoozeEnds.newlyDue.length, 1);
    assert.equal(afterSnoozeEnds.newlyDue[0].dueLabel, '2026-12-08 09:17');
  });

  it('buildGroundedGreeting highlights due reminders and yesterday note without LLM calls', async () => {
    const now = new Date(2026, 11, 8, 9, 10, 0, 0);
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const yStr = memory.getLocalDateString(yesterday);

    await memory.writeMemoryFile(
      'REMINDERS.md',
      '# Reminders\n\n- [ ] Take dog out @2026-12-08 09:00\n'
    );
    await memory.writeMemoryFile(
      `notes/${yStr}.md`,
      `# Notes for ${yStr}\n\n- [18:10] Wrapped up local MCP setup\n`
    );

    const result = await reminders.buildGroundedGreeting(now);
    assert.equal(result.dueCount, 1);
    assert.equal(result.yesterdayFile, `notes/${yStr}.md`);
    assert.ok(result.greeting?.includes('Reminder due: Take dog out.'));
    assert.ok(result.greeting?.includes(`Yesterday (${yStr}): Wrapped up local MCP setup.`));
  });

  it('serializes concurrent checkDueReminders calls so newlyDue only fires once', async () => {
    await fs.rm(reminders.REMINDER_STATE_PATH, { force: true });
    await memory.writeMemoryFile(
      'REMINDERS.md',
      '# Reminders\n\n- [ ] Concurrent test @2026-12-08 10:00\n'
    );

    const checkTime = new Date(2026, 11, 8, 10, 1, 0, 0);
    const [a, b, c] = await Promise.all([
      reminders.checkDueReminders(checkTime),
      reminders.checkDueReminders(checkTime),
      reminders.checkDueReminders(checkTime)
    ]);

    const totalNewlyDue = a.newlyDue.length + b.newlyDue.length + c.newlyDue.length;
    assert.equal(totalNewlyDue, 1);
    assert.equal(a.due.length, 1);
    assert.equal(b.due.length, 1);
    assert.equal(c.due.length, 1);
  });
});

describe('settings notification sound and volume sanitization', () => {
  it('defaults and clamps reminderAlertsEnabled, muteReminderSound, notificationSound, and notificationVolume', () => {
    const defaults = config.sanitizeSettings({});
    assert.equal(defaults.reminderAlertsEnabled, true);
    assert.equal(defaults.muteReminderSound, false);
    assert.equal(defaults.notificationSound, 'chime');
    assert.equal(defaults.notificationVolume, 70);

    const custom = config.sanitizeSettings({
      reminderAlertsEnabled: false,
      muteReminderSound: true,
      notificationSound: 'bell',
      notificationVolume: 140
    });
    assert.equal(custom.reminderAlertsEnabled, false);
    assert.equal(custom.muteReminderSound, true);
    assert.equal(custom.notificationSound, 'bell');
    assert.equal(custom.notificationVolume, 100);

    const invalid = config.sanitizeSettings({
      reminderAlertsEnabled: 'yes' as unknown as boolean,
      muteReminderSound: 1 as unknown as boolean,
      notificationSound: 'airhorn' as unknown as 'chime',
      notificationVolume: -25
    });
    assert.equal(invalid.reminderAlertsEnabled, true);
    assert.equal(invalid.muteReminderSound, false);
    assert.equal(invalid.notificationSound, 'chime');
    assert.equal(invalid.notificationVolume, 0);
  });

  it('defaults to MiniCPM5-2B, clamps contextLimitTokens, and preserves repetition_penalty and noThinkPrefill', () => {
    const defaults = config.sanitizeSettings({});
    assert.equal(defaults.model, 'MiniCPM5-2B');
    assert.equal(defaults.contextLimitTokens, 8192);
    assert.equal(defaults.noThinkPrefill, false);

    const clampedLow = config.sanitizeSettings({ contextLimitTokens: 512 });
    assert.equal(clampedLow.contextLimitTokens, config.MIN_CONTEXT_LIMIT_TOKENS);

    const clampedHigh = config.sanitizeSettings({ contextLimitTokens: 999999 });
    assert.equal(clampedHigh.contextLimitTokens, config.MAX_CONTEXT_LIMIT_TOKENS);

    const custom = config.sanitizeSettings({
      contextLimitTokens: 32768,
      noThinkPrefill: true,
      samplingOverrides: { repetition_penalty: 1.05 }
    });
    assert.equal(custom.contextLimitTokens, 32768);
    assert.equal(custom.noThinkPrefill, true);
    assert.equal(custom.useCustomSampling, true);
    assert.equal(custom.samplingOverrides.repetition_penalty, 1.05);
  });

  it('sanitizes growthFeedbackMode and reflectionDetail', () => {
    const defaults = config.sanitizeSettings({});
    assert.equal(defaults.growthFeedbackMode, 'review');
    assert.equal(defaults.reflectionDetail, 'concise');

    const custom = config.sanitizeSettings({
      growthFeedbackMode: 'auto-summary',
      reflectionDetail: 'detailed',
      alwaysOnTop: true,
      devFineTuneCapture: true,
      activeLoraAdapter: 'my-marimo-lora.gguf'
    });
    assert.equal(custom.growthFeedbackMode, 'auto-summary');
    assert.equal(custom.reflectionDetail, 'detailed');
    assert.equal(custom.alwaysOnTop, true);
    assert.equal(custom.devFineTuneCapture, true);
    assert.equal(custom.activeLoraAdapter, 'my-marimo-lora.gguf');

    const invalid = config.sanitizeSettings({
      growthFeedbackMode: 'bogus' as unknown as 'review',
      reflectionDetail: 'mega' as unknown as 'concise'
    });
    assert.equal(invalid.growthFeedbackMode, 'review');
    assert.equal(invalid.reflectionDetail, 'concise');
  });
});

describe('context budget history trimming', () => {
  it('trims oldest turns beyond budget while always preserving the latest message', () => {
    const messages = [
      { role: 'user', content: 'A'.repeat(400) },
      { role: 'assistant', content: 'B'.repeat(400) },
      { role: 'user', content: 'C'.repeat(400) },
      { role: 'assistant', content: 'D'.repeat(400) },
      { role: 'user', content: 'Latest question' }
    ];

    const result = llm.trimMessagesToContextBudget(messages, {
      contextLimitTokens: 1000,
      systemPromptTokens: 250,
      toolsTokens: 150,
      reservedOutputTokens: 450
    });

    // Remaining budget = 150 tokens -> Latest question (10 tok) + D (106 tok) = 116 <= 150,
    // and D (leading assistant turn) is dropped so MiniCPM5 history starts on a user turn.
    assert.equal(result.trimmedCount, 4);
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0].content, 'Latest question');

    // With enough budget for a complete user -> assistant -> user tail, all three stay.
    const wider = llm.trimMessagesToContextBudget(messages, {
      contextLimitTokens: 1200,
      systemPromptTokens: 250,
      toolsTokens: 150,
      reservedOutputTokens: 450
    });
    assert.equal(wider.trimmedCount, 2);
    assert.equal(wider.messages.length, 3);
    assert.equal(wider.messages[0].role, 'user');
    assert.equal(wider.messages[0].content, 'C'.repeat(400));
    assert.equal(wider.messages[2].content, 'Latest question');
  });

  it('always keeps the latest message even if it exceeds remaining budget alone', () => {
    const messages = [
      { role: 'user', content: 'Earlier turn' },
      { role: 'user', content: 'X'.repeat(5000) }
    ];

    const result = llm.trimMessagesToContextBudget(messages, {
      contextLimitTokens: 1000,
      systemPromptTokens: 500,
      reservedOutputTokens: 400
    });

    assert.equal(result.trimmedCount, 1);
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0].content, 'X'.repeat(5000));
  });
});

describe('MCP tool ordering, collision handling, and routing prompt section', () => {
  it('places active MCP tools before built-ins, preserves built-in names on collision, and prefixes OpenAI descriptions', async () => {
    const mockMcpManager = {
      getStatuses: () => [
        {
          id: 'lichen-mcp',
          name: 'lichen-mcp',
          enabled: true,
          requireConfirm: false,
          transport: 'stdio' as const,
          connected: true,
          instructions: 'Read and edit Lichen dashboard.\nUse add_note to write.',
          tools: [
            {
              name: 'search_notes',
              description: 'Search Lichen notes by keyword.',
              inputSchema: { type: 'object', properties: { keyword: { type: 'string' } } },
              enabled: true,
              requireConfirm: false
            },
            {
              name: 'add_note',
              description: 'Add a new Lichen note from plain text.',
              inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
              enabled: true,
              requireConfirm: false
            },
            {
              name: 'disabled_tool',
              description: 'Should not appear.',
              inputSchema: { type: 'object', properties: {} },
              enabled: false,
              requireConfirm: false
            }
          ]
        }
      ],
      callTool: async () => 'ok'
    };

    const mcpConfig = config.DEFAULT_MCP_CONFIG;
    const activeTools = tools.getActiveTools(mockMcpManager, mcpConfig);
    const names = activeTools.map((t) => t.name);

    assert.equal(names[0], 'lichen-mcp__search_notes');
    assert.equal(names[1], 'add_note');
    assert.equal(names.includes('disabled_tool'), false);
    assert.ok(names.indexOf('add_note') < names.indexOf('jot_note'));
    assert.ok(names.includes('search_notes'));

    const openAi = tools.toOpenAiTools(activeTools);
    const addNoteOpenAi = openAi.find((t) => t.function.name === 'add_note');
    assert.equal(
      addNoteOpenAi?.function.description,
      '[MCP: lichen-mcp] Add a new Lichen note from plain text.'
    );
    const jotNoteOpenAi = openAi.find((t) => t.function.name === 'jot_note');
    assert.ok(jotNoteOpenAi?.function.description.includes('Local Marimo memory only'));

    const routingSection = tools.formatMcpRoutingSection(activeTools, mockMcpManager.getStatuses());
    assert.ok(routingSection.includes('## Tool Routing & Connected MCP Servers'));
    assert.ok(routingSection.includes('`lichen-mcp` (tools: `lichen-mcp__search_notes`, `add_note`):'));
    assert.ok(routingSection.includes('Read and edit Lichen dashboard. Use add_note to write.'));

    const promptWithMcp = await memory.buildSystemPrompt({ mcpSection: routingSection });
    assert.ok(promptWithMcp.includes('## Tool Routing & Connected MCP Servers'));
  });

  it('omits routing section when no MCP tools are active and caps long MCP server instructions', () => {
    const builtinsOnly = tools.getBuiltinTools();
    assert.equal(tools.formatMcpRoutingSection(builtinsOnly, []), '');

    const longInstructions = 'X'.repeat(tools.MAX_MCP_INSTRUCTIONS_CHARS + 120);
    const mockMcpManager = {
      getStatuses: () => [
        {
          id: 'verbose',
          name: 'verbose-server',
          enabled: true,
          requireConfirm: true,
          transport: 'stdio' as const,
          connected: true,
          instructions: longInstructions,
          tools: [
            {
              name: 'ping',
              description: 'Ping.',
              inputSchema: { type: 'object', properties: {} },
              enabled: true,
              requireConfirm: true
            }
          ]
        }
      ],
      callTool: async () => 'pong'
    };

    const activeTools = tools.getActiveTools(mockMcpManager, config.DEFAULT_MCP_CONFIG);
    const section = tools.formatMcpRoutingSection(activeTools, mockMcpManager.getStatuses());
    assert.ok(section.includes('`verbose-server` (tools: `ping`):'));
    assert.ok(section.includes('...'));
    assert.equal(section.includes(longInstructions), false);
  });
});

describe('persistent chat threads, VOICE.md, and reflection helpers', () => {
  it('saves, lists, searches, and deletes chat threads under data/chats/', async () => {
    const saved = await chats.saveChat({
      id: 'thread-alpha',
      messages: [
        { id: 'm1', role: 'user', content: 'Let us design a calm moss desktop jar.' },
        { id: 'm2', role: 'assistant', content: 'A small glass jar on the corner sounds peaceful.' }
      ]
    });
    assert.equal(saved.id, 'thread-alpha');
    assert.equal(saved.title, 'Let us design a calm moss desktop jar.');

    const listed = await chats.listChats();
    assert.ok(listed.some((c) => c.id === 'thread-alpha' && c.messageCount === 2));

    const searchTool = tools.getBuiltinTools().find((t) => t.name === 'search_notes');
    assert.ok(searchTool);
    const searchOut = await searchTool.execute({ query: 'glass jar' });
    assert.ok(searchOut.includes('chat/thread-alpha'));

    const deleted = await chats.deleteChat('thread-alpha');
    assert.equal(deleted, true);
    assert.equal(await chats.getChat('thread-alpha'), null);
  });

  it('writes VOICE.md cues via jot_note, injects them into system prompt, and removes them cleanly', async () => {
    await memory.writeMemoryFile('VOICE.md', memory.DEFAULT_VOICE_MD);
    const baselinePrompt = await memory.buildSystemPrompt();
    assert.equal(baselinePrompt.includes('## How We Talk (VOICE.md)'), false);

    const jotTool = tools.getBuiltinTools().find((t) => t.name === 'jot_note');
    assert.ok(jotTool);
    const out = await jotTool.execute({
      text: 'Keep debugging answers direct without long intros.',
      target: 'voice'
    });
    assert.ok(out.includes('Saved style preference to VOICE.md'));

    const updatedPrompt = await memory.buildSystemPrompt();
    assert.ok(updatedPrompt.includes('## How We Talk (VOICE.md)'));
    assert.ok(updatedPrompt.includes('Keep debugging answers direct without long intros.'));

    const removeTool = tools.getBuiltinTools().find((t) => t.name === 'remove_memory');
    assert.ok(removeTool);
    const rmOut = await removeTool.execute({ query: 'debugging answers direct', target: 'voice' });
    assert.ok(rmOut.includes('Removed style preference from VOICE.md'));
  });

  it('parses fenced JSON or bullet fallbacks and applies/undoes deduplicated reflection updates', async () => {
    const parsedJson = reflection.parseReflectionResponse(
      '```json\n{"dailySummary":["Built phase 2"],"memoryFacts":["Uses MiniCPM5-2B"],"voiceCues":["Prefers concise prose"]}\n```'
    );
    assert.deepEqual(parsedJson, {
      dailySummary: ['Built phase 2'],
      memoryFacts: ['Uses MiniCPM5-2B'],
      voiceCues: ['Prefers concise prose']
    });

    const parsedFallback = reflection.parseReflectionResponse('- First bullet\n- Second bullet');
    assert.deepEqual(parsedFallback.dailySummary, ['First bullet', 'Second bullet']);

    await memory.writeMemoryFile('MEMORY.md', memory.DEFAULT_MEMORY_MD);
    await memory.writeMemoryFile('VOICE.md', memory.DEFAULT_VOICE_MD);

    const applied = await reflection.applyReflectionSelections({
      memoryFacts: ['Uses MiniCPM5-2B', 'Uses MiniCPM5-2B'],
      voiceCues: ['Prefers concise prose']
    });
    assert.deepEqual(applied.appliedMemoryFacts, ['Uses MiniCPM5-2B']);
    assert.deepEqual(applied.appliedVoiceCues, ['Prefers concise prose']);
    assert.ok((await memory.readMemoryFile('MEMORY.md')).includes('- Uses MiniCPM5-2B'));
    assert.ok((await memory.readMemoryFile('VOICE.md')).includes('- Prefers concise prose'));

    await reflection.undoReflectionSnapshot({
      previousMemoryContent: applied.previousMemoryContent,
      previousVoiceContent: applied.previousVoiceContent
    });
    assert.equal(await memory.readMemoryFile('MEMORY.md'), memory.DEFAULT_MEMORY_MD);
    assert.equal(await memory.readMemoryFile('VOICE.md'), memory.DEFAULT_VOICE_MD);
  });

  it('computes companion milestone stats from local notes, chats, memory, and voice files', async () => {
    await memory.appendPinnedMemory('Prefers local-first tools');
    await memory.appendDailyNote('Checked companion milestones');

    const stats = await memory.getCompanionStats();
    assert.ok(stats.totalNotes >= 1);
    assert.ok(stats.memoryFactsCount >= 1);
    assert.ok(stats.daysActive >= 1);
  });
});

describe('reflection timeout and abort handling', () => {
  it('times out a hanging endpoint promptly with a retryable message', async () => {
    const hangingServer = http.createServer(() => {
      // Intentionally never respond to simulate a stalled model server.
    });
    await new Promise<void>((resolve) => hangingServer.listen(0, '127.0.0.1', resolve));
    const address = hangingServer.address();
    assert.ok(address && typeof address === 'object');

    const previousTimeout = process.env.MARIMO_REFLECTION_TIMEOUT_MS;
    process.env.MARIMO_REFLECTION_TIMEOUT_MS = '150';
    try {
      const settings = config.sanitizeSettings({
        endpoint: `http://127.0.0.1:${address.port}/v1`
      });
      const startedAt = Date.now();
      await assert.rejects(
        reflection.generateReflection([{ role: 'user', content: 'hello' }], settings),
        (err: unknown) => {
          assert.ok(err instanceof reflection.ReflectionTimeoutError);
          assert.match(err.message, /timed out/i);
          assert.match(err.message, /try again/i);
          return true;
        }
      );
      assert.ok(Date.now() - startedAt < 2000);
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.MARIMO_REFLECTION_TIMEOUT_MS;
      } else {
        process.env.MARIMO_REFLECTION_TIMEOUT_MS = previousTimeout;
      }
      hangingServer.closeAllConnections();
      await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
    }
  });

  it('propagates an external abort signal to the reflection fetch', async () => {
    const hangingServer = http.createServer(() => {
      // Intentionally never respond.
    });
    await new Promise<void>((resolve) => hangingServer.listen(0, '127.0.0.1', resolve));
    const address = hangingServer.address();
    assert.ok(address && typeof address === 'object');

    const controller = new AbortController();
    try {
      const settings = config.sanitizeSettings({
        endpoint: `http://127.0.0.1:${address.port}/v1`
      });
      const pending = reflection.generateReflection(
        [{ role: 'user', content: 'hello' }],
        settings,
        controller.signal
      );
      setTimeout(() => controller.abort(), 50);
      await assert.rejects(pending, /cancelled/i);
    } finally {
      hangingServer.closeAllConnections();
      await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
    }
  });
});

describe('fine-tune dataset capture, secret scrubbing, and GGUF adapter listing', () => {
  it('records SFT/DPO examples with secret scrubbing, exports OpenBMB JSONL, and lists .gguf adapters', async () => {
    await training.clearTrainingLogs();

    const sft = await training.recordSftExample([
      { role: 'user', content: 'My test key is sk-1234567890abcdef1234567890' },
      { role: 'assistant', content: 'Got it, keeping things local.' }
    ]);
    assert.equal(sft.messages[0].role, 'system');
    assert.ok(sft.messages[1].content.includes('sk-[REDACTED]'));
    assert.equal(sft.messages[1].content.includes('1234567890abcdef'), false);

    await training.recordDpoExample({
      messages: [{ role: 'user', content: 'How should we debug this?' }],
      chosen: 'Start by checking the server log.',
      rejected: 'Certainly! I would be happy to assist you with debugging today!'
    });

    await fs.mkdir(training.ADAPTERS_DIR, { recursive: true });
    await fs.writeFile(path.join(training.ADAPTERS_DIR, 'moss-v1.gguf'), 'stub', 'utf8');
    await fs.writeFile(path.join(training.ADAPTERS_DIR, 'README.txt'), 'ignore', 'utf8');

    const stats = await training.getTrainingStats();
    assert.equal(stats.sftCount, 1);
    assert.equal(stats.dpoCount, 1);
    assert.deepEqual(stats.adapters, ['moss-v1.gguf']);

    const sftExport = await training.exportTrainingJsonl('sft');
    const parsedSft = JSON.parse(sftExport.trim()) as { messages: unknown[]; id?: unknown };
    assert.ok(Array.isArray(parsedSft.messages));
    assert.equal(parsedSft.id, undefined);

    const dpoExport = await training.exportTrainingJsonl('dpo');
    const parsedDpo = JSON.parse(dpoExport.trim()) as {
      messages: unknown[];
      chosen: string;
      rejected: string;
    };
    assert.equal(parsedDpo.chosen, 'Start by checking the server log.');

    await training.clearTrainingLogs();
    const afterClear = await training.getTrainingStats();
    assert.equal(afterClear.sftCount, 0);
    assert.equal(afterClear.dpoCount, 0);
  });

  it('lints style leaks, strips <think> tags, and validates SFT/DPO datasets', async () => {
    await training.clearTrainingLogs();

    assert.equal(
      training.stripThinkingTags('<think>internal plan</think>\nQuiet night on the desk.'),
      'Quiet night on the desk.'
    );

    assert.deepEqual(
      training.lintTrainingReply(
        "Great question! I'm just a moss ball — how can I help you tonight?"
      ),
      ['em-dash', 'filler-opener', 'support-closer', 'literal-persona-disclaimer']
    );
    assert.deepEqual(training.lintTrainingReply('Quiet night on the desk.'), []);

    await training.recordSftExample([
      { role: 'user', content: 'Hey Marimo' },
      { role: 'assistant', content: 'Evening — good to see you.' }
    ]);
    await training.recordSftExample([
      { role: 'user', content: 'Hey Marimo' },
      { role: 'assistant', content: 'Evening.' }
    ]);
    await training.recordDpoExample({
      messages: [{ role: 'user', content: 'Checklist?' }],
      chosen: '1. First step: check the logs.',
      rejected: '1. First step — check the logs.'
    });

    const report = await training.validateTrainingDatasets();
    assert.equal(report.sftCount, 2);
    assert.equal(report.dpoCount, 1);
    assert.ok(report.issues.some((i) => i.dataset === 'sft' && i.kind === 'lint'));
    assert.ok(report.issues.some((i) => i.dataset === 'sft' && i.kind === 'duplicate-prompt'));
    assert.equal(
      report.issues.some((i) => i.dataset === 'dpo'),
      false
    );

    await training.clearTrainingLogs();
  });
});

describe('MiniCPM5 inference fixes, per-request LoRA routing, and warmup', () => {
  it('estimates CJK tokens higher than Latin chars and drops orphaned leading assistant turns', () => {
    const latinTokens = llm.estimateTextTokens('hello world test');
    const cjkTokens = llm.estimateTextTokens('你好世界测试一下');
    assert.equal(latinTokens, Math.ceil('hello world test'.length / 4));
    assert.equal(cjkTokens, 8);

    const mixedTokens = llm.estimateTextTokens('你好abcd');
    assert.equal(mixedTokens, 3);

    const trimmed = llm.trimMessagesToContextBudget(
      [
        { role: 'user', content: 'first user turn very long '.repeat(40) },
        { role: 'assistant', content: 'second assistant reply' },
        { role: 'user', content: 'third user turn' },
        { role: 'assistant', content: 'fourth assistant reply' },
        { role: 'user', content: 'latest question' }
      ],
      {
        contextLimitTokens: 2048,
        systemPromptTokens: 1500,
        reservedOutputTokens: 512
      }
    );
    assert.ok(trimmed.messages.length >= 1);
    assert.equal(trimmed.messages[0].role, 'user');
    assert.equal(trimmed.messages[trimmed.messages.length - 1].content, 'latest question');
  });

  it('strips blank lines immediately after closing </think> tags across chunk boundaries', () => {
    const parser = new llm.ThinkStreamParser();
    const events = [
      ...parser.push('<thi'),
      ...parser.push('nk>checking state</thi'),
      ...parser.push('nk>\n\nQuiet desk tonight.')
    ];
    events.push(...parser.flush());

    const thinking = events
      .filter((e) => e.type === 'thinking')
      .map((e) => e.text)
      .join('');
    const tokens = events
      .filter((e) => e.type === 'token')
      .map((e) => e.text)
      .join('');
    assert.equal(thinking, 'checking state');
    assert.equal(tokens, 'Quiet desk tonight.');
  });

  it('resolves per-request lora arrays on llama-server and skips unsupported endpoints', async () => {
    llm.clearLlmRuntimeCaches();

    const llamaMock = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/lora-adapters') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            { id: 0, path: '/data/adapters/moss-v1.gguf', scale: 0 },
            { id: 1, path: '/data/adapters/calm-v2.gguf', scale: 0 }
          ])
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const plainMock = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => llamaMock.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => plainMock.listen(0, '127.0.0.1', resolve));

    try {
      const llamaAddr = llamaMock.address() as { port: number };
      const plainAddr = plainMock.address() as { port: number };
      const llamaEndpoint = `http://127.0.0.1:${llamaAddr.port}/v1`;
      const plainEndpoint = `http://127.0.0.1:${plainAddr.port}/v1`;

      assert.deepEqual(await llm.resolveLlamaLoraField(llamaEndpoint, 'calm-v2.gguf'), [
        { id: 1, scale: 1.0 }
      ]);
      assert.deepEqual(await llm.resolveLlamaLoraField(llamaEndpoint, ''), []);
      assert.deepEqual(
        await llm.resolveLlamaLoraField(llamaEndpoint, 'calm-v2.gguf', { disableAdapter: true }),
        []
      );
      assert.equal(await llm.resolveLlamaLoraField(plainEndpoint, 'calm-v2.gguf'), undefined);
    } finally {
      await new Promise<void>((resolve) => llamaMock.close(() => resolve()));
      await new Promise<void>((resolve) => plainMock.close(() => resolve()));
      llm.clearLlmRuntimeCaches();
    }
  });

  it('sends lora: [] during reflection when llama-server has adapters pre-loaded', async () => {
    llm.clearLlmRuntimeCaches();
    let capturedLora: unknown = 'missing';

    const mockServer = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/lora-adapters') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{ id: 0, path: '/data/adapters/moss-v1.gguf', scale: 1 }]));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        let body = '';
        for await (const chunk of req) body += chunk;
        const parsed = JSON.parse(body) as { lora?: unknown };
        capturedLora = parsed.lora;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    dailySummary: ['Tested per-request LoRA bypass.'],
                    memoryFacts: [],
                    voiceCues: []
                  })
                }
              }
            ]
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    try {
      const addr = mockServer.address() as { port: number };
      const settings = config.sanitizeSettings({
        endpoint: `http://127.0.0.1:${addr.port}/v1`,
        model: 'MiniCPM5-2B',
        activeLoraAdapter: 'moss-v1.gguf',
        growthFeedbackMode: 'review'
      });

      const outcome = await reflection.generateReflection(
        [{ role: 'user', content: 'Let us verify LoRA bypass.' }],
        settings
      );
      assert.deepEqual(capturedLora, []);
      assert.deepEqual(outcome.dailySummary, ['Tested per-request LoRA bypass.']);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      llm.clearLlmRuntimeCaches();
    }
  });

  it('warms up llama-server via /completion with cooldown and falls back to OpenAI-compat', async () => {
    llm.clearLlmRuntimeCaches();
    let llamaHits = 0;
    let oaHits = 0;

    const llamaServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/completion') {
        llamaHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ content: ' ' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const oaServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        oaHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'hi' } }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => llamaServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => oaServer.listen(0, '127.0.0.1', resolve));

    try {
      const llamaPort = (llamaServer.address() as { port: number }).port;
      const oaPort = (oaServer.address() as { port: number }).port;

      const llamaSettings = config.sanitizeSettings({
        endpoint: `http://127.0.0.1:${llamaPort}/v1`
      });
      const first = await llm.warmupLlm(llamaSettings);
      const second = await llm.warmupLlm(llamaSettings);
      assert.equal(first.ok, true);
      assert.equal(first.warmed, true);
      assert.equal(first.backend, 'llama-server');
      assert.equal(second.skipped, true);
      assert.equal(llamaHits, 1);

      const oaSettings = config.sanitizeSettings({
        endpoint: `http://127.0.0.1:${oaPort}/v1`
      });
      const oaResult = await llm.warmupLlm(oaSettings);
      assert.equal(oaResult.ok, true);
      assert.equal(oaResult.warmed, true);
      assert.equal(oaResult.backend, 'openai-compat');
      assert.equal(oaHits, 1);
    } finally {
      await new Promise<void>((resolve) => llamaServer.close(() => resolve()));
      await new Promise<void>((resolve) => oaServer.close(() => resolve()));
      llm.clearLlmRuntimeCaches();
    }
  });
});
