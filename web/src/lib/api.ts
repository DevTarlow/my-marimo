declare global {
  interface Window {
    __MARIMO_API_URL__?: string;
    __TAURI_INTERNALS__?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
      transformCallback?: (callback: (event: unknown) => void, once?: boolean) => number;
      unregisterCallback?: (callbackId: number) => void;
    };
    __TAURI_EVENT_PLUGIN_INTERNALS__?: {
      unregisterListener?: (event: string, handlerId: number) => void;
    };
  }
}

export function getApiBaseUrl(): string {
  const injected =
    typeof window !== 'undefined' && typeof window.__MARIMO_API_URL__ === 'string'
      ? window.__MARIMO_API_URL__.trim()
      : '';
  const raw = injected || import.meta.env.VITE_API_URL || 'http://127.0.0.1:3456';
  return raw.replace(/\/+$/, '');
}

export interface SamplingOverrides {
  temperature?: number;
  top_p?: number;
  top_k?: number;
  min_p?: number;
  presence_penalty?: number;
  repetition_penalty?: number;
}

export type NotificationSound = 'chime' | 'bell' | 'soft-ping' | 'none';
export type GrowthFeedbackMode = 'review' | 'auto-summary' | 'quiet';
export type ReflectionDetailLevel = 'concise' | 'detailed';
export type RuntimeMode = 'external' | 'managed';
export type ModelProviderId = 'huggingface' | 'modelscope';

export interface AppSettings {
  runtimeMode: RuntimeMode;
  managedModelPath: string;
  onboardingCompleted: boolean;
  endpoint: string;
  model: string;
  contextLimitTokens: number;
  enableThinking: boolean;
  noThinkPrefill: boolean;
  useCustomSampling: boolean;
  samplingOverrides: SamplingOverrides;
  theme: 'light' | 'dark-moss';
  alwaysOnTop: boolean;
  devFineTuneCapture: boolean;
  activeLoraAdapter: string;
  growthFeedbackMode: GrowthFeedbackMode;
  reflectionDetail: ReflectionDetailLevel;
  reminderAlertsEnabled: boolean;
  muteReminderSound: boolean;
  notificationSound: NotificationSound;
  notificationVolume: number;
}

export interface LlmStatus {
  connected: boolean;
  endpoint: string;
  model: string;
  models: string[];
  error?: string;
}

export interface HealthInfo {
  ok: boolean;
  activeToolCount: number;
  builtinToolCount: number;
  mcpToolCount: number;
  promptOverheadTokens?: number;
  corePromptTokens?: number;
}

export interface MemoryFileEntry {
  path: string;
  label: string;
  kind: 'core' | 'note';
}

export interface McpServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  requireConfirm: boolean;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabledTools: Record<string, boolean>;
  toolConfirmOverrides?: Record<string, boolean>;
}

export interface DiscoveredMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  enabled: boolean;
  requireConfirm: boolean;
}

export interface McpServerStatus {
  id: string;
  name: string;
  enabled: boolean;
  requireConfirm: boolean;
  transport: 'stdio' | 'http';
  connected: boolean;
  instructions?: string;
  error?: string;
  tools: DiscoveredMcpTool[];
}

export interface McpStateResponse {
  config: { servers: McpServerConfig[] };
  statuses: McpServerStatus[];
  activeToolCount: number;
  builtinToolCount: number;
  mcpToolCount: number;
}

export interface ChatTurnMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AttachedTextFile {
  name: string;
  content: string;
}

