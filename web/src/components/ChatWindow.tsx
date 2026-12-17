import React, { useEffect, useRef, useState } from 'react';
import {
  Bell,
  BookmarkCheck,
  Check,
  Clock,
  Copy,
  FileText,
  MessageSquarePlus,
  Pencil,
  RefreshCw,
  RotateCcw,
  Send,
  Square,
  ThumbsUp,
  Wrench,
  X
} from 'lucide-react';
import type {
  AttachedTextFile,
  LlmStatus,
  ReflectionOutcome,
  ScheduledReminder
} from '../lib/api';
import { AttachTextFileButton, AttachmentPill, readValidatedTextFile } from './FileDropZone';
import { MarimoOrb } from './MarimoOrb';

export interface ToolCallCardItem {
  toolCallId: string;
  runId?: string;
  toolName: string;
  serverName?: string;
  source?: 'builtin' | 'mcp';
  arguments: Record<string, unknown>;
  status: 'pending_confirm' | 'running' | 'completed' | 'denied' | 'error';
  result?: string;
}

export interface UiMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  attachmentName?: string;
  toolCalls?: ToolCallCardItem[];
  savedFiles?: string[];
}

interface ChatWindowProps {
  messages: UiMessage[];
  isStreaming: boolean;
  isWrappingUp: boolean;
  chatNotice: string | null;
  greeting: string | null;
  dueReminders: ScheduledReminder[];
  notificationPermission: NotificationPermission | 'unsupported';
  estimatedContextTokens: number;
  contextLimitTokens: number;
  corePromptTokens?: number;
  llmStatus: LlmStatus | null;
  checkingConnection: boolean;
  attachedFile: AttachedTextFile | null;
  onAttachFile: (file: AttachedTextFile | null) => void;
  onSendMessage: (text: string) => void;
  onResendMessage: (text: string) => void;
  onStopStreaming: () => void;
  onNewChat: () => void;
  onWrapUpChat: () => void;
  onConfirmTool: (
    runId: string,
    toolCallId: string,
    approved: boolean,
    alwaysAllow?: boolean
  ) => void;
  onApplyPreset: (endpoint: string) => Promise<void>;
  onRetryConnection: () => void;
  onOpenMemory: (filePath: string) => void;
  onCompleteDueReminder: (reminder: ScheduledReminder) => Promise<void>;
  onSnoozeDueReminder: (reminder: ScheduledReminder) => Promise<void>;
  onEnableAlerts: () => Promise<void>;
  onDismissGreeting: () => void;
  reflectionProposal?: ReflectionOutcome | null;
  onApplyReflection?: (memoryFacts: string[], voiceCues: string[]) => Promise<void>;
  onDismissReflection?: () => void;
  canUndoReflection?: boolean;
  onUndoReflection?: () => Promise<void>;
  devFineTuneCapture?: boolean;
  onMarkSftGood?: (msgIndex: number) => Promise<void>;
  onSaveDpoCorrection?: (msgIndex: number, chosenText: string) => Promise<void>;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
  }
  return String(tokens);
}

export const CORE_PROMPT_WARN_SHARE = 0.2;
export const CORE_PROMPT_DANGER_SHARE = 0.4;

export function getCorePromptLoadLevel(
  corePromptTokens: number,
  contextLimitTokens: number
): 'quiet' | 'warn' | 'danger' {
  if (contextLimitTokens <= 0) {
    return 'quiet';
  }
  if (corePromptTokens >= contextLimitTokens * CORE_PROMPT_DANGER_SHARE) {
    return 'danger';
  }
  if (corePromptTokens >= contextLimitTokens * CORE_PROMPT_WARN_SHARE) {
    return 'warn';
  }
  return 'quiet';
}

export type ToolCallRenderEntry =
  | { kind: 'single'; item: ToolCallCardItem }
  | { kind: 'group'; toolName: string; serverName?: string; items: ToolCallCardItem[] };

function isGroupableToolStatus(status: ToolCallCardItem['status']): boolean {
  return status === 'completed' || status === 'error';
}

export function getToolStatusLabel(status: ToolCallCardItem['status']): string {
  return status === 'pending_confirm'
    ? 'Needs confirmation'
    : status === 'running'
      ? 'Running...'
      : status === 'denied'
        ? 'Denied'
        : status === 'error'
          ? 'Error'
          : 'Done';
}

