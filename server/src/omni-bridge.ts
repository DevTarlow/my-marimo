import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { saveChat, type ChatMode, type StoredChatMessage, type StoredToolCall } from './chats.js';
import { VOICES_DIR, normalizeEndpoint, type AppSettings, type McpConfig } from './config.js';
import type { McpManager } from './mcp.js';
import { buildOmniSystemPrompt } from './memory.js';
import { savePhotoFromBase64 } from './photos.js';
import { listDueReminders } from './reminders.js';
import { listSkills } from './skills.js';
import {
  formatMcpRoutingSection,
  getActiveTools,
  toOpenAiTools,
  type CapturedPhotoInfo,
  type UnifiedTool
} from './tools.js';

export const OMNI_WS_PATH = '/ws/omni';
export const DEFAULT_OMNI_MODEL_ID = 'MiniCPM-o-5.5';
export const MAX_LIVE_TOOL_RESULT_CHARS = 3_000;
export const DEFAULT_TOOL_CONFIRM_TIMEOUT_MS = 60_000;
const BACKEND_INIT_TIMEOUT_MS = 30_000;
const VOICE_KEYS = new Set([
  'voice',
  'ref_audio',
  'ref_audio_path',
  'ref_audio_base64',
  'prompt_wav_path',
  'tts_ref',
  'tts_ref_audio',
  'tts_ref_audio_base64',
  'tts_ref_audio_path'
]);
const FC_FORBIDDEN_LEGACY_KEYS = new Set([
  'system_prompt',
  'instructions',
  'tools',
  'use_tts',
  ...VOICE_KEYS
]);
const FC_UPSTREAM_TYPES = new Set([
  'tool_result',
  'tool_result.delta',
  'tool_result.done',
  'standalone_event'
]);

export interface OmniBackendStatus {
  connected: boolean;
  mode: AppSettings['runtimeMode'];
  targetUrl: string;
  model: string;
  fcEnabled: boolean;
  activeSession: ActiveOmniSessionInfo | null;
  error?: string;
}

export interface ActiveOmniSessionInfo {
  id: string;
  chatId: string;
  modality: 'audio' | 'omni';
  source: 'local' | 'lan';
  startedAt: string;
  fcEnabled: boolean;
}

export class OmniBusyError extends Error {
  constructor(message = 'A live voice or video session is already active.') {
    super(message);
    this.name = 'OmniBusyError';
  }
}

export class OmniUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OmniUnreachableError';
  }
}

export function resolveBackendWsUrl(settings: AppSettings, managedEngineUrl?: string | null): string {
  if (settings.runtimeMode === 'external-gateway') {
    const raw = normalizeEndpoint(settings.omniGatewayUrl);
    if (!raw) throw new Error('Omni gateway URL is not configured.');
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
    if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
    return parsed.toString();
  }

  if (settings.runtimeMode === 'managed') {
    if (!managedEngineUrl) {
      throw new OmniUnreachableError(
        'Managed local engine is not running. Start it in Settings → Connection or switch to External Engine.'
      );
    }
    const parsed = new URL(normalizeEndpoint(managedEngineUrl));
    parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const nextPath = cleanPath.endsWith('/backend') ? cleanPath : `${cleanPath}/backend`;
    parsed.pathname = nextPath.replace(/\/{2,}/g, '/');
    parsed.search = '';
    return parsed.toString();
  }

  const engineBase = normalizeEndpoint(settings.omniEngineUrl);
  if (!engineBase) throw new Error('Omni engine URL is not configured.');
  const parsed = new URL(engineBase);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const nextPath = cleanPath.endsWith('/backend') ? cleanPath : `${cleanPath}/backend`;
  parsed.pathname = nextPath.replace(/\/{2,}/g, '/');
  parsed.search = '';
  return parsed.toString();
}

export function resolveBackendHttpBase(settings: AppSettings, managedEngineUrl?: string | null): string {
  if (settings.runtimeMode === 'external-gateway') {
    const raw = normalizeEndpoint(settings.omniGatewayUrl);
    if (!raw) return '';
    const parsed = new URL(raw);
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    parsed.pathname = parsed.pathname.replace(/\/v1\/realtime\/?$/, '');
    parsed.search = '';
    return parsed.toString().replace(/\/+$/, '');
  }

  if (settings.runtimeMode === 'managed') {
    return managedEngineUrl ? normalizeEndpoint(managedEngineUrl).replace(/\/backend\/?$/, '') : '';
  }

  const base = normalizeEndpoint(settings.omniEngineUrl);
  return base.replace(/\/backend\/?$/, '');
}