export type ChatStreamEvent =
  | { type: 'run_started'; data: { runId: string; enableThinking: boolean; trimmedCount?: number } }
  | { type: 'thinking'; data: { text: string } }
  | { type: 'token'; data: { text: string } }
  | {
      type: 'tool_confirm_required';
      data: {
        runId: string;
        toolCallId: string;
        toolName: string;
        originalToolName?: string;
        serverId?: string;
        serverName?: string;
        arguments: Record<string, unknown>;
      };
    }
  | {
      type: 'tool_start';
      data: {
        toolCallId: string;
        toolName: string;
        serverName?: string;
        source: 'builtin' | 'mcp';
        arguments: Record<string, unknown>;
      };
    }
  | {
      type: 'tool_result';
      data: {
        toolCallId: string;
        toolName: string;
        serverName?: string;
        status: 'completed' | 'denied' | 'error';
        result: string;
        writtenFile?: string;
      };
    }
  | { type: 'error'; data: { message: string; code?: string; endpoint?: string } }
  | { type: 'done'; data: { runId: string; maxRoundsReached?: boolean } };

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {})
    }
  });

  if (!resp.ok) {
    const errBody = (await resp.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Request failed (${resp.status})`);
  }

  return resp.json() as Promise<T>;
}

export function getHealth(): Promise<HealthInfo> {
  return requestJson<HealthInfo>('/api/health');
}

export function getLlmStatus(): Promise<LlmStatus> {
  return requestJson<LlmStatus>('/api/llm/status');
}

export function getSettings(): Promise<AppSettings> {
  return requestJson<AppSettings>('/api/settings');
}

export function updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  return requestJson<AppSettings>('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(patch)
  });
}

export function getMemoryList(): Promise<{ files: MemoryFileEntry[] }> {
  return requestJson<{ files: MemoryFileEntry[] }>('/api/memory');
}

export function getMemoryFile(
  filePath: string
): Promise<{ path: string; content: string; isDefault?: boolean }> {
  const params = new URLSearchParams({ path: filePath });
  return requestJson<{ path: string; content: string; isDefault?: boolean }>(
    `/api/memory/file?${params.toString()}`
  );
}

export function saveMemoryFile(
  filePath: string,
  content: string
): Promise<{ ok: boolean; path: string; isDefault?: boolean }> {
  return requestJson<{ ok: boolean; path: string; isDefault?: boolean }>('/api/memory/file', {
    method: 'PUT',
    body: JSON.stringify({ path: filePath, content })
  });
}

export function restoreDefaultSoul(): Promise<{ ok: boolean; file: string; content: string }> {
  return requestJson<{ ok: boolean; file: string; content: string }>(
    '/api/soul/restore-default',
    {
      method: 'POST'
    }
  );
}

export interface ScheduledReminder {
  id: string;
  rawLine: string;
  task: string;
  dueLabel: string;
  dueTimestamp: number;
}

export interface DueRemindersResponse {
  due: ScheduledReminder[];
  newlyDue: ScheduledReminder[];
}

export interface GroundedGreetingResponse {
  greeting: string | null;
  dueCount: number;
  yesterdayFile?: string;
}

export function clearCompletedReminders(): Promise<{
  ok: boolean;
  file: string;
  removedCount: number;
  content: string;
}> {
  return requestJson<{ ok: boolean; file: string; removedCount: number; content: string }>(
    '/api/reminders/clear-completed',
    {
      method: 'POST'
    }
  );
}

export function getDueReminders(): Promise<DueRemindersResponse> {
  return requestJson<DueRemindersResponse>('/api/reminders/due');
}

export function completeReminderDirect(query: string): Promise<{ ok: boolean; status: string }> {
  return requestJson<{ ok: boolean; status: string }>('/api/reminders/complete', {
    method: 'POST',
    body: JSON.stringify({ query })
  });
}

export function snoozeReminderDirect(
  query: string,
  minutes = 15
): Promise<{ ok: boolean; status: string; dueLabel?: string }> {
  return requestJson<{ ok: boolean; status: string; dueLabel?: string }>('/api/reminders/snooze', {
    method: 'POST',
    body: JSON.stringify({ query, minutes })
  });
}

export interface CompanionStats {
  totalNotes: number;
  totalChats: number;
  memoryFactsCount: number;
  voiceCuesCount: number;
  daysActive: number;
}

export function getCompanionStats(): Promise<CompanionStats> {
  return requestJson<CompanionStats>('/api/companion/stats');
}

export function getGreeting(): Promise<GroundedGreetingResponse> {
  return requestJson<GroundedGreetingResponse>('/api/greeting');
}

export function getMcpState(): Promise<McpStateResponse> {
  return requestJson<McpStateResponse>('/api/mcp');
}

export function saveMcpConfig(config: { servers: McpServerConfig[] }): Promise<McpStateResponse> {
  return requestJson<McpStateResponse>('/api/mcp', {
    method: 'PUT',
    body: JSON.stringify(config)
  });
}

export function refreshMcp(): Promise<McpStateResponse> {
  return requestJson<McpStateResponse>('/api/mcp/refresh', {
    method: 'POST'
  });
}

export function confirmToolCall(
  runId: string,
  toolCallId: string,
  approved: boolean,
  alwaysAllow = false
): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>('/api/chat/confirm', {
    method: 'POST',
    body: JSON.stringify({ runId, toolCallId, approved, alwaysAllow })
  });
}

export async function abortChatRun(runId: string): Promise<void> {
  try {
    await fetch(`${getApiBaseUrl()}/api/chat/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId }),
      keepalive: true
    });
  } catch {
    // ignore network error during abort
  }
}

