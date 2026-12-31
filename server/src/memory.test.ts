import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'marimo-memory-test-'));
process.env.MARIMO_DATA_DIR = tmpDir;

const memory = await import('./memory.js');
const tools = await import('./tools.js');

const remindersPath = path.join(tmpDir, 'REMINDERS.md');

before(async () => {
  await memory.ensureDataDir();
});

after(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('setReminderCompleted ambiguity handling', () => {
  it('returns ambiguous with matching items and makes zero writes when multiple active reminders match', async () => {
    const initial = '# Reminders\n\n- [ ] Call dentist\n- [ ] Call bank\n';
    await memory.writeMemoryFile('REMINDERS.md', initial);
    const beforeStat = await fs.stat(remindersPath);

    const result = await memory.setReminderCompleted('call', true);

    assert.equal(result.status, 'ambiguous');
    assert.equal(result.file, 'REMINDERS.md');
    assert.deepEqual(result.matches, ['- [ ] Call dentist', '- [ ] Call bank']);

    const afterContent = await fs.readFile(remindersPath, 'utf8');
    const afterStat = await fs.stat(remindersPath);
    assert.equal(afterContent, initial);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  });

  it('still returns ambiguous for multiple active matches even if a completed exact match exists', async () => {
    const initial = '# Reminders\n\n- [x] Call\n- [ ] Call dentist\n- [ ] Call bank\n';
    await memory.writeMemoryFile('REMINDERS.md', initial);

    const result = await memory.setReminderCompleted('call', true);

    assert.equal(result.status, 'ambiguous');
    assert.deepEqual(result.matches, ['- [ ] Call dentist', '- [ ] Call bank']);

    const afterContent = await fs.readFile(remindersPath, 'utf8');
    assert.equal(afterContent, initial);
  });

  it('completes the single remaining active reminder when another match is already done', async () => {
    const initial = '# Reminders\n\n- [x] Call dentist\n- [ ] Call bank\n';
    await memory.writeMemoryFile('REMINDERS.md', initial);

    const result = await memory.setReminderCompleted('call', true);

    assert.equal(result.status, 'updated');
    assert.equal(result.entry, '- [x] Call bank');

    const afterContent = await fs.readFile(remindersPath, 'utf8');
    assert.equal(afterContent, '# Reminders\n\n- [x] Call dentist\n- [x] Call bank\n');
  });

  it('complete_reminder tool returns ambiguous notice and makes zero writes', async () => {
    const initial = '# Reminders\n\n- [ ] Call dentist\n- [ ] Call bank\n';
    await memory.writeMemoryFile('REMINDERS.md', initial);

    const completeTool = tools.getBuiltinTools().find((t) => t.name === 'complete_reminder');
    assert.ok(completeTool, 'complete_reminder tool should exist');

    const output = await completeTool.execute({ query: 'call' });

    assert.ok(output.startsWith(tools.AMBIGUOUS_REMINDER_PREFIX));
    assert.ok(output.includes('- [ ] Call dentist'));
    assert.ok(output.includes('- [ ] Call bank'));
    assert.equal(await fs.readFile(remindersPath, 'utf8'), initial);
  });
});

describe('clearCompletedReminders', () => {
  it('removes - [x] and - [X] lines while preserving active reminders', async () => {
    const initial =
      '# Reminders\n\n- [x] Call dentist\n- [ ] Call bank\n- [X] Buy groceries\n';
    await memory.writeMemoryFile('REMINDERS.md', initial);

    const result = await memory.clearCompletedReminders();

    assert.equal(result.removedCount, 2);
    assert.equal(result.content, '# Reminders\n\n- [ ] Call bank\n');
    assert.equal(await fs.readFile(remindersPath, 'utf8'), '# Reminders\n\n- [ ] Call bank\n');
  });

  it('makes zero writes when there are no completed reminders', async () => {
    const initial = '# Reminders\n\n- [ ] Call bank\n';
    await memory.writeMemoryFile('REMINDERS.md', initial);
    const beforeStat = await fs.stat(remindersPath);

    const result = await memory.clearCompletedReminders();

    assert.equal(result.removedCount, 0);
    assert.equal(result.content, initial);
    const afterStat = await fs.stat(remindersPath);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  });
});

describe('restoreDefaultSoul', () => {
  it('restores SOUL.md to DEFAULT_SOUL_MD after customization', async () => {
    const soulPath = path.join(tmpDir, 'SOUL.md');
    await memory.writeMemoryFile('SOUL.md', '# Custom Soul\n\nBe a pirate.\n');
    assert.equal(memory.isDefaultSoulContent(await fs.readFile(soulPath, 'utf8')), false);

    const result = await memory.restoreDefaultSoul();

    assert.equal(result.file, 'SOUL.md');
    assert.equal(result.content, memory.DEFAULT_SOUL_MD);
    assert.equal(await fs.readFile(soulPath, 'utf8'), memory.DEFAULT_SOUL_MD);
    assert.equal(memory.isDefaultSoulContent(result.content), true);
  });
});

describe('estimateCorePromptTokens', () => {
  it('keeps the shipped SOUL.md and MEMORY.md pair quiet against the 8192-token budget', async () => {
    await memory.writeMemoryFile('SOUL.md', memory.DEFAULT_SOUL_MD);
    await memory.writeMemoryFile('MEMORY.md', memory.DEFAULT_MEMORY_MD);

    const tokens = await memory.estimateCorePromptTokens();

    assert.ok(tokens > 0);
    assert.ok(tokens < 8192 * 0.2, `expected a small pair, got ${tokens} tokens`);
  });

  it('grows with MEMORY.md so a large pinned file crosses the warning share', async () => {
    await memory.writeMemoryFile('SOUL.md', memory.DEFAULT_SOUL_MD);
    await memory.writeMemoryFile(
      'MEMORY.md',
      `# Pinned Memory\n\n${'- A remembered fact that fills a whole line on its own.\n'.repeat(250)}`
    );

    const tokens = await memory.estimateCorePromptTokens();

    assert.ok(tokens >= 8192 * 0.2, `expected a loud pair, got ${tokens} tokens`);
  });

  it('ignores surrounding whitespace so an untouched file reads as empty', async () => {
    await memory.writeMemoryFile('SOUL.md', '   \n\n');
    await memory.writeMemoryFile('MEMORY.md', '');

    assert.equal(await memory.estimateCorePromptTokens(), 0);
  });
});

describe('buildOmniSystemPrompt language directive', () => {
  it('prepends English by default, Chinese when set to zh, and auto-match for auto', async () => {
    const en = await memory.buildOmniSystemPrompt({ modality: 'audio' });
    assert.match(en, /^## Language\nAlways understand and reply strictly in English/);

    const zh = await memory.buildOmniSystemPrompt({ modality: 'audio', language: 'zh' });
    assert.match(zh, /^## Language\n请始终使用自然、简洁的简体中文/);

    const auto = await memory.buildOmniSystemPrompt({ modality: 'audio', language: 'auto' });
    assert.match(auto, /^## Language\nMatch the language the user speaks or writes in/);
  });

  it('uses a compact prompt for live voice calls even when SOUL.md is large', async () => {
    await memory.writeMemoryFile('SOUL.md', 'Very long persona text.\n'.repeat(200));
    const live = await memory.buildOmniSystemPrompt({ modality: 'omni', fcEnabled: false, language: 'en' });
    assert.ok(live.length < 1500, `expected compact live prompt, got ${live.length} chars`);
    assert.match(live, /^## Language\nAlways understand and reply strictly in English/);

    const liveFc = await memory.buildOmniSystemPrompt({
      modality: 'omni',
      fcEnabled: true,
      language: 'en',
      mcpSection: '## MCP Routing\n- `demo` (tools: `ping`)'
    });
    assert.ok(liveFc.length < 1600, `expected compact FC live prompt, got ${liveFc.length} chars`);
    assert.match(liveFc, /Tools are enabled for this call/);
    assert.match(liveFc, /Never call take_photo unless the user explicitly asks/);
    assert.match(liveFc, /## MCP Routing/);
  });
});

describe('list_notes, snooze_reminder, and take_photo tools', () => {
  it('lists core files and recent daily notes newest-first with limit', async () => {
    await memory.writeMemoryFile('notes/2026-12-27.md', '# Day 27\n');
    await memory.writeMemoryFile('notes/2026-12-28.md', '# Day 28\n');
    await memory.writeMemoryFile('notes/2026-12-29.md', '# Day 29\n');

    const listTool = tools.getBuiltinTools().find((t) => t.name === 'list_notes');
    assert.ok(listTool, 'list_notes tool should exist');

    const out = await listTool.execute({ limit: 2, includeCore: true });
    assert.match(out, /SOUL\.md/);
    assert.match(out, /notes\/2026-12-29\.md/);
    assert.match(out, /notes\/2026-12-28\.md/);
    assert.doesNotMatch(out, /notes\/2026-12-27\.md/);
    assert.match(out, /1 older daily notes/);
  });

  it('snoozes a unique active reminder and refuses ambiguous matches', async () => {
    const initial = '# Reminders\n\n- [ ] Stretch break\n- [ ] Buy tea\n- [ ] Buy coffee\n';
    await memory.writeMemoryFile('REMINDERS.md', initial);

    const snoozeTool = tools.getBuiltinTools().find((t) => t.name === 'snooze_reminder');
    assert.ok(snoozeTool, 'snooze_reminder tool should exist');

    const ambig = await snoozeTool.execute({ query: 'buy', minutes: 30 });
    assert.ok(ambig.startsWith(tools.AMBIGUOUS_REMINDER_PREFIX));
    assert.equal(await fs.readFile(remindersPath, 'utf8'), initial);

    const ok = await snoozeTool.execute({ query: 'stretch', minutes: 20 });
    assert.match(ok, /^Snoozed reminder in REMINDERS\.md to @\d{4}-\d{2}-\d{2} \d{2}:\d{2}:/);
    const updated = await fs.readFile(remindersPath, 'utf8');
    assert.match(updated, /- \[ \] Stretch break @\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  });

  it('handles take_photo when no stream is active and when capturePhoto succeeds', async () => {
    const withoutStream = tools.getBuiltinTools().find((t) => t.name === 'take_photo');
    assert.ok(withoutStream, 'take_photo tool should exist');
    assert.equal(withoutStream.requireConfirm, false);
    assert.match(withoutStream.description, /ONLY when the user explicitly asks/);
    const unavailable = await withoutStream.execute({ label: 'desk' });
    assert.match(unavailable, /No active camera or screen stream/);

    const withStream = tools
      .getBuiltinTools({
        capturePhoto: async (opts) => ({
          file: `photos/mock-${opts.label}.jpg`,
          bytes: 4096,
          noteFile: 'notes/2026-12-29.md',
          source: 'fresh'
        })
      })
      .find((t) => t.name === 'take_photo');
    assert.ok(withStream);
    const saved = await withStream.execute({ label: 'desk' });
    assert.equal(saved, 'Saved photo to data/photos/mock-desk.jpg (4 KB, fresh frame) and logged it in notes/2026-12-29.md.');
  });
});