export async function checkOmniBackendStatus(
  settings: AppSettings,
  options: { managedEngineUrl?: string | null; activeSession?: ActiveOmniSessionInfo | null } = {}
): Promise<OmniBackendStatus> {
  const activeSession = options.activeSession ?? null;
  const targetUrl = resolveBackendHttpBase(settings, options.managedEngineUrl);
  if (!targetUrl) {
    return {
      connected: false,
      mode: settings.runtimeMode,
      targetUrl: '',
      model: DEFAULT_OMNI_MODEL_ID,
      fcEnabled: settings.omniFcEnabled,
      activeSession,
      error:
        settings.runtimeMode === 'managed'
          ? 'Managed local engine is not running. Start it in Settings → Connection or switch to External Engine.'
          : 'No omni endpoint configured.'
    };
  }

  const probePath = settings.runtimeMode === 'external-gateway' ? '/v1/models' : '/health';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const headers: Record<string, string> = {};
    if (settings.runtimeMode === 'external-gateway' && settings.omniApiKey) {
      headers.Authorization = `Bearer ${settings.omniApiKey}`;
    }
    const resp = await fetch(`${targetUrl}${probePath}`, { method: 'GET', headers, signal: controller.signal });
    if (!resp.ok) {
      return {
        connected: false,
        mode: settings.runtimeMode,
        targetUrl,
        model: DEFAULT_OMNI_MODEL_ID,
        fcEnabled: settings.omniFcEnabled,
        activeSession,
        error: `Endpoint returned HTTP ${resp.status}.`
      };
    }
    return {
      connected: true,
      mode: settings.runtimeMode,
      targetUrl,
      model: DEFAULT_OMNI_MODEL_ID,
      fcEnabled: settings.omniFcEnabled,
      activeSession
    };
  } catch (err) {
    const msg =
      err instanceof Error && err.name === 'AbortError'
        ? 'Connection timed out.'
        : `Could not reach MiniCPM-o 5.5 at ${targetUrl}.`;
    return {
      connected: false,
      mode: settings.runtimeMode,
      targetUrl,
      model: DEFAULT_OMNI_MODEL_ID,
      fcEnabled: settings.omniFcEnabled,
      activeSession,
      error: msg
    };
  } finally {
    clearTimeout(timer);
  }
}

export function buildNormalizedSessionInit(options: {
  rawPayload?: Record<string, unknown>;
  systemPrompt: string;
  modality: 'audio' | 'omni';
  fcEnabled: boolean;
  tools?: UnifiedTool[];
  generateAudio?: boolean;
  refAudioBase64?: string;
}): Record<string, unknown> {
  const base: Record<string, unknown> = options.rawPayload ? { ...options.rawPayload } : {};
  delete base.session_id;
  for (const key of Object.keys(base)) {
    if (VOICE_KEYS.has(key) || key.startsWith('ref_audio')) {
      delete base[key];
    }
  }

  base.mode = 'full_duplex';
  base.input_mode = options.modality;

  if (options.fcEnabled) {
    for (const key of Object.keys(base)) {
      if (FC_FORBIDDEN_LEGACY_KEYS.has(key) || key.startsWith('ref_audio')) {
        delete base[key];
      }
    }
    base.fc_duplex = true;
    base.generate_audio = options.generateAudio ?? true;
    if (options.refAudioBase64) {
      base.tts_prompt_audio = {
        source: 'base64',
        format: 'wav',
        data: options.refAudioBase64
      };
    }
    const openAiTools = options.tools && options.tools.length > 0 ? toOpenAiTools(options.tools) : [];
    base.system = {
      segments: [{ kind: 'text', text: options.systemPrompt }],
      tools: openAiTools
    };
  } else {
    base.fc_duplex = false;
    base.use_tts = options.generateAudio ?? true;
    base.system_prompt = options.systemPrompt;
    if (options.refAudioBase64) {
      base.ref_audio_base64 = options.refAudioBase64;
      base.tts_ref_audio_base64 = options.refAudioBase64;
    }
  }

  return base;
}

