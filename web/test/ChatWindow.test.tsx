import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ChatWindow,
  CORE_PROMPT_WARN_SHARE,
  getCopyButtonClassName,
  getCorePromptLoadLevel,
  groupToolCalls,
  type ToolCallCardItem,
  type UiMessage
} from '../src/components/ChatWindow';
import { MarimoOrb } from '../src/components/MarimoOrb';
import { getTimeOfDayMood, MiniJarView } from '../src/components/MiniJarView';

const noop = () => {};
const noopAsync = async () => {};

function renderChatWindow(messages: UiMessage[], corePromptTokens?: number): string {
  return renderToStaticMarkup(
    <ChatWindow
      messages={messages}
      isStreaming={false}
      isWrappingUp={false}
      chatNotice={null}
      greeting={null}
      dueReminders={[]}
      notificationPermission="default"
      estimatedContextTokens={450}
      contextLimitTokens={8192}
      corePromptTokens={corePromptTokens}
      llmStatus={{
        connected: true,
        endpoint: 'http://127.0.0.1:8080/v1',
        model: 'MiniCPM5-2B',
        models: ['MiniCPM5-2B']
      }}
      checkingConnection={false}
      attachedFile={null}
      onAttachFile={noop}
      onSendMessage={noop}
      onResendMessage={noop}
      onStopStreaming={noop}
      onNewChat={noop}
      onWrapUpChat={noop}
      onConfirmTool={noop}
      onApplyPreset={noopAsync}
      onRetryConnection={noop}
      onOpenMemory={noop}
      onCompleteDueReminder={noopAsync}
      onSnoozeDueReminder={noopAsync}
      onEnableAlerts={noopAsync}
      onDismissGreeting={noop}
    />
  );
}

describe('ChatWindow tool-pill grouping', () => {
  it('collapses adjacent completed/errored calls for the same tool and leaves pending_confirm ungrouped', () => {
    const calls: ToolCallCardItem[] = [
      {
        toolCallId: 'c1',
        toolName: 'remove_reminder',
        arguments: { query: 'first' },
        status: 'completed',
        result: 'Removed first'
      },
      {
        toolCallId: 'c2',
        toolName: 'remove_reminder',
        arguments: { query: 'second' },
        status: 'completed',
        result: 'Removed second'
      },
      {
        toolCallId: 'c3',
        toolName: 'remove_reminder',
        arguments: { query: 'third' },
        status: 'error',
        result: 'Not found'
      },
      {
        toolCallId: 'c4',
        runId: 'run-1',
        toolName: 'fetch',
        serverName: 'Local Web Fetch',
        source: 'mcp',
        arguments: { url: 'https://example.com' },
        status: 'pending_confirm'
      }
    ];

    const grouped = groupToolCalls(calls);
    assert.equal(grouped.length, 2);
    assert.equal(grouped[0].kind, 'group');
    if (grouped[0].kind === 'group') {
      assert.equal(grouped[0].toolName, 'remove_reminder');
      assert.equal(grouped[0].items.length, 3);
    }
    assert.equal(grouped[1].kind, 'single');
    if (grouped[1].kind === 'single') {
      assert.equal(grouped[1].item.status, 'pending_confirm');
    }

    const html = renderChatWindow([
      {
        id: 'm1',
        role: 'assistant',
        content: 'Cleaned up reminders.',
        toolCalls: calls
      }
    ]);

    assert.ok(html.includes('remove_reminder ×3'));
    assert.ok(html.includes('2 done, 1 error'));
    assert.ok(html.includes('#1'));
    assert.ok(html.includes('#2'));
    assert.ok(html.includes('#3'));
    assert.ok(html.includes('Removed first'));
    assert.ok(html.includes('Not found'));
    assert.ok(html.includes('class="tool-card pending"'));
    assert.ok(html.includes('Needs confirmation'));
    assert.ok(html.includes('Always allow'));
  });
});