export function wrapUpChat(
  messages: ChatTurnMessage[]
): Promise<{ ok: boolean; file: string; entry: string; summary: string }> {
  return requestJson<{ ok: boolean; file: string; entry: string; summary: string }>(
    '/api/chat/wrap-up',
    {
      method: 'POST',
      body: JSON.stringify({ messages })
    }
  );
}

export interface StoredChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  attachmentName?: string;
  toolCalls?: Array<{
    toolCallId: string;
    runId?: string;
    toolName: string;
    serverName?: string;
    source?: 'builtin' | 'mcp';
    arguments: Record<string, unknown>;
    status: 'pending_confirm' | 'running' | 'completed' | 'denied' | 'error';
    result?: string;
  }>;
  savedFiles?: string[];
}

export interface ChatThread {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  reflectedAt?: string;
  messages: StoredChatMessage[];
}

export interface ChatThreadSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  reflectedAt?: string;
  messageCount: number;
  preview: string;
}

export interface ChatSearchMatch {
  chatId: string;
  title: string;
  updatedAt: string;
  role: 'user' | 'assistant';
  snippet: string;
  score: number;
}

export function getChats(): Promise<{ chats: ChatThreadSummary[] }> {
  return requestJson<{ chats: ChatThreadSummary[] }>('/api/chats');
}

export function searchChats(query: string): Promise<{ matches: ChatSearchMatch[] }> {
  const params = new URLSearchParams({ q: query });
  return requestJson<{ matches: ChatSearchMatch[] }>(
    `/api/chats/search?${params.toString()}`
  );
}

export function getChat(id: string): Promise<{ chat: ChatThread }> {
  return requestJson<{ chat: ChatThread }>(`/api/chats/${encodeURIComponent(id)}`);
}

export function saveChatThread(
  id: string,
  payload: {
    title?: string;
    createdAt?: string;
    reflectedAt?: string;
    messages: StoredChatMessage[];
  }
): Promise<{ ok: boolean; chat: ChatThread }> {
  return requestJson<{ ok: boolean; chat: ChatThread }>(`/api/chats/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(payload)
  });
}

export function deleteChatThread(id: string): Promise<{ ok: boolean; deleted: boolean }> {
  return requestJson<{ ok: boolean; deleted: boolean }>(`/api/chats/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  });
}

export interface ReflectionOutcome {
  ok: boolean;
  mode: GrowthFeedbackMode;
  dailyNoteFile?: string;
  dailySummary: string[];
  proposedMemoryFacts: string[];
  proposedVoiceCues: string[];
  appliedMemoryFacts: string[];
  appliedVoiceCues: string[];
  previousMemoryContent?: string;
  previousVoiceContent?: string;
}

export function reflectChat(
  messages: ChatTurnMessage[],
  chatId?: string
): Promise<ReflectionOutcome> {
  return requestJson<ReflectionOutcome>('/api/chat/reflect', {
    method: 'POST',
    body: JSON.stringify({ messages, chatId })
  });
}

export function applyReflection(
  memoryFacts: string[],
  voiceCues: string[]
): Promise<{
  ok: boolean;
  appliedMemoryFacts: string[];
  appliedVoiceCues: string[];
  previousMemoryContent: string;
  previousVoiceContent: string;
}> {
  return requestJson('/api/reflection/apply', {
    method: 'POST',
    body: JSON.stringify({ memoryFacts, voiceCues })
  });
}

