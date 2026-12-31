// Typed API client for My Marimo v0.5 (MiniCPM-o 5.5 omni-first assistant)

export function getApiBase(): string {
  const envUrl = (import.meta.env.VITE_API_URL as string | undefined)?.trim();
  if (envUrl) return envUrl.replace(/\/+$/, '');
  // In production or LAN HTTPS, the Express server serves web/dist on the same origin.
  return window.location.origin;
}

export function getOmniWsUrl(params: { mode?: 'audio' | 'omni'; chatId?: string; takeover?: boolean } = {}): string {
  const base = getApiBase();
  const url = new URL(base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/ws/omni';
  url.search = '';
  if (params.mode) url.searchParams.set('mode', params.mode);
  if (params.chatId) url.searchParams.set('chatId', params.chatId);
  if (params.takeover) url.searchParams.set('takeover', '1');
  return url.toString();
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(`${getApiBase()}${path}`, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {})
    },
    ...init
  });
  if (!resp.ok) {
    const body = (await resp.json().catch(() => ({}))) as { error?: string; code?: string };
    const err = new Error(body.error || `Request failed (${resp.status})`) as Error & {
      status?: number;
      code?: string;
    };
    err.status = resp.status;
    err.code = body.code;
    throw err;
  }
  return resp.json() as Promise<T>;
}

export type RuntimeMode = 'managed' | 'external-engine' | 'external-gateway';
export type NotificationSound = 'chime' | 'bell' | 'soft-ping' | 'none';
export type GrowthFeedbackMode = 'review' | 'auto-summary' | 'quiet';
export type ReflectionDetailLevel = 'concise' | 'detailed';
export type OmniLanguage = 'en' | 'zh' | 'auto';
export type ChatMode = 'text' | 'voice' | 'omni';

export interface PublicAppSettings {
  runtimeMode: RuntimeMode;
  omniEngineUrl: string;
  omniGatewayUrl: string;
  omniModelDir: string;
  omniFcEnabled: boolean;
  omniVisionEnabled: boolean;
  omniUseTts: boolean;
  omniOutputVolume: number;
  omniConnectSound: boolean;
  omniVoiceFile: string;
  omniLanguage: OmniLanguage;
  omniMoeCpuLayers: number | null;
  omniContextSize: number;
  managedEnginePort: number;
  onboardingCompleted: boolean;
  theme: 'light' | 'dark-moss';
  growthFeedbackMode: GrowthFeedbackMode;
  reflectionDetail: ReflectionDetailLevel;
  reminderAlertsEnabled: boolean;
  muteReminderSound: boolean;
  notificationSound: NotificationSound;
  notificationVolume: number;
  lanModeEnabled: boolean;
  lanPort: number;
  hasOmniApiKey: boolean;
  omniApiKeyPreview: string;
}

export interface UpdateSettingsPayload extends Partial<Omit<PublicAppSettings, 'hasOmniApiKey' | 'omniApiKeyPreview'>> {
  omniApiKey?: string;
  clearOmniApiKey?: boolean;
}

export interface ActiveOmniSessionInfo {
  id: string;
  chatId: string;
  modality: 'audio' | 'omni';
  source: 'local' | 'lan';
  startedAt: string;
  fcEnabled: boolean;
}

export interface DownloadProgress {
  active: boolean;
  phase: 'idle' | 'start' | 'transfer' | 'done' | 'error' | 'cancelled';
  provider?: 'huggingface' | 'modelscope';
  modelDir?: string;
  fileIndex: number;
  fileTotal: number;
  currentFile?: string;
  bytesDone: number;
  bytesTotal: number;
  error?: string;
}

export interface ManagedRuntimeStatus {
  phase: 'idle' | 'spawning' | 'initializing-omni' | 'ready' | 'error';
  running: boolean;
  pid: number | null;
  port: number | null;
  url: string | null;
  binaryPath: string | null;
  modelDir: string | null;
  fcMode: boolean;
  lastError?: string;
  download: DownloadProgress;
  logsTail: string[];
  activeSession?: ActiveOmniSessionInfo | null;
}

export interface OmniStatus {
  connected: boolean;
  mode: RuntimeMode;
  targetUrl: string;
  model: string;
  fcEnabled: boolean;
  activeSession: ActiveOmniSessionInfo | null;
  error?: string;
  runtime: ManagedRuntimeStatus;
  modelPack: {
    complete: boolean;
    presentFiles: number;
    totalFiles: number;
    bytesPresent: number;
    bytesTotal: number;
  };
}

export interface HardwareProfile {
  platform: string;
  arch: string;
  cpuCores: number;
  totalRamBytes: number;
  gpuName: string | null;
  vramBytes: number | null;
  accel: 'cuda' | 'metal' | 'cpu';
  recommendedMoeCpuLayers: number;
  recommendedContextSize: number;
  warnings: string[];
}