export function wrapFcUpstreamEvent(event: Record<string, unknown>): Record<string, unknown> | null {
  const rawType = typeof event.type === 'string' ? event.type : '';
  let bare = '';
  if (FC_UPSTREAM_TYPES.has(rawType)) {
    bare = rawType;
  } else if (rawType.startsWith('input.') && FC_UPSTREAM_TYPES.has(rawType.slice('input.'.length))) {
    bare = rawType.slice('input.'.length);
  } else {
    return null;
  }
  const input: Record<string, unknown> = { ...event, type: bare };
  return { type: 'input.append', input };
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function makeErrorEvent(code: string, message: string, errorType = 'server_error'): Record<string, unknown> {
  return {
    type: 'error',
    error: { code, message, type: errorType }
  };
}

interface PendingToolApproval {
  toolCallId: string;
  serverId?: string;
  originalToolName: string;
  timer: NodeJS.Timeout;
  resolve: (result: { approved: boolean; timedOut?: boolean }) => void;
}

interface PendingPhotoRequest {
  resolve: (imageBase64: string | null) => void;
  timer: NodeJS.Timeout;
}

interface ActiveSessionHandle {
  info: ActiveOmniSessionInfo;
  clientWs: WebSocket;
  backendWs: WebSocket | null;
  backendHttpBase: string;
  backendSessionId: string;
  messages: StoredChatMessage[];
  pendingToolCalls: StoredToolCall[];
  currentResponseId: string | null;
  currentAssistantText: string;
  lastVideoFrameBase64: string | null;
  pendingPhotoRequests: Map<string, PendingPhotoRequest>;
  toolMap: Map<string, UnifiedTool>;
  pendingApprovals: Map<string, PendingToolApproval>;
  closing: boolean;
  close: (reason: string) => Promise<void>;
}

export interface OmniBridgeDeps {
  loadSettings: () => Promise<AppSettings>;
  loadMcpConfig: () => Promise<McpConfig>;
  mcpManager: McpManager;
  getManagedEngineUrl: () => string | null;
  setToolConfirmOverride?: (serverId: string, toolName: string, requireConfirm: boolean) => Promise<void>;
  toolConfirmTimeoutMs?: number;
}

export class OmniBridgeManager {
  private readonly wss = new WebSocketServer({ noServer: true });
  private active: ActiveSessionHandle | null = null;
  private textTurnBusy = false;

  constructor(private readonly deps: OmniBridgeDeps) {}

  getActiveSessionInfo(): ActiveOmniSessionInfo | null {
    return this.active ? { ...this.active.info } : null;
  }

  isBusy(): boolean {
    return this.active !== null || this.textTurnBusy;
  }

  async forceCloseActive(reason = 'force_closed'): Promise<boolean> {
    if (!this.active) return false;
    const session = this.active;
    this.active = null;
    await session.close(reason);
    return true;
  }

  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    source: 'local' | 'lan'
  ): void {
    const reqUrl = new URL(req.url ?? OMNI_WS_PATH, 'http://127.0.0.1');
    if (reqUrl.pathname !== OMNI_WS_PATH) {
      socket.destroy();
      return;
    }

    const takeover = reqUrl.searchParams.get('takeover') === '1';
    const requestedChatId = reqUrl.searchParams.get('chatId') || undefined;
    const requestedModality =
      reqUrl.searchParams.get('mode') === 'omni' ? 'omni' : 'audio';

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      void this.attachClient(ws, { source, takeover, chatId: requestedChatId, modality: requestedModality });
    });
  }

  async runTextTurn(
    messages: Array<{ role: 'user' | 'assistant'; content: string }>,
    options: {
      systemPrompt?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      onDelta?: (delta: string) => void;
    } = {}
  ): Promise<string> {
    if (this.active) {
      throw new OmniBusyError('A live voice or video session is currently using MiniCPM-o 5.5.');
    }
    if (this.textTurnBusy) {
      throw new OmniBusyError('Another text request is already running on MiniCPM-o 5.5.');
    }

    const settings = await this.deps.loadSettings();
    const wsUrl = resolveBackendWsUrl(settings, this.deps.getManagedEngineUrl());
    const backendHttpBase = resolveBackendHttpBase(settings, this.deps.getManagedEngineUrl());
    const systemPrompt =
      options.systemPrompt ??
      (await buildOmniSystemPrompt({
        modality: 'text',
        fcEnabled: false,
        language: settings.omniLanguage
      }));
    const timeoutMs = options.timeoutMs ?? 45_000;

    this.textTurnBusy = true;
    let backendSessionId = '';
    let ws: WebSocket | null = null;
    try {
      const headers: Record<string, string> = {};
      if (settings.runtimeMode === 'external-gateway' && settings.omniApiKey) {
        headers.Authorization = `Bearer ${settings.omniApiKey}`;
      }
      ws = new WebSocket(wsUrl, { headers });
      const socket = ws;

      const text = await new Promise<string>((resolve, reject) => {
        let settled = false;
        let initialized = false;
        let fullText = '';

        const finish = (err: Error | null, value?: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          if (err) reject(err);
          else resolve(value ?? fullText);
        };

        const onAbort = () => finish(new Error('Request aborted.'));
        options.signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(() => {
          finish(new Error(`Omni text turn timed out after ${Math.round(timeoutMs / 1000)}s.`));
        }, timeoutMs);

        socket.on('open', () => {
          sendJson(socket, {
            type: 'session.init',
            payload: {
              mode: 'turn_based',
              use_tts: false,
              system_prompt: systemPrompt
            }
          });
        });

        socket.on('message', (data) => {
          let event: Record<string, unknown>;
          try {
            event = JSON.parse(String(data)) as Record<string, unknown>;
          } catch {
            return;
          }
          const type = String(event.type ?? '');
          if (!initialized && (type === 'session.created' || type === 'initialized')) {
            initialized = true;
            if (typeof event.session_id === 'string') {
              backendSessionId = event.session_id;
            }
            const wireMessages = systemPrompt.trim()
              ? [
                  { role: 'system', content: systemPrompt },
                  ...messages.map((m) => ({ role: m.role, content: m.content }))
                ]
              : messages.map((m) => ({ role: m.role, content: m.content }));
            sendJson(socket, {
              type: 'input.append',
              input: {
                messages: wireMessages,
                streaming: true
              }
            });
            return;
          }
          if (type === 'response.output.delta') {
            const delta = (event.delta as Record<string, unknown> | undefined) ?? event;
            const kind = String(delta.kind ?? event.kind ?? '');
            const chunk =
              typeof event.text === 'string'
                ? event.text
                : typeof delta.text === 'string'
                  ? delta.text
                  : '';
            if (kind === 'text' && chunk) {
              fullText += chunk;
              options.onDelta?.(chunk);
            }
            return;
          }
          if (type === 'response.done') {
            const doneText =
              typeof event.text === 'string' && event.text.trim()
                ? event.text
                : fullText;
            finish(null, doneText.trim());
            return;
          }
          if (type === 'error') {
            const errObj = event.error as Record<string, unknown> | undefined;
            const msg = typeof errObj?.message === 'string' ? errObj.message : 'Omni backend error.';
            finish(new Error(msg));
            return;
          }
          if (type === 'session.closed') {
            finish(null, fullText.trim());
          }
        });

        socket.on('error', () => {
          finish(new OmniUnreachableError(`Could not connect to MiniCPM-o 5.5 at ${wsUrl}.`));
        });

        socket.on('close', () => {
          if (!settled) {
            if (fullText.trim()) finish(null, fullText.trim());
            else finish(new OmniUnreachableError(`Omni backend closed unexpectedly (${wsUrl}).`));
          }
        });
      });

      return text;
    } finally {
      this.textTurnBusy = false;
      if (ws) {
        try {
          if (ws.readyState === WebSocket.OPEN) {
            sendJson(ws, { type: 'session.close', reason: 'turn_complete' });
          }
          ws.close();
        } catch {
          // ignore close errors
        }
      }
      if (backendSessionId && backendHttpBase && settings.runtimeMode !== 'external-gateway') {
        void fetch(`${backendHttpBase}/sessions/${encodeURIComponent(backendSessionId)}/close`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'turn_complete' })
        }).catch(() => {});
      }
    }
  }

  private async attachClient(
    clientWs: WebSocket,
    opts: { source: 'local' | 'lan'; takeover: boolean; chatId?: string; modality: 'audio' | 'omni' }
  ): Promise<void> {
    if (this.active) {
      if (opts.takeover) {
        await this.forceCloseActive('taken_over');
      } else {
        sendJson(
          clientWs,
          makeErrorEvent(
            'session_busy',
            `A ${this.active.info.modality === 'omni' ? 'video' : 'voice'} session is already open on another tab or device.`,
            'conflict'
          )
        );
        clientWs.close(1013, 'session_busy');
        return;
      }
    }

    const sessionId = `marimo-${crypto.randomUUID().slice(0, 8)}`;
    const chatId =
      opts.chatId && /^[a-zA-Z0-9_-]{1,80}$/.test(opts.chatId)
        ? opts.chatId
        : `chat-${crypto.randomUUID().slice(0, 12)}`;

    let settings: AppSettings;
    let mcpConfig: McpConfig;
    try {
      [settings, mcpConfig] = await Promise.all([
        this.deps.loadSettings(),
        this.deps.loadMcpConfig()
      ]);
    } catch (err) {
      sendJson(clientWs, makeErrorEvent('config_error', err instanceof Error ? err.message : String(err)));
      clientWs.close(1011);
      return;
    }

    let wsUrl: string;
    let backendHttpBase: string;
    try {
      wsUrl = resolveBackendWsUrl(settings, this.deps.getManagedEngineUrl());
      backendHttpBase = resolveBackendHttpBase(settings, this.deps.getManagedEngineUrl());
    } catch (err) {
      sendJson(clientWs, makeErrorEvent('config_error', err instanceof Error ? err.message : String(err)));
      clientWs.close(1011);
      return;
    }

    const modality: 'audio' | 'omni' = opts.modality;
    const fcEnabled = settings.omniFcEnabled;
    const toolMap = new Map<string, UnifiedTool>();

    const info: ActiveOmniSessionInfo = {
      id: sessionId,
      chatId,
      modality,
      source: opts.source,
      startedAt: new Date().toISOString(),
      fcEnabled
    };

    const handle: ActiveSessionHandle = {
      info,
      clientWs,
      backendWs: null,
      backendHttpBase,
      backendSessionId: '',
      messages: [],
      pendingToolCalls: [],
      currentResponseId: null,
      currentAssistantText: '',
      lastVideoFrameBase64: null,
      pendingPhotoRequests: new Map(),
      toolMap,
      pendingApprovals: new Map(),
      closing: false,
      close: async (reason: string) => {
        if (handle.closing) return;
        handle.closing = true;
        for (const pending of handle.pendingApprovals.values()) {
          clearTimeout(pending.timer);
          pending.resolve({ approved: false });
        }
        handle.pendingApprovals.clear();
        for (const pendingPhoto of handle.pendingPhotoRequests.values()) {
          clearTimeout(pendingPhoto.timer);
          pendingPhoto.resolve(null);
        }
        handle.pendingPhotoRequests.clear();
        flushAssistantDraft(handle, { flushToolOnly: true });
        await persistSessionTranscript(handle);

        if (handle.backendWs) {
          try {
            if (handle.backendWs.readyState === WebSocket.OPEN) {
              sendJson(handle.backendWs, { type: 'session.close', reason });
            }
            handle.backendWs.close();
          } catch {
            // ignore
          }
          handle.backendWs = null;
        }
        if (handle.backendSessionId && handle.backendHttpBase && settings.runtimeMode !== 'external-gateway') {
          await fetch(`${handle.backendHttpBase}/sessions/${encodeURIComponent(handle.backendSessionId)}/close`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason })
          }).catch(() => {});
        }
        if (handle.clientWs.readyState === WebSocket.OPEN) {
          sendJson(handle.clientWs, {
            type: 'session.closed',
            session_id: handle.info.id,
            chat_id: handle.info.chatId,
            reason
          });
          handle.clientWs.close(1000, reason);
        }
        if (this.active === handle) {
          this.active = null;
        }
      }
    };

    this.active = handle;

    // Wait briefly for client's session.init message so modality/flags align cleanly.
    const clientInitTimer = setTimeout(() => {
      if (!handle.backendWs && !handle.closing) {
        void handle.close('init_timeout');
      }
    }, BACKEND_INIT_TIMEOUT_MS);
    clientInitTimer.unref?.();

    clientWs.on('message', (raw) => {
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        sendJson(clientWs, makeErrorEvent('invalid_json', 'Invalid JSON frame.', 'client_error'));
        return;
      }
      const type = String(event.type ?? '');

      if (type === 'marimo.tool_confirm') {
        const toolCallId = String(event.tool_call_id ?? '');
        const decision = String(event.decision ?? 'deny');
        const pending = handle.pendingApprovals.get(toolCallId);
        if (pending) {
          handle.pendingApprovals.delete(toolCallId);
          clearTimeout(pending.timer);
          if (decision === 'always' && pending.serverId && this.deps.setToolConfirmOverride) {
            void this.deps.setToolConfirmOverride(pending.serverId, pending.originalToolName, false);
            const tool = Array.from(handle.toolMap.values()).find(
              (t) => t.serverId === pending.serverId && (t.originalName ?? t.displayName) === pending.originalToolName
            );
            if (tool) tool.requireConfirm = false;
          }
          pending.resolve({ approved: decision === 'allow' || decision === 'always' });
        }
        return;
      }

      if (type === 'marimo.photo_response') {
        const requestId = String(event.request_id ?? '');
        const pending = handle.pendingPhotoRequests.get(requestId);
        if (pending) {
          handle.pendingPhotoRequests.delete(requestId);
          clearTimeout(pending.timer);
          const img = typeof event.image_base64 === 'string' && event.image_base64.trim()
            ? event.image_base64.trim()
            : null;
          pending.resolve(img);
        }
        return;
      }

      if (type === 'marimo.user_caption') {
        const text = typeof event.text === 'string' ? event.text.trim() : '';
        if (text) {
          flushAssistantDraft(handle);
          handle.messages.push({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            role: 'user',
            content: text
          });
          void persistSessionTranscript(handle);
        }
        return;
      }

      if (type === 'session.close') {
        void handle.close(typeof event.reason === 'string' ? event.reason : 'client_closed');
        return;
      }

      if (type === 'session.init') {
        if (handle.backendWs) return;
        clearTimeout(clientInitTimer);
        void this.startBackendSession(handle, settings, mcpConfig, wsUrl, event);
        return;
      }

      if (!handle.backendWs || handle.backendWs.readyState !== WebSocket.OPEN) {
        return;
      }

      if (type === 'input.append') {
        const inputObj = event.input && typeof event.input === 'object'
          ? (event.input as Record<string, unknown>)
          : undefined;
        if (inputObj && Array.isArray(inputObj.video_frames) && typeof inputObj.video_frames[0] === 'string' && inputObj.video_frames[0].trim()) {
          handle.lastVideoFrameBase64 = inputObj.video_frames[0].trim();
        }
        sendJson(handle.backendWs, event);
        return;
      }

      const wrapped = wrapFcUpstreamEvent(event);
      if (wrapped) {
        sendJson(handle.backendWs, wrapped);
      }
    });

    clientWs.on('close', () => {
      clearTimeout(clientInitTimer);
      void handle.close('client_disconnected');
    });

    clientWs.on('error', () => {
      clearTimeout(clientInitTimer);
      void handle.close('client_error');
    });
  }

  private async startBackendSession(
    handle: ActiveSessionHandle,
    settings: AppSettings,
    mcpConfig: McpConfig,
    wsUrl: string,
    clientInitEvent: Record<string, unknown>
  ): Promise<void> {
    const rawPayload =
      clientInitEvent.payload && typeof clientInitEvent.payload === 'object'
        ? (clientInitEvent.payload as Record<string, unknown>)
        : {};
    const requestedModality =
      rawPayload.input_mode === 'omni' || handle.info.modality === 'omni' ? 'omni' : 'audio';
    handle.info.modality = requestedModality;

    const [{ due }, installedSkills] = await Promise.all([
      listDueReminders().catch(() => ({ due: [] })),
      handle.info.fcEnabled ? listSkills().catch(() => []) : Promise.resolve([])
    ]);
    handle.toolMap.clear();
    if (handle.info.fcEnabled) {
      const activeTools = getActiveTools(this.deps.mcpManager, mcpConfig, {
        capturePhoto: (photoOpts) => this.captureSessionPhoto(handle, photoOpts),
        includePhoto: requestedModality === 'omni',
        includeSkills: installedSkills.length > 0
      });
      for (const tool of activeTools) {
        handle.toolMap.set(tool.name, tool);
      }
    }
    const mcpSection = handle.info.fcEnabled
      ? formatMcpRoutingSection(Array.from(handle.toolMap.values()), this.deps.mcpManager.getStatuses(mcpConfig))
      : undefined;
    const systemPrompt = await buildOmniSystemPrompt({
      mcpSection,
      dueReminders: due.map((r) => `${r.task} (due ${r.dueLabel})`),
      modality: requestedModality,
      fcEnabled: handle.info.fcEnabled,
      language: settings.omniLanguage
    });

    let refAudioBase64: string | undefined;
    if (settings.omniVoiceFile && settings.runtimeMode !== 'external-gateway') {
      const safeName = path.basename(settings.omniVoiceFile);
      try {
        const wavBuf = await fs.readFile(path.join(VOICES_DIR, safeName));
        if (wavBuf.length > 0) {
          refAudioBase64 = wavBuf.toString('base64');
        }
      } catch {
        // Ignore missing custom voice file and fall back to engine default.
      }
    }

    const normalizedPayload = buildNormalizedSessionInit({
      rawPayload,
      systemPrompt,
      modality: requestedModality,
      fcEnabled: handle.info.fcEnabled,
      tools: Array.from(handle.toolMap.values()),
      generateAudio:
        settings.omniUseTts && rawPayload.use_tts !== false && rawPayload.generate_audio !== false,
      refAudioBase64
    });

    const headers: Record<string, string> = {};
    if (settings.runtimeMode === 'external-gateway' && settings.omniApiKey) {
      headers.Authorization = `Bearer ${settings.omniApiKey}`;
    }

    const backendWs = new WebSocket(wsUrl, { headers });
    handle.backendWs = backendWs;

    const initTimeout = setTimeout(() => {
      if (!handle.closing && !handle.backendSessionId) {
        sendJson(handle.clientWs, makeErrorEvent('backend_init_timeout', 'Timed out waiting for MiniCPM-o 5.5 session.created.'));
        void handle.close('backend_init_timeout');
      }
    }, BACKEND_INIT_TIMEOUT_MS);
    initTimeout.unref?.();

    backendWs.on('open', () => {
      sendJson(backendWs, { type: 'session.init', payload: normalizedPayload });
    });

    backendWs.on('message', (data) => {
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(String(data)) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = String(event.type ?? '');

      if (type === 'session.created' || type === 'initialized') {
        clearTimeout(initTimeout);
        if (typeof event.session_id === 'string') {
          handle.backendSessionId = event.session_id;
        }
        sendJson(handle.clientWs, {
          ...event,
          chat_id: handle.info.chatId,
          marimo_fc_enabled: handle.info.fcEnabled,
          marimo_modality: handle.info.modality
        });
        return;
      }

      if (type === 'response.spoken.delta') {
        const unitIndex = typeof event.unit_index === 'number' ? event.unit_index : undefined;
        if (typeof event.audio === 'string' && event.audio) {
          sendJson(handle.clientWs, {
            type: 'response.output.delta',
            kind: 'audio',
            audio: event.audio,
            sample_rate: typeof event.sample_rate === 'number' ? event.sample_rate : 24_000,
            ...(unitIndex !== undefined ? { unit_index: unitIndex } : {})
          });
        }
        if (Array.isArray(event.steps)) {
          for (const rawStep of event.steps) {
            if (!rawStep || typeof rawStep !== 'object') continue;
            const step = rawStep as Record<string, unknown>;
            if (step.kind === 'text' && typeof step.text === 'string' && step.text) {
              const respId = 'fc-active';
              if (handle.currentResponseId && handle.currentResponseId !== respId) {
                flushAssistantDraft(handle);
              }
              handle.currentResponseId = respId;
              handle.currentAssistantText += step.text;
              sendJson(handle.clientWs, {
                type: 'response.output.delta',
                kind: 'text',
                text: step.text,
                ...(unitIndex !== undefined ? { unit_index: unitIndex } : {})
              });
            }
          }
        }
        return;
      }

      if (type === 'response.spoken.end') {
        const reason = typeof event.reason === 'string' ? event.reason : '';
        const unitIndex = typeof event.unit_index === 'number' ? event.unit_index : undefined;
        if (reason === 'listen') {
          sendJson(handle.clientWs, {
            type: 'response.output.delta',
            kind: 'listen',
            ...(unitIndex !== undefined ? { unit_index: unitIndex } : {})
          });
          return;
        }
        if (reason === 'turn_eos') {
          const finalText =
            handle.currentAssistantText.trim() ||
            (typeof event.full_text === 'string' ? event.full_text.trim() : '');
          if (finalText) {
            handle.currentAssistantText = finalText;
          }
          flushAssistantDraft(handle);
          void persistSessionTranscript(handle);
          sendJson(handle.clientWs, {
            type: 'response.done',
            text: finalText,
            ...(unitIndex !== undefined ? { unit_index: unitIndex } : {})
          });
        }
        return;
      }

      if (type === 'response.output.delta') {
        const delta = (event.delta as Record<string, unknown> | undefined) ?? event;
        const kind = String(delta.kind ?? event.kind ?? '');
        const text =
          typeof event.text === 'string'
            ? event.text
            : typeof delta.text === 'string'
              ? delta.text
              : '';
        if (kind === 'text' && text) {
          const respId = typeof event.response_id === 'string' ? event.response_id : 'active';
          if (handle.currentResponseId && handle.currentResponseId !== respId) {
            flushAssistantDraft(handle);
          }
          handle.currentResponseId = respId;
          handle.currentAssistantText += text;
        }
        sendJson(handle.clientWs, event);
        return;
      }

      if (type === 'response.done') {
        if (typeof event.text === 'string' && event.text.trim()) {
          handle.currentAssistantText = event.text;
        }
        flushAssistantDraft(handle);
        void persistSessionTranscript(handle);
        sendJson(handle.clientWs, event);
        return;
      }

      if (handle.info.fcEnabled && isToolCallEvent(event)) {
        void this.handleToolCall(handle, event);
        return;
      }

      if (type === 'session.closed') {
        clearTimeout(initTimeout);
        sendJson(handle.clientWs, { ...event, chat_id: handle.info.chatId });
        void handle.close(typeof event.reason === 'string' ? event.reason : 'backend_closed');
        return;
      }

      sendJson(handle.clientWs, event);
    });

    backendWs.on('error', () => {
      clearTimeout(initTimeout);
      if (!handle.closing) {
        sendJson(
          handle.clientWs,
          makeErrorEvent(
            'backend_unreachable',
            `Could not reach MiniCPM-o 5.5 backend at ${wsUrl}. Start the engine or check Settings.`
          )
        );
        void handle.close('backend_unreachable');
      }
    });

    backendWs.on('close', () => {
      clearTimeout(initTimeout);
      if (!handle.closing) {
        void handle.close('backend_disconnected');
      }
    });
  }

  private async captureSessionPhoto(
    handle: ActiveSessionHandle,
    options: { label?: string; note?: string; saveNote?: boolean }
  ): Promise<CapturedPhotoInfo | null> {
    if (handle.closing) return null;

    let imageBase64: string | null = null;
    let source: 'fresh' | 'cached' = 'fresh';

    if (handle.info.modality === 'omni' && handle.clientWs.readyState === WebSocket.OPEN) {
      const requestId = `photo-${crypto.randomUUID().slice(0, 8)}`;
      imageBase64 = await new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => {
          handle.pendingPhotoRequests.delete(requestId);
          resolve(null);
        }, 2500);
        timer.unref?.();
        handle.pendingPhotoRequests.set(requestId, { resolve, timer });
        sendJson(handle.clientWs, {
          type: 'marimo.photo_request',
          request_id: requestId
        });
      });
    }

    if (!imageBase64 && handle.lastVideoFrameBase64) {
      imageBase64 = handle.lastVideoFrameBase64;
      source = 'cached';
    }

    if (!imageBase64) return null;

    const saved = await savePhotoFromBase64(imageBase64, {
      label: options.label,
      note: options.note,
      saveNote: options.saveNote
    });

    sendJson(handle.clientWs, {
      type: 'marimo.photo_saved',
      file: saved.file,
      url: `/api/photos/${encodeURIComponent(saved.filename)}`,
      label: options.label,
      source
    });

    return {
      file: saved.file,
      bytes: saved.bytes,
      ...(saved.noteFile ? { noteFile: saved.noteFile } : {}),
      source
    };
  }

  private async handleToolCall(
    handle: ActiveSessionHandle,
    event: Record<string, unknown>
  ): Promise<void> {
    const call =
      (event.call && typeof event.call === 'object' ? (event.call as Record<string, unknown>) : undefined) ??
      (event.tool_call && typeof event.tool_call === 'object'
        ? (event.tool_call as Record<string, unknown>)
        : undefined) ??
      event;
    const toolCallId = String(
      event.tool_call_id ?? call.id ?? call.tool_call_id ?? `call-${crypto.randomUUID().slice(0, 8)}`
    );
    if (typeof event.error === 'string' && event.error.trim() && !call.name) {
      const errText = `Tool call parse error: ${event.error.trim()}`;
      sendJson(handle.clientWs, {
        type: 'marimo.tool_result',
        tool_call_id: toolCallId,
        tool_name: 'unknown',
        status: 'error',
        result: errText
      });
      if (handle.backendWs?.readyState === WebSocket.OPEN) {
        sendJson(handle.backendWs, {
          type: 'input.append',
          input: { type: 'tool_result', tool_call_id: toolCallId, content: errText }
        });
      }
      return;
    }
    const toolName = String(call.name ?? '');
    let args: Record<string, unknown> = {};
    if (call.arguments && typeof call.arguments === 'object') {
      args = call.arguments as Record<string, unknown>;
    } else if (typeof call.arguments === 'string') {
      try {
        args = JSON.parse(call.arguments) as Record<string, unknown>;
      } catch {
        args = {};
      }
    }

    const tool = handle.toolMap.get(toolName);
    if (!tool) {
      if (handle.backendWs?.readyState === WebSocket.OPEN) {
        sendJson(handle.backendWs, {
          type: 'input.append',
          input: {
            type: 'tool_result',
            tool_call_id: toolCallId,
            content: `Error: Unknown or disabled tool "${toolName}".`
          }
        });
      }
      return;
    }

    let approved = true;
    let timedOut = false;
    if (tool.requireConfirm) {
      sendJson(handle.clientWs, {
        type: 'marimo.tool_confirm_request',
        tool_call_id: toolCallId,
        tool_name: tool.displayName,
        server_name: tool.serverName,
        source: tool.source,
        arguments: args
      });
      const timeoutMs = this.deps.toolConfirmTimeoutMs ?? DEFAULT_TOOL_CONFIRM_TIMEOUT_MS;
      const decision = await new Promise<{ approved: boolean; timedOut?: boolean }>((resolve) => {
        const timer = setTimeout(() => {
          handle.pendingApprovals.delete(toolCallId);
          resolve({ approved: false, timedOut: true });
        }, timeoutMs);
        timer.unref?.();
        handle.pendingApprovals.set(toolCallId, {
          toolCallId,
          serverId: tool.serverId,
          originalToolName: tool.originalName ?? tool.displayName,
          timer,
          resolve
        });
      });
      approved = decision.approved;
      timedOut = Boolean(decision.timedOut);
    }

    let resultContent: string;
    let status: 'completed' | 'denied' | 'error' = 'completed';
    if (!approved) {
      resultContent = timedOut
        ? 'Tool confirmation timed out; request was declined.'
        : 'User declined this tool call.';
      status = 'denied';
    } else {
      try {
        resultContent = await tool.execute(args);
      } catch (err) {
        resultContent = `Tool error: ${err instanceof Error ? err.message : String(err)}`;
        status = 'error';
      }
    }

    const boundedBackendResult =
      resultContent.length > MAX_LIVE_TOOL_RESULT_CHARS
        ? `${resultContent.slice(0, MAX_LIVE_TOOL_RESULT_CHARS).trimEnd()}\n...(truncated for live audio)`
        : resultContent;

    const compactResult =
      resultContent.length > 500 ? `${resultContent.slice(0, 497)}...` : resultContent;
    handle.pendingToolCalls.push({
      toolCallId,
      toolName: tool.displayName,
      ...(tool.serverName ? { serverName: tool.serverName } : {}),
      source: tool.source,
      arguments: args,
      status,
      result: compactResult
    });

    sendJson(handle.clientWs, {
      type: 'marimo.tool_result',
      tool_call_id: toolCallId,
      tool_name: tool.displayName,
      ...(tool.serverName ? { server_name: tool.serverName } : {}),
      source: tool.source,
      status,
      result: resultContent
    });

    if (handle.backendWs?.readyState === WebSocket.OPEN) {
      sendJson(handle.backendWs, {
        type: 'input.append',
        input: {
          type: 'tool_result',
          tool_call_id: toolCallId,
          content: boundedBackendResult
        }
      });
    }
  }
}