export function undoReflection(
  previousMemoryContent?: string,
  previousVoiceContent?: string
): Promise<{ ok: boolean }> {
  return requestJson('/api/reflection/undo', {
    method: 'POST',
    body: JSON.stringify({ previousMemoryContent, previousVoiceContent })
  });
}

export interface TrainingStats {
  sftCount: number;
  dpoCount: number;
  adapters: string[];
}

export interface WarmupResult {
  ok: boolean;
  warmed: boolean;
  skipped?: boolean;
  elapsedMs: number;
  backend: 'llama-server' | 'openai-compat' | 'none';
  error?: string;
}

export function warmupLlm(force = false): Promise<WarmupResult> {
  return requestJson<WarmupResult>('/api/warmup', {
    method: 'POST',
    body: JSON.stringify({ force })
  });
}

// ── Managed llama-server runtime, onboarding, and adapter APIs ─────────────

export interface ModelPreset {
  id: string;
  label: string;
  filename: string;
  approxBytes: number;
  description: string;
  urls: Record<ModelProviderId, string>;
}

export interface LocalModelEntry {
  name: string;
  path: string;
  sizeBytes: number;
  modifiedAt: string;
  source: 'managed-dir' | 'registered';
}

export interface AdapterListItem {
  name: string;
  path: string;
  displayName: string;
  aliases: string[];
  sizeBytes: number;
  preloaded: boolean;
}

export interface DownloadProgress {
  active: boolean;
  phase: 'idle' | 'start' | 'transfer' | 'done' | 'error' | 'cancelled';
  filename?: string;
  provider?: ModelProviderId;
  bytesDone: number;
  bytesTotal: number;
  error?: string;
  path?: string;
}

export interface BackendInfo {
  available: Array<'metal' | 'cuda' | 'vulkan' | 'cpu'>;
  recommended: 'metal' | 'cuda' | 'vulkan' | 'cpu';
}

export interface EnvCheckResult {
  dataDir: string;
  dataDirWritable: boolean;
  freeBytes: number | null;
  llamaServerFound: boolean;
  llamaServerPath: string | null;
  llamaRelease: LlamaReleaseAsset | null;
  backend: BackendInfo;
  modelCount: number;
  adapterCount: number;
  platform: string;
  arch: string;
}

export interface LlamaReleaseAsset {
  tag: string;
  asset: string;
  url: string;
  archiveType: 'tar.gz' | 'zip';
  backend: 'metal' | 'cuda' | 'vulkan' | 'cpu';
  approxBytes: number;
}

export interface LlamaInstallProgress {
  active: boolean;
  phase: 'idle' | 'start' | 'transfer' | 'extracting' | 'done' | 'error' | 'cancelled';
  tag?: string;
  asset?: string;
  backend?: 'metal' | 'cuda' | 'vulkan' | 'cpu';
  bytesDone: number;
  bytesTotal: number;
  error?: string;
  path?: string;
}

export interface ManagedLlamaStatus {
  found: boolean;
  binaryPath: string | null;
  running: boolean;
  port: number | null;
  endpoint: string | null;
  modelPath: string | null;
  modelName: string | null;
  loadedAdapters: string[];
  backend: BackendInfo;
  lastStderr: string[];
}

export interface RuntimeStatusResponse {
  mode: RuntimeMode;
  managedModelPath: string;
  onboardingCompleted: boolean;
  presets: ModelPreset[];
  llamaServer: ManagedLlamaStatus;
  llamaRelease: LlamaReleaseAsset | null;
  llamaInstall: LlamaInstallProgress;
  models: LocalModelEntry[];
  adapters: AdapterListItem[];
  download: DownloadProgress;
}

export function getEnvCheck(): Promise<EnvCheckResult> {
  return requestJson<EnvCheckResult>('/api/runtime/env-check');
}

export function getRuntimeStatus(): Promise<RuntimeStatusResponse> {
  return requestJson<RuntimeStatusResponse>('/api/runtime/status');
}