export function getCopyButtonClassName(isCopied: boolean): string {
  return isCopied ? 'msg-action-btn copied' : 'msg-action-btn';
}

export function groupToolCalls(toolCalls: ToolCallCardItem[]): ToolCallRenderEntry[] {
  const entries: ToolCallRenderEntry[] = [];

  for (const tc of toolCalls) {
    if (!isGroupableToolStatus(tc.status)) {
      entries.push({ kind: 'single', item: tc });
      continue;
    }

    const prev = entries[entries.length - 1];
    if (
      prev &&
      prev.kind === 'group' &&
      prev.toolName === tc.toolName &&
      prev.serverName === tc.serverName
    ) {
      prev.items.push(tc);
    } else if (
      prev &&
      prev.kind === 'single' &&
      isGroupableToolStatus(prev.item.status) &&
      prev.item.toolName === tc.toolName &&
      prev.item.serverName === tc.serverName
    ) {
      entries[entries.length - 1] = {
        kind: 'group',
        toolName: tc.toolName,
        serverName: tc.serverName,
        items: [prev.item, tc]
      };
    } else {
      entries.push({ kind: 'single', item: tc });
    }
  }

  return entries;
}

const LLAMA_SERVER_COMMAND =
  'llama-server -hf openbmb/MiniCPM5-2B-GGUF:Q4_K_M -c 8192 -fa on -ctk q8_0 -ctv q8_0 --jinja --min-p 0 --host 127.0.0.1 --port 8080';