function isToolCallEvent(event: Record<string, unknown>): boolean {
  const type = String(event.type ?? '');
  return type === 'response.tool_call.done' || type === 'response.tool_call' || type === 'tool_call';
}

function flushAssistantDraft(
  handle: ActiveSessionHandle,
  options: { flushToolOnly?: boolean } = {}
): void {
  const text = handle.currentAssistantText.trim();
  const toolCalls =
    handle.pendingToolCalls.length > 0 && (text || options.flushToolOnly)
      ? handle.pendingToolCalls.splice(0)
      : undefined;
  if (!text && !toolCalls) return;
  handle.messages.push({
    id: `msg-${crypto.randomUUID().slice(0, 8)}`,
    role: 'assistant',
    content: text,
    ...(toolCalls ? { toolCalls } : {})
  });
  handle.currentAssistantText = '';
  handle.currentResponseId = null;
}

async function persistSessionTranscript(handle: ActiveSessionHandle): Promise<void> {
  if (handle.messages.length === 0) return;
  const mode: ChatMode = handle.info.modality === 'omni' ? 'omni' : 'voice';
  try {
    await saveChat({
      id: handle.info.chatId,
      mode,
      messages: handle.messages
    });
  } catch {
    // Do not interrupt active audio session on disk write errors.
  }
}