export function setRuntimeMode(
  mode: RuntimeMode,
  endpoint?: string
): Promise<{ ok: boolean; settings: AppSettings; llamaServer: ManagedLlamaStatus }> {
  return requestJson('/api/runtime/mode', {
    method: 'POST',
    body: JSON.stringify({ mode, endpoint })
  });
}

export function startManagedRuntime(
  modelPath?: string
): Promise<{ ok: boolean; settings: AppSettings; llamaServer: ManagedLlamaStatus }> {
  return requestJson('/api/runtime/start', {
    method: 'POST',
    body: JSON.stringify({ modelPath })
  });
}

export function stopManagedRuntime(): Promise<{ ok: boolean; llamaServer: ManagedLlamaStatus }> {
  return requestJson('/api/runtime/stop', { method: 'POST' });
}

export function registerLocalModelPath(
  modelPath: string
): Promise<{ ok: boolean; model: LocalModelEntry; settings: AppSettings }> {
  return requestJson('/api/runtime/models/register', {
    method: 'POST',
    body: JSON.stringify({ path: modelPath })
  });
}

export function cancelModelDownload(): Promise<{ ok: boolean; cancelled: boolean }> {
  return requestJson('/api/runtime/models/download/cancel', { method: 'POST' });
}

export function cancelLlamaInstall(): Promise<{ ok: boolean; cancelled: boolean }> {
  return requestJson('/api/runtime/llama/install/cancel', { method: 'POST' });
}

export async function installLlamaServer(
  params: {
    backend?: 'metal' | 'cuda' | 'vulkan' | 'cpu' | 'auto';
    tag?: string;
  },
  onProgress: (progress: LlamaInstallProgress) => void,
  signal?: AbortSignal
): Promise<string> {
  const resp = await fetch(`${getApiBaseUrl()}/api/runtime/llama/install`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal
  });

  if (!resp.ok || !resp.body) {
    const errText = await resp.text().catch(() => '');
    throw new Error(errText || `llama-server install failed (${resp.status})`);
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let installedPath = '';
  let streamError = '';

  const dispatch = (rawBlock: string) => {
    const lines = rawBlock.split(/\r?\n/);
    let eventType = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) eventType = line.slice('event:'.length).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trim());
    }
    if (dataLines.length === 0) return;
    try {
      const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
      if (eventType === 'progress') {
        onProgress(parsed as unknown as LlamaInstallProgress);
      } else if (eventType === 'done' && typeof parsed.path === 'string') {
        installedPath = parsed.path;
      } else if (eventType === 'error' && typeof parsed.message === 'string') {
        streamError = parsed.message;
      }
    } catch {
      // ignore malformed SSE JSON
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      if (block.trim()) dispatch(block);
    }
  }
  if (buffer.trim()) dispatch(buffer);

  if (streamError) {
    throw new Error(streamError);
  }
  if (!installedPath) {
    throw new Error('llama-server installation ended without a binary path.');
  }
  return installedPath;
}