export const ChatWindow: React.FC<ChatWindowProps> = ({
  messages,
  isStreaming,
  isWrappingUp,
  chatNotice,
  greeting,
  dueReminders,
  notificationPermission,
  estimatedContextTokens,
  contextLimitTokens,
  corePromptTokens,
  llmStatus,
  checkingConnection,
  attachedFile,
  onAttachFile,
  onSendMessage,
  onResendMessage,
  onStopStreaming,
  onNewChat,
  onWrapUpChat,
  onConfirmTool,
  onApplyPreset,
  onRetryConnection,
  onOpenMemory,
  onCompleteDueReminder,
  onSnoozeDueReminder,
  onEnableAlerts,
  onDismissGreeting,
  reflectionProposal = null,
  onApplyReflection,
  onDismissReflection,
  canUndoReflection = false,
  onUndoReflection,
  devFineTuneCapture = false,
  onMarkSftGood,
  onSaveDpoCorrection
}) => {
  const [draft, setDraft] = useState('');
  const [dragActive, setDragActive] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [busyReminderId, setBusyReminderId] = useState<string | null>(null);
  const [selectedFacts, setSelectedFacts] = useState<Record<number, boolean>>({});
  const [selectedCues, setSelectedCues] = useState<Record<number, boolean>>({});
  const [editedFacts, setEditedFacts] = useState<Record<number, string>>({});
  const [editedCues, setEditedCues] = useState<Record<number, string>>({});
  const [applyingReflection, setApplyingReflection] = useState(false);
  const [sftSavedIds, setSftSavedIds] = useState<Record<string, boolean>>({});
  const [dpoSavedIds, setDpoSavedIds] = useState<Record<string, boolean>>({});
  const [editingDpoMsgId, setEditingDpoMsgId] = useState<string | null>(null);
  const [editingDpoText, setEditingDpoText] = useState('');
  const [savingDpo, setSavingDpo] = useState(false);

  const feedRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const el = feedRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, isStreaming]);

  useEffect(() => {
    if (!reflectionProposal) {
      setSelectedFacts({});
      setSelectedCues({});
      setEditedFacts({});
      setEditedCues({});
      return;
    }
    const factsSel: Record<number, boolean> = {};
    const factsText: Record<number, string> = {};
    reflectionProposal.proposedMemoryFacts.forEach((f, idx) => {
      factsSel[idx] = true;
      factsText[idx] = f;
    });
    const cuesSel: Record<number, boolean> = {};
    const cuesText: Record<number, string> = {};
    reflectionProposal.proposedVoiceCues.forEach((c, idx) => {
      cuesSel[idx] = true;
      cuesText[idx] = c;
    });
    setSelectedFacts(factsSel);
    setSelectedCues(cuesSel);
    setEditedFacts(factsText);
    setEditedCues(cuesText);
  }, [reflectionProposal]);

  const handleTextareaChange = (val: string) => {
    setDraft(val);
    const ta = textareaRef.current;
    if (ta) {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(ta.scrollHeight, 140)}px`;
    }
  };

  const submit = () => {
    const trimmed = draft.trim();
    if ((!trimmed && !attachedFile) || isStreaming) return;
    setFileError(null);
    onSendMessage(trimmed || `Please inspect ${attachedFile?.name}`);
    setDraft('');
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    setFileError(null);

    const file = e.dataTransfer.files?.[0];
    if (!file) return;

    try {
      const validated = await readValidatedTextFile(file);
      onAttachFile(validated);
    } catch (err) {
      setFileError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyCommand = async () => {
    try {
      await navigator.clipboard.writeText(LLAMA_SERVER_COMMAND);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // ignore clipboard permissions error
    }
  };

  const handleCopyMessage = async (msgId: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMsgId(msgId);
      setTimeout(() => setCopiedMsgId((prev) => (prev === msgId ? null : prev)), 1500);
    } catch {
      // ignore clipboard permissions error
    }
  };

  const handleReminderAction = async (
    reminder: ScheduledReminder,
    action: (item: ScheduledReminder) => Promise<void>
  ) => {
    setBusyReminderId(reminder.id);
    try {
      await action(reminder);
    } finally {
      setBusyReminderId((prev) => (prev === reminder.id ? null : prev));
    }
  };

  const handleSaveReflection = async () => {
    if (!reflectionProposal || !onApplyReflection) return;
    const facts = reflectionProposal.proposedMemoryFacts
      .map((orig, idx) => (selectedFacts[idx] ? (editedFacts[idx] ?? orig).trim() : ''))
      .filter(Boolean);
    const cues = reflectionProposal.proposedVoiceCues
      .map((orig, idx) => (selectedCues[idx] ? (editedCues[idx] ?? orig).trim() : ''))
      .filter(Boolean);
    setApplyingReflection(true);
    try {
      await onApplyReflection(facts, cues);
    } finally {
      setApplyingReflection(false);
    }
  };

  const isDisconnected = llmStatus !== null && !llmStatus.connected;
  const corePromptLevel =
    corePromptTokens === undefined ? 'quiet' : getCorePromptLoadLevel(corePromptTokens, contextLimitTokens);

  return (
    <div
      className={`chat-root ${dragActive ? 'drag-active' : ''}`}
      onDragEnter={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) {
          setDragActive(false);
        }
      }}
      onDrop={handleDrop}
    >
      <div className="chat-feed" ref={feedRef}>
        {dueReminders.length > 0 && (
          <div className="due-banner" role="region" aria-label="Due reminders">
            <div className="due-banner-head">
              <span className="due-banner-title">
                <Bell size={13} />
                {dueReminders.length === 1
                  ? 'Reminder due'
                  : `${dueReminders.length} reminders due`}
              </span>
              {notificationPermission === 'default' && (
                <button type="button" className="mini-action-btn" onClick={onEnableAlerts}>
                  Enable alerts
                </button>
              )}
            </div>
            <div className="due-banner-list">
              {dueReminders.map((item) => (
                <div key={item.id} className="due-banner-item">
                  <div className="due-banner-item-text">
                    <span>{item.task}</span>
                    <span className="due-banner-time">{item.dueLabel}</span>
                  </div>
                  <div className="due-banner-actions">
                    <button
                      type="button"
                      className="mini-action-btn"
                      disabled={busyReminderId === item.id}
                      onClick={() => handleReminderAction(item, onCompleteDueReminder)}
                    >
                      <Check size={11} />
                      Done
                    </button>
                    <button
                      type="button"
                      className="mini-action-btn"
                      disabled={busyReminderId === item.id}
                      onClick={() => handleReminderAction(item, onSnoozeDueReminder)}
                    >
                      <Clock size={11} />
                      Snooze 15m
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {greeting && (
          <div className="greeting-banner">
            <span>{greeting}</span>
            <button
              type="button"
              className="greeting-dismiss"
              onClick={onDismissGreeting}
              aria-label="Dismiss greeting"
              title="Dismiss"
            >
              <X size={12} />
            </button>
          </div>
        )}

        {isDisconnected && (
          <div className="setup-card">
            <div className="setup-header">
              <div>
                <h3>Connect a local model</h3>
                <p>
                  No local LLM server responded at <code>{llmStatus.endpoint}</code>. Pick your
                  runner below:
                </p>
              </div>
              <button
                type="button"
                className="btn"
                onClick={onRetryConnection}
                disabled={checkingConnection}
              >
                <RefreshCw size={13} />
                {checkingConnection ? 'Checking...' : 'Retry'}
              </button>
            </div>

            <div className="setup-options">
              <div className="preset-row recommended">
                <div className="preset-info">
                  <div className="preset-title">
                    1. LM Studio <span className="badge">Recommended</span>
                  </div>
                  <div className="preset-desc">
                    Zero terminal: load <code>MiniCPM5-2B</code> (1.56 GB Q4_K_M or 2.68 GB Q8_0),
                    turn on the local server, and connect.
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => onApplyPreset('http://127.0.0.1:1234/v1')}
                >
                  Use :1234
                </button>
              </div>

              <div className="preset-row">
                <div className="preset-info">
                  <div className="preset-title">2. Ollama</div>
                  <div className="preset-desc">
                    Simple CLI fallback running OpenAI-compatible chat on port 11434.
                  </div>
                </div>
                <button
                  type="button"
                  className="btn"
                  onClick={() => onApplyPreset('http://127.0.0.1:11434/v1')}
                >
                  Use :11434
                </button>
              </div>

              <details className="preset-accordion">
                <summary>3. Power User (llama.cpp)</summary>
                <div className="preset-accordion-body">
                  <div className="preset-row">
                    <div className="preset-info">
                      <div className="preset-title">llama.cpp server</div>
                      <div className="preset-desc">Default local port 8080</div>
                    </div>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => onApplyPreset('http://127.0.0.1:8080/v1')}
                    >
                      Use :8080
                    </button>
                  </div>

                  <div className="code-box">
                    {LLAMA_SERVER_COMMAND}
                    <button
                      type="button"
                      className="copy-mini-btn"
                      onClick={handleCopyCommand}
                      title="Copy llama-server command"
                      aria-label="Copy llama-server command"
                    >
                      {copiedCmd ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                  </div>
                  <p className="muted-note">
                    <code>--jinja</code> enables tool calling, <code>--min-p 0</code> prevents
                    repetition loops on MiniCPM5, and <code>8192</code> context runs comfortably on
                    4 GB GPUs or CPU (<code>MiniCPM5-15B-A2.5B</code> also works).
                  </p>
                </div>
              </details>
            </div>
          </div>
        )}

        {messages.length === 0 && !isDisconnected && (
          <div className="empty-state">
            <MarimoOrb state="idle" size={58} />
            <h2>My Marimo is ready</h2>
            <p>
              Chat with Marimo, jot a quick note, add a reminder, or drop a plain text file here.
            </p>
          </div>
        )}

        {messages.map((msg, msgIndex) => (
          <div key={msg.id} className={`msg-row ${msg.role}`}>
            {msg.attachmentName && (
              <div className="msg-attachment-tag">
                <FileText size={11} />
                {msg.attachmentName}
              </div>
            )}

            {msg.thinking && msg.thinking.trim().length > 0 && (
              <details className="thinking-drawer">
                <summary>Thought process</summary>
                <div className="thinking-content">{msg.thinking}</div>
              </details>
            )}

            {msg.toolCalls &&
              groupToolCalls(msg.toolCalls).map((entry) => {
                if (entry.kind === 'group') {
                  const errCount = entry.items.filter((i) => i.status === 'error').length;
                  const doneCount = entry.items.length - errCount;
                  const groupStatusLabel =
                    errCount === 0
                      ? 'Done'
                      : doneCount === 0
                        ? 'Error'
                        : `${doneCount} done, ${errCount} error`;

                  return (
                    <details
                      key={entry.items[0].toolCallId}
                      className="tool-card tool-card-collapsible"
                    >
                      <summary className="tool-card-head">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <Wrench size={13} />
                          {entry.toolName} ×{entry.items.length}
                        </span>
                        <span className="tool-source">
                          {entry.serverName ? `${entry.serverName} · ` : ''}
                          {groupStatusLabel}
                        </span>
                      </summary>

                      <div className="tool-details-body">
                        {entry.items.map((item, idx) => (
                          <div key={item.toolCallId} className="tool-group-item">
                            <div className="tool-group-item-head">
                              <span>#{idx + 1}</span>
                              {errCount > 0 && (
                                <span className="tool-source">
                                  {getToolStatusLabel(item.status)}
                                </span>
                              )}
                            </div>
                            <div className="tool-detail-label">Arguments</div>
                            <pre className="tool-args">
                              {JSON.stringify(item.arguments, null, 2)}
                            </pre>
                            {item.result !== undefined && (
                              <>
                                <div className="tool-detail-label">Output</div>
                                <pre className="tool-args">{item.result}</pre>
                              </>
                            )}
                          </div>
                        ))}
                      </div>
                    </details>
                  );
                }

                const tc = entry.item;
                const statusLabel = getToolStatusLabel(tc.status);

                if (tc.status === 'pending_confirm') {
                  return (
                    <div key={tc.toolCallId} className="tool-card pending">
                      <div className="tool-card-head">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <Wrench size={13} />
                          {tc.toolName}
                        </span>
                        <span className="tool-source">
                          {tc.serverName ? `${tc.serverName} · ` : ''}
                          {statusLabel}
                        </span>
                      </div>

                      <pre className="tool-args">{JSON.stringify(tc.arguments, null, 2)}</pre>

                      {tc.runId && (
                        <div className="tool-confirm-actions">
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={() => onConfirmTool(tc.runId!, tc.toolCallId, true, false)}
                          >
                            Allow
                          </button>
                          <button
                            type="button"
                            className="btn"
                            onClick={() => onConfirmTool(tc.runId!, tc.toolCallId, true, true)}
                            title="Allow now and remember for this tool in data/mcp.json"
                          >
                            Always allow
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger"
                            onClick={() => onConfirmTool(tc.runId!, tc.toolCallId, false, false)}
                          >
                            Deny
                          </button>
                        </div>
                      )}
                    </div>
                  );
                }

                return (
                  <details key={tc.toolCallId} className="tool-card tool-card-collapsible">
                    <summary className="tool-card-head">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <Wrench size={13} />
                        {tc.toolName}
                      </span>
                      <span className="tool-source">
                        {tc.serverName ? `${tc.serverName} · ` : ''}
                        {statusLabel}
                      </span>
                    </summary>

                    <div className="tool-details-body">
                      <div className="tool-detail-label">Arguments</div>
                      <pre className="tool-args">{JSON.stringify(tc.arguments, null, 2)}</pre>

                      {tc.result !== undefined && (
                        <>
                          <div className="tool-detail-label">Output</div>
                          <pre className="tool-args">{tc.result}</pre>
                        </>
                      )}
                    </div>
                  </details>
                );
              })}

            {(msg.content.length > 0 || (msg.role === 'assistant' && isStreaming && !msg.toolCalls?.length)) && (
              <div className="msg-bubble">{msg.content || '...'}</div>
            )}

            {(msg.content.length > 0 || (msg.savedFiles && msg.savedFiles.length > 0)) &&
              !(msg.role === 'assistant' && isStreaming) && (
                <div className="msg-meta-actions">
                  {msg.savedFiles &&
                    msg.savedFiles.map((filePath) => (
                      <button
                        key={filePath}
                        type="button"
                        className="msg-action-link"
                        onClick={() => onOpenMemory(filePath)}
                        title={`Open data/${filePath}`}
                      >
                        {msg.savedFiles!.length === 1 ? 'Saved →' : `Saved (${filePath}) →`}
                      </button>
                    ))}
                  {msg.content.length > 0 && (
                    <button
                      type="button"
                      className={getCopyButtonClassName(copiedMsgId === msg.id)}
                      onClick={() => handleCopyMessage(msg.id, msg.content)}
                      title="Copy message"
                      aria-label="Copy message"
                    >
                      {copiedMsgId === msg.id ? <Check size={11} /> : <Copy size={11} />}
                      {copiedMsgId === msg.id ? 'Copied' : 'Copy'}
                    </button>
                  )}
                  {msg.role === 'user' && msg.content.length > 0 && (
                    <button
                      type="button"
                      className="msg-action-btn"
                      disabled={isStreaming}
                      onClick={() => onResendMessage(msg.content)}
                      title="Resend this prompt"
                      aria-label="Resend prompt"
                    >
                      <RotateCcw size={11} />
                      Resend
                    </button>
                  )}
                  {devFineTuneCapture && msg.role === 'assistant' && msg.content.length > 0 && (
                    <>
                      {onMarkSftGood && (
                        <button
                          type="button"
                          className={`msg-action-btn ${sftSavedIds[msg.id] ? 'copied' : ''}`}
                          disabled={isStreaming || sftSavedIds[msg.id]}
                          onClick={async () => {
                            await onMarkSftGood(msgIndex);
                            setSftSavedIds((prev) => ({ ...prev, [msg.id]: true }));
                          }}
                          title="Save this reply as a positive MiniCPM5 SFT example"
                        >
                          {sftSavedIds[msg.id] ? <Check size={11} /> : <ThumbsUp size={11} />}
                          {sftSavedIds[msg.id] ? 'Saved SFT' : 'Feels right'}
                        </button>
                      )}
                      {onSaveDpoCorrection && msgIndex > 0 && (
                        <button
                          type="button"
                          className={`msg-action-btn ${dpoSavedIds[msg.id] ? 'copied' : ''}`}
                          disabled={isStreaming}
                          onClick={() => {
                            if (editingDpoMsgId === msg.id) {
                              setEditingDpoMsgId(null);
                              setEditingDpoText('');
                            } else {
                              setEditingDpoMsgId(msg.id);
                              setEditingDpoText(msg.content);
                            }
                          }}
                          title="Write the ideal reply to capture a DPO chosen/rejected pair"
                        >
                          {dpoSavedIds[msg.id] ? <Check size={11} /> : <Pencil size={11} />}
                          {dpoSavedIds[msg.id] ? 'Saved DPO' : 'Improve reply'}
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}

            {devFineTuneCapture &&
              editingDpoMsgId === msg.id &&
              msg.role === 'assistant' &&
              onSaveDpoCorrection && (
                <div className="dpo-editor-box">
                  <label className="tool-detail-label">
                    Ideal reply (saved as DPO chosen vs. original rejected)
                  </label>
                  <textarea
                    className="text-input dpo-textarea"
                    rows={3}
                    value={editingDpoText}
                    onChange={(e) => setEditingDpoText(e.target.value)}
                  />
                  <div className="reflection-actions">
                    <button
                      type="button"
                      className="btn"
                      disabled={savingDpo}
                      onClick={() => {
                        setEditingDpoMsgId(null);
                        setEditingDpoText('');
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={savingDpo || !editingDpoText.trim()}
                      onClick={async () => {
                        setSavingDpo(true);
                        try {
                          await onSaveDpoCorrection(msgIndex, editingDpoText.trim());
                          setDpoSavedIds((prev) => ({ ...prev, [msg.id]: true }));
                          setEditingDpoMsgId(null);
                          setEditingDpoText('');
                        } finally {
                          setSavingDpo(false);
                        }
                      }}
                    >
                      {savingDpo ? 'Saving...' : 'Save DPO pair'}
                    </button>
                  </div>
                </div>
              )}
          </div>
        ))}
      </div>

      <div className="composer-wrap">
        {reflectionProposal &&
          (reflectionProposal.proposedMemoryFacts.length > 0 ||
            reflectionProposal.proposedVoiceCues.length > 0) && (
            <div className="reflection-card" role="region" aria-label="Reflection suggestions">
              <div className="reflection-card-head">
                <strong>What Marimo noticed</strong>
                {reflectionProposal.dailyNoteFile && (
                  <span className="muted-note">Summary saved to {reflectionProposal.dailyNoteFile}</span>
                )}
              </div>

              {reflectionProposal.proposedMemoryFacts.length > 0 && (
                <div className="reflection-group">
                  <span className="tool-detail-label">Pinned facts (MEMORY.md)</span>
                  {reflectionProposal.proposedMemoryFacts.map((fact, idx) => (
                    <div key={`fact-${idx}`} className="reflection-item">
                      <input
                        type="checkbox"
                        checked={Boolean(selectedFacts[idx])}
                        onChange={(e) =>
                          setSelectedFacts((prev) => ({ ...prev, [idx]: e.target.checked }))
                        }
                        aria-label={`Include memory fact ${idx + 1}`}
                      />
                      <input
                        className="text-input reflection-input"
                        value={editedFacts[idx] ?? fact}
                        onChange={(e) =>
                          setEditedFacts((prev) => ({ ...prev, [idx]: e.target.value }))
                        }
                      />
                    </div>
                  ))}
                </div>
              )}

              {reflectionProposal.proposedVoiceCues.length > 0 && (
                <div className="reflection-group">
                  <span className="tool-detail-label">How we talk (VOICE.md)</span>
                  {reflectionProposal.proposedVoiceCues.map((cue, idx) => (
                    <div key={`cue-${idx}`} className="reflection-item">
                      <input
                        type="checkbox"
                        checked={Boolean(selectedCues[idx])}
                        onChange={(e) =>
                          setSelectedCues((prev) => ({ ...prev, [idx]: e.target.checked }))
                        }
                        aria-label={`Include style cue ${idx + 1}`}
                      />
                      <input
                        className="text-input reflection-input"
                        value={editedCues[idx] ?? cue}
                        onChange={(e) =>
                          setEditedCues((prev) => ({ ...prev, [idx]: e.target.value }))
                        }
                      />
                    </div>
                  ))}
                </div>
              )}

              <div className="reflection-actions">
                <button
                  type="button"
                  className="btn"
                  disabled={applyingReflection}
                  onClick={onDismissReflection}
                >
                  Skip
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={applyingReflection}
                  onClick={() => void handleSaveReflection()}
                >
                  {applyingReflection ? 'Saving...' : 'Save selected'}
                </button>
              </div>
            </div>
          )}

        {fileError && <div className="inline-error">{fileError}</div>}
        {chatNotice && (
          <div
            className={
              chatNotice.startsWith('Wrap-up failed:') || chatNotice.startsWith('Reflection failed:')
                ? 'inline-error'
                : 'inline-notice'
            }
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
          >
            <span>{chatNotice}</span>
            {canUndoReflection && onUndoReflection && (
              <button
                type="button"
                className="mini-action-btn"
                onClick={() => void onUndoReflection()}
              >
                Undo
              </button>
            )}
          </div>
        )}

        <div className="composer-meta-bar">
          <div className="composer-meta-meter">
            <span
              className={`context-meter ${
                estimatedContextTokens >= contextLimitTokens * 0.9
                  ? 'danger'
                  : estimatedContextTokens >= contextLimitTokens * 0.75
                    ? 'warn'
                    : ''
              }`}
              title="Estimated context usage (system prompt + pinned memory + tools + current chat)"
            >
              ~{formatTokenCount(estimatedContextTokens)} / {formatTokenCount(contextLimitTokens)}
            </span>
            {corePromptTokens !== undefined && (
              <button
                type="button"
                className={`context-meter ${corePromptLevel === 'quiet' ? '' : corePromptLevel}`}
                onClick={() => onOpenMemory('MEMORY.md')}
                aria-label={`Open MEMORY.md to review soul and memory usage${
                  corePromptLevel === 'quiet' ? '' : ' and trim memory'
                }`}
                title={`SOUL.md + MEMORY.md ride in every turn (~${formatTokenCount(corePromptTokens)} tokens, ${Math.round(
                  (corePromptTokens / contextLimitTokens) * 100
                )}% of the budget). Click to open MEMORY.md and trim if their share crowds out chat.`}
              >
                soul+memory ~{formatTokenCount(corePromptTokens)}
                {corePromptLevel !== 'quiet' && (
                  <span className="context-meter-trim">Trim memory</span>
                )}
              </button>
            )}
          </div>

          {messages.length > 0 && !isStreaming && (
            <div className="composer-meta-actions">
              <button
                type="button"
                className="mini-action-btn"
                onClick={onWrapUpChat}
                disabled={isWrappingUp}
                title="Reflect on this thread, save today's note, and update learned preferences"
              >
                <BookmarkCheck size={12} />
                {isWrappingUp ? 'Reflecting...' : 'Reflect & save'}
              </button>
              <button
                type="button"
                className="mini-action-btn"
                onClick={onNewChat}
                disabled={isWrappingUp}
                title="Start a fresh conversation"
              >
                <MessageSquarePlus size={12} />
                New chat
              </button>
            </div>
          )}
        </div>

        {attachedFile && (
          <AttachmentPill file={attachedFile} onRemove={() => onAttachFile(null)} />
        )}

        <div className="composer-box">
          <AttachTextFileButton
            disabled={isStreaming}
            onSelectFile={(f) => {
              setFileError(null);
              onAttachFile(f);
            }}
            onError={(errMsg) => setFileError(errMsg)}
          />

          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={1}
            value={draft}
            onChange={(e) => handleTextareaChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Message Marimo... (Enter to send, Shift+Enter for newline)"
          />

          {isStreaming ? (
            <button
              type="button"
              className="btn btn-danger"
              onClick={onStopStreaming}
              aria-label="Stop response"
            >
              <Square size={12} />
              Stop
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              onClick={submit}
              disabled={!draft.trim() && !attachedFile}
              aria-label="Send message"
            >
              <Send size={13} />
              Send
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