export interface EnvCheckResult {
  dataDir: string;
  dataDirWritable: boolean;
  freeBytes: number | null;
  enoughDiskSpace: boolean;
  omniBinaryFound: boolean;
  omniBinaryPath: string | null;
  hardware: HardwareProfile;
  modelPack: {
    modelDir: string;
    complete: boolean;
    totalFiles: number;
    presentFiles: number;
    missingFiles: string[];
    bytesPresent: number;
    bytesTotal: number;
    files: Array<{
      relPath: string;
      label: string;
      present: boolean;
      sizeBytes: number;
      approxBytes: number;
    }>;
  };
}

export interface LanSessionInfo {
  isLan: boolean;
  paired: boolean;
  device?: { id: string; name: string; createdAt: string; lastSeenAt: string } | null;
}

export interface LanStatus {
  enabled: boolean;
  configuredEnabled: boolean;
  port: number;
  urls: string[];
  activePin: { pin: string; expiresAt: string } | null;
  devices: Array<{ id: string; name: string; createdAt: string; lastSeenAt: string }>;
}

export interface MemoryFileEntry {
  path: string;
  label: string;
  kind: 'core' | 'note';
}

export interface SavedPhotoItem {
  filename: string;
  file: string;
  url: string;
  sizeBytes: number;
  modifiedAt: string;
}

export interface ScheduledReminder {
  id: string;
  rawLine: string;
  task: string;
  dueLabel: string;
  dueTimestamp: number;
}

export interface AssistantStats {
  totalNotes: number;
  totalChats: number;
  memoryFactsCount: number;
  voiceCuesCount: number;
  daysActive: number;
}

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
  toolCalls?: StoredToolCall[];
}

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

export interface ChatSearchMatch {
  chatId: string;
  title: string;
  updatedAt: string;
  role: 'user' | 'assistant';
  snippet: string;
  score: number;
}

export interface ReflectionOutcome {
  mode: GrowthFeedbackMode;
  dailyNoteFile?: string;
  dailySummary: string[];
  proposedMemoryFacts: string[];
  proposedVoiceCues: string[];
  appliedMemoryFacts: string[];
  appliedVoiceCues: string[];
  previousMemoryContent?: string;
  previousVoiceContent?: string;
  usedFallback?: boolean;
  fallbackReason?: string;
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
  toolConfirmOverrides: Record<string, boolean>;
}

export interface McpToolInfo {
  name: string;
  description: string;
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
  tools: McpToolInfo[];
}

export interface McpConfig {
  servers: McpServerConfig[];
}

// ── Calls ──────────────────────────────────────────────────────────────────

export const getOmniStatus = () => requestJson<OmniStatus>('/api/omni/status');
export const forceCloseOmniSession = () =>
  requestJson<{ ok: boolean; closed: boolean }>('/api/omni/session/force-close', { method: 'POST' });

export const getEnvCheck = () => requestJson<EnvCheckResult>('/api/runtime/env-check');
export const getRuntimeStatus = () => requestJson<ManagedRuntimeStatus>('/api/runtime/status');
export const startManagedRuntime = () =>
  requestJson<ManagedRuntimeStatus>('/api/runtime/start', { method: 'POST' });
export const stopManagedRuntime = () =>
  requestJson<ManagedRuntimeStatus>('/api/runtime/stop', { method: 'POST' });