describe('ChatWindow message action copy and hover state', () => {
  it('adds .copied class when copied and hides .msg-action-btn until hover/focus/copied', async () => {
    assert.equal(getCopyButtonClassName(false), 'msg-action-btn');
    assert.equal(getCopyButtonClassName(true), 'msg-action-btn copied');

    const html = renderChatWindow([
      {
        id: 'u1',
        role: 'user',
        content: 'Mark call done'
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Saved your note.',
        savedFiles: ['MEMORY.md']
      }
    ]);

    assert.ok(html.includes('class="msg-action-btn"'));
    assert.ok(html.includes('Resend'));
    assert.ok(html.includes('Saved →'));

    const css = await fs.readFile(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
    assert.match(css, /\.msg-action-btn\s*\{\s*opacity:\s*0;\s*pointer-events:\s*none;\s*\}/);
    assert.match(
      css,
      /\.msg-row:hover\s+\.msg-action-btn,\s*\.msg-row:focus-within\s+\.msg-action-btn,\s*\.msg-action-btn\.copied\s*\{/
    );
  });
});

describe('ChatWindow soul+memory cost badge', () => {
  it('stays quiet for the shipped pair and warns once SOUL.md plus MEMORY.md take a fifth of the budget', () => {
    assert.equal(getCorePromptLoadLevel(836, 8192), 'quiet');
    assert.equal(getCorePromptLoadLevel(8192 * CORE_PROMPT_WARN_SHARE, 8192), 'warn');
    assert.equal(getCorePromptLoadLevel(4096, 8192), 'danger');
    assert.equal(getCorePromptLoadLevel(5000, 0), 'quiet');

    const quiet = renderChatWindow([], 836);
    assert.ok(quiet.includes('soul+memory ~836'));
    assert.ok(quiet.includes('class="context-meter "'));
    assert.ok(!quiet.includes('context-meter warn'));

    const loud = renderChatWindow([], 2500);
    assert.ok(loud.includes('soul+memory ~2.5k'));
    assert.ok(loud.includes('class="context-meter warn"'));
    assert.ok(loud.includes('31% of the budget'));
  });

  it('renders no badge until health reports a figure', () => {
    assert.ok(!renderChatWindow([]).includes('soul+memory'));
  });

  it('renders the badge as a button that opens MEMORY.md and hints to trim only when loud', () => {
    const quiet = renderChatWindow([], 836);
    const loud = renderChatWindow([], 2500);

    assert.ok(quiet.includes('<button type="button" class="context-meter "'));
    assert.ok(quiet.includes('aria-label="Open MEMORY.md'));
    assert.equal(quiet.includes('Trim memory'), false);

    assert.ok(loud.includes('<button type="button" class="context-meter warn"'));
    assert.ok(
      loud.includes('aria-label="Open MEMORY.md to review soul and memory usage and trim memory"')
    );
    assert.ok(loud.includes('Trim memory'));
  });
});

describe('ChatWindow reflection review card', () => {
  it('renders proposed MEMORY.md and VOICE.md items and undo notice when provided', () => {
    const html = renderToStaticMarkup(
      <ChatWindow
        messages={[{ id: 'u1', role: 'user', content: 'Hello' }]}
        isStreaming={false}
        isWrappingUp={false}
        chatNotice="Saved reflection"
        greeting={null}
        dueReminders={[]}
        notificationPermission="default"
        estimatedContextTokens={450}
        contextLimitTokens={8192}
        llmStatus={{
          connected: true,
          endpoint: 'http://127.0.0.1:8080/v1',
          model: 'MiniCPM5-2B',
          models: ['MiniCPM5-2B']
        }}
        checkingConnection={false}
        attachedFile={null}
        onAttachFile={noop}
        onSendMessage={noop}
        onResendMessage={noop}
        onStopStreaming={noop}
        onNewChat={noop}
        onWrapUpChat={noop}
        onConfirmTool={noop}
        onApplyPreset={noopAsync}
        onRetryConnection={noop}
        onOpenMemory={noop}
        onCompleteDueReminder={noopAsync}
        onSnoozeDueReminder={noopAsync}
        onEnableAlerts={noopAsync}
        onDismissGreeting={noop}
        canUndoReflection={true}
        onUndoReflection={noopAsync}
        reflectionProposal={{
          ok: true,
          mode: 'review',
          dailyNoteFile: 'notes/2026-12-16.md',
          dailySummary: ['Tested reflection'],
          proposedMemoryFacts: ['Builds local AI tools'],
          proposedVoiceCues: ['Likes direct answers'],
          appliedMemoryFacts: [],
          appliedVoiceCues: []
        }}
      />
    );

    assert.ok(html.includes('What Marimo noticed'));
    assert.ok(html.includes('Builds local AI tools'));
    assert.ok(html.includes('Likes direct answers'));
    assert.ok(html.includes('Save selected'));
    assert.ok(html.includes('Undo'));
    assert.ok(html.includes('Reflect &amp; save'));
  });
});

describe('MarimoOrb expressive emotes and MiniJarView', () => {
  it('renders interactive orb emotes and MiniJarView glass habitat with due badge', () => {
    const happyOrb = renderToStaticMarkup(
      <MarimoOrb state="idle" emote="happy" size={64} titleSuffix="Day 3" />
    );
    assert.ok(happyOrb.includes('emote-happy'));
    assert.ok(happyOrb.includes('marimo-pearls'));
    assert.ok(happyOrb.includes('Day 3'));

    assert.equal(getTimeOfDayMood(new Date(2026, 11, 16, 8, 0)), 'morning');
    assert.equal(getTimeOfDayMood(new Date(2026, 11, 16, 14, 0)), 'day');
    assert.equal(getTimeOfDayMood(new Date(2026, 11, 16, 19, 0)), 'evening');
    assert.equal(getTimeOfDayMood(new Date(2026, 11, 16, 23, 0)), 'night');

    const jarHtml = renderToStaticMarkup(
      <MiniJarView
        orbState="idle"
        dueCount={2}
        connected={true}
        stats={{ totalNotes: 3, totalChats: 2, memoryFactsCount: 4, voiceCuesCount: 1, daysActive: 5 }}
        timeOfDay="evening"
        onExpand={noop}
      />
    );
    assert.ok(jarHtml.includes('mini-jar-glass'));
    assert.ok(jarHtml.includes('time-evening'));
    assert.ok(jarHtml.includes('2 reminders due'));
    assert.ok(jarHtml.includes('Day 5'));
  });
});

describe('ChatWindow development fine-tune capture actions', () => {
  it('hides SFT/DPO controls by default and shows them when devFineTuneCapture is enabled', () => {
    const msgs: UiMessage[] = [
      { id: 'u1', role: 'user', content: 'Hey Marimo' },
      { id: 'a1', role: 'assistant', content: 'Hey. Quiet morning so far.' }
    ];

    const hiddenHtml = renderChatWindow(msgs);
    assert.equal(hiddenHtml.includes('Feels right'), false);
    assert.equal(hiddenHtml.includes('Improve reply'), false);

    const enabledHtml = renderToStaticMarkup(
      <ChatWindow
        messages={msgs}
        isStreaming={false}
        isWrappingUp={false}
        chatNotice={null}
        greeting={null}
        dueReminders={[]}
        notificationPermission="default"
        estimatedContextTokens={450}
        contextLimitTokens={8192}
        llmStatus={{
          connected: true,
          endpoint: 'http://127.0.0.1:8080/v1',
          model: 'MiniCPM5-2B',
          models: ['MiniCPM5-2B']
        }}
        checkingConnection={false}
        attachedFile={null}
        onAttachFile={noop}
        onSendMessage={noop}
        onResendMessage={noop}
        onStopStreaming={noop}
        onNewChat={noop}
        onWrapUpChat={noop}
        onConfirmTool={noop}
        onApplyPreset={noopAsync}
        onRetryConnection={noop}
        onOpenMemory={noop}
        onCompleteDueReminder={noopAsync}
        onSnoozeDueReminder={noopAsync}
        onEnableAlerts={noopAsync}
        onDismissGreeting={noop}
        devFineTuneCapture={true}
        onMarkSftGood={noopAsync}
        onSaveDpoCorrection={noopAsync}
      />
    );
    assert.ok(enabledHtml.includes('Feels right'));
    assert.ok(enabledHtml.includes('Improve reply'));
  });
});