export async function downloadModelPreset(
  params: {
    presetId?: string;
    provider?: ModelProviderId;
    url?: string;
    filename?: string;
  },
  onProgress: (progress: DownloadProgress) => void,
  signal?: AbortSignal
): Promise<string> {
  const resp = await fetch(`${getApiBaseUrl()}/api/runtime/models/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal
  });

  if (!resp.ok || !resp.body) {
    const errText = await resp.text().catch(() => '');
    throw new Error(errText || `Download failed (${resp.status})`);
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let savedPath = '';
  let streamError = '';

  const dispatch = (rawBlock: string) => {
    const lines = rawBlock.split(/\r?\n/);
    let eventType = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) eventType = line.slice('event:'.length).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trim());
    }
    if (dataLines.length === 0) return;
    try {
      const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
      if (eventType === 'progress') {
        onProgress(parsed as unknown as DownloadProgress);
      } else if (eventType === 'done' && typeof parsed.path === 'string') {
        savedPath = parsed.path;
      } else if (eventType === 'error' && typeof parsed.message === 'string') {
        streamError = parsed.message;
      }
    } catch {
      // ignore malformed SSE JSON
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      if (block.trim()) dispatch(block);
    }
  }
  if (buffer.trim()) dispatch(buffer);

  if (streamError) {
    throw new Error(streamError);
  }
  if (!savedPath) {
    throw new Error('Download ended without a saved model path.');
  }
  return savedPath;
}

export function reloadManagedAdapters(): Promise<{
  ok: boolean;
  reloaded: boolean;
  llamaServer: ManagedLlamaStatus;
}> {
  return requestJson('/api/runtime/adapters/reload', { method: 'POST' });
}

export function listAdapters(): Promise<{
  adapters: AdapterListItem[];
  activeLoraAdapter: string;
}> {
  return requestJson('/api/adapters');
}

export async function uploadAdapterGguf(
  file: File,
  options?: { displayName?: string; aliases?: string }
): Promise<{ ok: boolean; adapter: AdapterListItem }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    'X-Adapter-Filename': file.name
  };
  if (options?.displayName?.trim()) {
    headers['X-Adapter-Display-Name'] = options.displayName.trim();
  }
  if (options?.aliases?.trim()) {
    headers['X-Adapter-Aliases'] = options.aliases.trim();
  }
  const resp = await fetch(`${getApiBaseUrl()}/api/adapters/upload`, {
    method: 'POST',
    headers,
    body: file
  });
  if (!resp.ok) {
    const body = (await resp.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `Adapter upload failed (${resp.status})`);
  }
  return (await resp.json()) as { ok: boolean; adapter: AdapterListItem };
}

export function updateAdapterMeta(
  name: string,
  patch: { displayName?: string; aliases?: string[] }
): Promise<{ ok: boolean }> {
  return requestJson(`/api/adapters/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: JSON.stringify(patch)
  });
}

export function deleteAdapter(name: string): Promise<{ ok: boolean; deleted: boolean }> {
  return requestJson(`/api/adapters/${encodeURIComponent(name)}`, { method: 'DELETE' });
}

export function completeOnboarding(): Promise<{ ok: boolean; settings: AppSettings }> {
  return requestJson('/api/runtime/onboarding/complete', { method: 'POST' });
}

export function resetOnboarding(): Promise<{ ok: boolean; settings: AppSettings }> {
  return requestJson('/api/runtime/onboarding/reset', { method: 'POST' });
}

export function getTrainingStats(): Promise<TrainingStats> {
  return requestJson<TrainingStats>('/api/training/stats');
}

export function recordSftFeedback(
  messages: ChatTurnMessage[]
): Promise<{ ok: boolean; id: string; stats: TrainingStats }> {
  return requestJson('/api/training/sft', {
    method: 'POST',
    body: JSON.stringify({ messages })
  });
}

export function recordDpoFeedback(
  messages: ChatTurnMessage[],
  chosen: string,
  rejected: string
): Promise<{ ok: boolean; id: string; stats: TrainingStats }> {
  return requestJson('/api/training/dpo', {
    method: 'POST',
    body: JSON.stringify({ messages, chosen, rejected })
  });
}

export function getTrainingExportUrl(format: 'sft' | 'dpo'): string {
  return `${getApiBaseUrl()}/api/training/export?format=${format}`;
}

export function clearTrainingData(): Promise<{ ok: boolean; stats: TrainingStats }> {
  return requestJson('/api/training', { method: 'DELETE' });
}

export async function streamChat(
  params: {
    messages: ChatTurnMessage[];
    attachment?: AttachedTextFile | null;
    enableThinking: boolean;
  },
  onEvent: (event: ChatStreamEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  const resp = await fetch(`${getApiBaseUrl()}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal
  });

  if (!resp.ok || !resp.body) {
    const errText = await resp.text().catch(() => '');
    throw new Error(errText || `Chat stream failed (${resp.status})`);
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatchBlock = (rawBlock: string) => {
    const lines = rawBlock.split(/\r?\n/);
    let eventType = 'message';
    const dataLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventType = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trim());
      }
    }

    if (dataLines.length === 0) return;
    try {
      const parsed = JSON.parse(dataLines.join('\n'));
      onEvent({ type: eventType, data: parsed } as ChatStreamEvent);
    } catch {
      // ignore malformed SSE JSON chunk
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      if (block.trim()) {
        dispatchBlock(block);
      }
    }
  }

  if (buffer.trim()) {
    dispatchBlock(buffer);
  }
}