export const startModelDownload = (payload: { provider: 'huggingface' | 'modelscope'; modelDir?: string }) =>
  requestJson<{ ok: boolean; status: ManagedRuntimeStatus }>('/api/runtime/models/download', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
export const cancelModelDownload = () =>
  requestJson<{ ok: boolean; cancelled: boolean; status: ManagedRuntimeStatus }>(
    '/api/runtime/models/download/cancel',
    { method: 'POST' }
  );
export const completeOnboarding = () =>
  requestJson<PublicAppSettings>('/api/runtime/onboarding/complete', { method: 'POST' });
export const resetOnboarding = () =>
  requestJson<PublicAppSettings>('/api/runtime/onboarding/reset', { method: 'POST' });

export const getLanSession = () => requestJson<LanSessionInfo>('/api/lan/session');
export const getLanStatus = () => requestJson<LanStatus>('/api/lan/status');
export const toggleLanMode = (enabled: boolean, port?: number) =>
  requestJson<LanStatus>('/api/lan/toggle', {
    method: 'POST',
    body: JSON.stringify({ enabled, port })
  });
export const startLanPairing = () =>
  requestJson<{ pin: string; expiresAt: string }>('/api/lan/pair/start', { method: 'POST' });
export const verifyLanPin = (pin: string, deviceName: string) =>
  requestJson<{ ok: boolean; device: { id: string; name: string } }>('/api/lan/pair/verify', {
    method: 'POST',
    body: JSON.stringify({ pin, deviceName })
  });
export const revokeLanDevice = (id: string) =>
  requestJson<{ ok: boolean }>(`/api/lan/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const getSettings = () => requestJson<PublicAppSettings>('/api/settings');
export const updateSettings = (payload: UpdateSettingsPayload) =>
  requestJson<PublicAppSettings>('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(payload)
  });

export const getMemoryFiles = () =>
  requestJson<{ files: MemoryFileEntry[]; corePromptTokens: number }>('/api/memory');
export const getMemoryFile = (filePath: string) =>
  requestJson<{ path: string; content: string; isDefault?: boolean }>(
    `/api/memory/file?path=${encodeURIComponent(filePath)}`
  );
export const saveMemoryFile = (filePath: string, content: string) =>
  requestJson<{ ok: boolean; path: string; isDefault?: boolean }>('/api/memory/file', {
    method: 'PUT',
    body: JSON.stringify({ path: filePath, content })
  });
export const restoreDefaultSoul = () =>
  requestJson<{ file: string; content: string }>('/api/soul/restore-default', { method: 'POST' });
export const clearCompletedReminders = () =>
  requestJson<{ file: string; removedCount: number; content: string }>('/api/reminders/clear-completed', {
    method: 'POST'
  });

export const getDueReminders = (peek = false) =>
  requestJson<{ due: ScheduledReminder[]; newlyDue?: ScheduledReminder[]; count: number }>(
    `/api/reminders/due${peek ? '?peek=1' : ''}`
  );
export const completeReminder = (query: string) =>
  requestJson<{ status: string; entry?: string }>('/api/reminders/complete', {
    method: 'POST',
    body: JSON.stringify({ query })
  });
export const snoozeReminder = (key: string, minutes = 15) =>
  requestJson<{ status: 'snoozed' | 'not_found' | 'ambiguous'; file: string; entry?: string; dueLabel?: string }>(
    '/api/reminders/snooze',
    {
      method: 'POST',
      body: JSON.stringify({ key, minutes })
    }
  );
export const getAssistantStats = () => requestJson<AssistantStats>('/api/assistant/stats');
export const listPhotos = () => requestJson<{ photos: SavedPhotoItem[] }>('/api/photos');

export const sendTextChat = (payload: {
  chatId?: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
}) =>
  requestJson<{
    reply: string;
    chat: ChatThread;
    usedTools?: Array<{ name: string; source: 'builtin' | 'mcp'; serverName?: string }>;
  }>('/api/chat/text', {
    method: 'POST',
    body: JSON.stringify(payload)
  });

export const listChats = () => requestJson<{ chats: ChatThreadSummary[] }>('/api/chats');
export const getChat = (id: string) => requestJson<ChatThread>(`/api/chats/${encodeURIComponent(id)}`);
export const saveChat = (id: string, payload: Partial<ChatThread>) =>
  requestJson<ChatThread>(`/api/chats/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(payload)
  });
export const deleteChat = (id: string) =>
  requestJson<{ ok: boolean; deleted: boolean }>(`/api/chats/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  });
export const searchChats = (q: string) =>
  requestJson<{ matches: ChatSearchMatch[] }>(`/api/chats/search?q=${encodeURIComponent(q)}`);

export const reflectChat = (payload: {
  chatId?: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
}) =>
  requestJson<ReflectionOutcome>('/api/chat/reflect', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
export const applyReflection = (memoryFacts: string[], voiceCues: string[]) =>
  requestJson<{
    appliedMemoryFacts: string[];
    appliedVoiceCues: string[];
    previousMemoryContent: string;
    previousVoiceContent: string;
  }>('/api/reflection/apply', {
    method: 'POST',
    body: JSON.stringify({ memoryFacts, voiceCues })
  });
export const undoReflection = (previousMemoryContent?: string, previousVoiceContent?: string) =>
  requestJson<{ ok: boolean }>('/api/reflection/undo', {
    method: 'POST',
    body: JSON.stringify({ previousMemoryContent, previousVoiceContent })
  });

export const getMcpState = () =>
  requestJson<{ config?: McpConfig; statuses: McpServerStatus[]; estimatedToolTokens?: number }>('/api/mcp');
export const listVoices = () => requestJson<{ voices: string[] }>('/api/voices');
export async function uploadVoiceFile(file: File): Promise<{ ok: boolean; filename: string; sizeBytes: number }> {
  const buf = await file.arrayBuffer();
  const resp = await fetch(`${getApiBase()}/api/voices`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'audio/wav',
      'X-Voice-Filename': file.name
    },
    body: buf
  });
  if (!resp.ok) {
    const body = (await resp.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `Upload failed (${resp.status})`);
  }
  return resp.json() as Promise<{ ok: boolean; filename: string; sizeBytes: number }>;
}
export const deleteVoiceFile = (name: string) =>
  requestJson<{ ok: boolean }>(`/api/voices/${encodeURIComponent(name)}`, { method: 'DELETE' });
export const saveMcpState = (config: McpConfig) =>
  requestJson<{ config: McpConfig; statuses: McpServerStatus[]; estimatedToolTokens?: number }>('/api/mcp', {
    method: 'PUT',
    body: JSON.stringify(config)
  });
export const refreshMcpState = () =>
  requestJson<{ config?: McpConfig; statuses: McpServerStatus[]; estimatedToolTokens?: number }>('/api/mcp/refresh', {
    method: 'POST'
  });
export const toggleMcpServer = (id: string, enabled: boolean) =>
  requestJson<{ config?: McpConfig; statuses: McpServerStatus[]; estimatedToolTokens?: number }>(
    `/api/mcp/servers/${encodeURIComponent(id)}/toggle`,
    {
      method: 'POST',
      body: JSON.stringify({ enabled })
    }
  );
