import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DATA_DIR = process.env.MARIMO_DATA_DIR
  ? path.resolve(process.env.MARIMO_DATA_DIR)
  : path.resolve(__dirname, '../../data');

export const NOTES_DIR = path.join(DATA_DIR, 'notes');
export const SKILLS_DIR = path.join(DATA_DIR, 'skills');
export const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
export const MCP_CONFIG_PATH = path.join(DATA_DIR, 'mcp.json');
export const CERTS_DIR = path.join(DATA_DIR, 'certs');
export const VOICES_DIR = path.join(DATA_DIR, 'voices');
export const LAN_DEVICES_PATH = path.join(DATA_DIR, 'lan-devices.json');

export type NotificationSound = 'chime' | 'bell' | 'soft-ping' | 'none';
export type GrowthFeedbackMode = 'review' | 'auto-summary' | 'quiet';
export type ReflectionDetailLevel = 'concise' | 'detailed';
export type RuntimeMode = 'managed' | 'external-engine' | 'external-gateway';
export type OmniGatewayDialect = 'minicpm' | 'llama-realtime';
export type OmniLanguage = 'en' | 'zh' | 'auto';

export const MIN_OMNI_CONTEXT_TOKENS = 4096;
export const DEFAULT_OMNI_CONTEXT_TOKENS = 16384;
export const MAX_OMNI_CONTEXT_TOKENS = 32768;

export const DEFAULT_MANAGED_ENGINE_PORT = 19096;
export const DEFAULT_LAN_PORT = 9530;

export interface AppSettings {
  runtimeMode: RuntimeMode;
  omniEngineUrl: string;
  omniGatewayUrl: string;
  omniGatewayDialect: OmniGatewayDialect;
  omniApiKey: string;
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
}

export interface PublicAppSettings extends Omit<AppSettings, 'omniApiKey'> {
  hasOmniApiKey: boolean;
  omniApiKeyPreview: string;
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

export interface McpConfig {
  servers: McpServerConfig[];
}

export const DEFAULT_SETTINGS: AppSettings = {
  runtimeMode: 'external-gateway',
  omniEngineUrl: 'http://127.0.0.1:19095',
  omniGatewayUrl: 'ws://127.0.0.1:8066/v1/realtime',
  omniGatewayDialect: 'minicpm',
  omniApiKey: '',
  omniModelDir: path.join(DATA_DIR, 'models', 'MiniCPM-o-5_5'),
  omniFcEnabled: false,
  omniVisionEnabled: false,
  omniUseTts: true,
  omniOutputVolume: 100,
  omniConnectSound: true,
  omniVoiceFile: '',
  omniLanguage: 'en',
  omniMoeCpuLayers: null,
  omniContextSize: DEFAULT_OMNI_CONTEXT_TOKENS,
  managedEnginePort: DEFAULT_MANAGED_ENGINE_PORT,
  onboardingCompleted: false,
  theme: 'light',
  growthFeedbackMode: 'review',
  reflectionDetail: 'concise',
  reminderAlertsEnabled: true,
  muteReminderSound: false,
  notificationSound: 'chime',
  notificationVolume: 70,
  lanModeEnabled: false,
  lanPort: DEFAULT_LAN_PORT
};

export const DEFAULT_MCP_CONFIG: McpConfig = {
  servers: []
};

export function normalizeEndpoint(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  return trimmed;
}

function sanitizeNotificationSound(value: unknown): NotificationSound {
  if (value === 'chime' || value === 'bell' || value === 'soft-ping' || value === 'none') {
    return value;
  }
  return DEFAULT_SETTINGS.notificationSound;
}

function sanitizeNotificationVolume(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(Math.min(100, Math.max(0, value)));
  }
  return DEFAULT_SETTINGS.notificationVolume;
}

function sanitizeGrowthFeedbackMode(value: unknown): GrowthFeedbackMode {
  if (value === 'review' || value === 'auto-summary' || value === 'quiet') {
    return value;
  }
  return DEFAULT_SETTINGS.growthFeedbackMode;
}

function sanitizeReflectionDetail(value: unknown): ReflectionDetailLevel {
  if (value === 'concise' || value === 'detailed') {
    return value;
  }
  return DEFAULT_SETTINGS.reflectionDetail;
}

function sanitizeRuntimeMode(value: unknown): RuntimeMode {
  if (value === 'managed' || value === 'external-engine' || value === 'external-gateway') {
    return value;
  }
  return DEFAULT_SETTINGS.runtimeMode;
}

function sanitizeOmniGatewayDialect(value: unknown): OmniGatewayDialect {
  if (value === 'llama-realtime') {
    return value;
  }
  return DEFAULT_SETTINGS.omniGatewayDialect;
}

function sanitizeOmniLanguage(value: unknown): OmniLanguage {
  if (value === 'en' || value === 'zh' || value === 'auto') {
    return value;
  }
  return DEFAULT_SETTINGS.omniLanguage;
}

function sanitizePort(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535) {
    return value;
  }
  return fallback;
}

function sanitizeContextSize(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(
      Math.min(MAX_OMNI_CONTEXT_TOKENS, Math.max(MIN_OMNI_CONTEXT_TOKENS, value))
    );
  }
  return DEFAULT_SETTINGS.omniContextSize;
}

function sanitizeMoeLayers(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 64) {
    return value;
  }
  return null;
}

export function sanitizeSettings(raw: Partial<AppSettings> & Record<string, unknown>): AppSettings {
  return {
    runtimeMode: sanitizeRuntimeMode(raw.runtimeMode),
    omniEngineUrl:
      typeof raw.omniEngineUrl === 'string' && raw.omniEngineUrl.trim()
        ? normalizeEndpoint(raw.omniEngineUrl)
        : DEFAULT_SETTINGS.omniEngineUrl,
    omniGatewayUrl:
      typeof raw.omniGatewayUrl === 'string'
        ? normalizeEndpoint(raw.omniGatewayUrl)
        : DEFAULT_SETTINGS.omniGatewayUrl,
    omniGatewayDialect: sanitizeOmniGatewayDialect(raw.omniGatewayDialect),
    omniApiKey: typeof raw.omniApiKey === 'string' ? raw.omniApiKey.trim() : '',
    omniModelDir:
      typeof raw.omniModelDir === 'string' && raw.omniModelDir.trim()
        ? raw.omniModelDir.trim()
        : DEFAULT_SETTINGS.omniModelDir,
    omniFcEnabled:
      typeof raw.omniFcEnabled === 'boolean' ? raw.omniFcEnabled : DEFAULT_SETTINGS.omniFcEnabled,
    omniVisionEnabled:
      typeof raw.omniVisionEnabled === 'boolean'
        ? raw.omniVisionEnabled
        : DEFAULT_SETTINGS.omniVisionEnabled,
    omniUseTts:
      typeof raw.omniUseTts === 'boolean' ? raw.omniUseTts : DEFAULT_SETTINGS.omniUseTts,
    omniOutputVolume: sanitizeNotificationVolume(
      raw.omniOutputVolume ?? DEFAULT_SETTINGS.omniOutputVolume
    ),
    omniConnectSound:
      typeof raw.omniConnectSound === 'boolean'
        ? raw.omniConnectSound
        : DEFAULT_SETTINGS.omniConnectSound,
    omniVoiceFile:
      typeof raw.omniVoiceFile === 'string'
        ? raw.omniVoiceFile.trim().replace(/[^a-zA-Z0-9_.-]/g, '')
        : '',
    omniLanguage: sanitizeOmniLanguage(raw.omniLanguage),
    omniMoeCpuLayers: sanitizeMoeLayers(raw.omniMoeCpuLayers),
    omniContextSize: sanitizeContextSize(raw.omniContextSize),
    managedEnginePort: sanitizePort(raw.managedEnginePort, DEFAULT_MANAGED_ENGINE_PORT),
    onboardingCompleted:
      typeof raw.onboardingCompleted === 'boolean'
        ? raw.onboardingCompleted
        : DEFAULT_SETTINGS.onboardingCompleted,
    theme: raw.theme === 'dark-moss' ? 'dark-moss' : 'light',
    growthFeedbackMode: sanitizeGrowthFeedbackMode(raw.growthFeedbackMode),
    reflectionDetail: sanitizeReflectionDetail(raw.reflectionDetail),
    reminderAlertsEnabled:
      typeof raw.reminderAlertsEnabled === 'boolean'
        ? raw.reminderAlertsEnabled
        : DEFAULT_SETTINGS.reminderAlertsEnabled,
    muteReminderSound:
      typeof raw.muteReminderSound === 'boolean'
        ? raw.muteReminderSound
        : DEFAULT_SETTINGS.muteReminderSound,
    notificationSound: sanitizeNotificationSound(raw.notificationSound),
    notificationVolume: sanitizeNotificationVolume(raw.notificationVolume),
    lanModeEnabled:
      typeof raw.lanModeEnabled === 'boolean'
        ? raw.lanModeEnabled
        : DEFAULT_SETTINGS.lanModeEnabled,
    lanPort: sanitizePort(raw.lanPort, DEFAULT_LAN_PORT)
  };
}

export function toPublicSettings(settings: AppSettings): PublicAppSettings {
  const { omniApiKey, ...rest } = settings;
  const trimmed = omniApiKey.trim();
  return {
    ...rest,
    hasOmniApiKey: trimmed.length > 0,
    omniApiKeyPreview:
      trimmed.length >= 8 ? `${trimmed.slice(0, 3)}…${trimmed.slice(-4)}` : trimmed ? '••••' : ''
  };
}

export function sanitizeMcpConfig(raw: Partial<McpConfig>): McpConfig {
  const rawServers = Array.isArray(raw.servers) ? raw.servers : [];
  const servers: McpServerConfig[] = rawServers
    .filter((s): s is McpServerConfig => Boolean(s && typeof s === 'object'))
    .map((s, idx) => {
      const id =
        typeof s.id === 'string' && s.id.trim()
          ? s.id.trim().replace(/[^a-zA-Z0-9_-]/g, '-')
          : `mcp-${idx + 1}`;
      const transport = s.transport === 'http' ? 'http' : 'stdio';
      const enabledTools: Record<string, boolean> = {};
      if (s.enabledTools && typeof s.enabledTools === 'object') {
        for (const [k, v] of Object.entries(s.enabledTools)) {
          if (typeof v === 'boolean') {
            enabledTools[k] = v;
          }
        }
      }

      const toolConfirmOverrides: Record<string, boolean> = {};
      if (s.toolConfirmOverrides && typeof s.toolConfirmOverrides === 'object') {
        for (const [k, v] of Object.entries(s.toolConfirmOverrides)) {
          if (typeof v === 'boolean') {
            toolConfirmOverrides[k] = v;
          }
        }
      }

      const env: Record<string, string> | undefined =
        s.env && typeof s.env === 'object'
          ? Object.fromEntries(
              Object.entries(s.env)
                .filter(([, v]) => typeof v === 'string')
                .map(([k, v]) => [k, String(v)])
            )
          : undefined;

      const headers: Record<string, string> | undefined =
        s.headers && typeof s.headers === 'object'
          ? Object.fromEntries(
              Object.entries(s.headers)
                .filter(([, v]) => typeof v === 'string')
                .map(([k, v]) => [k, String(v)])
            )
          : undefined;

      return {
        id,
        name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : id,
        enabled: typeof s.enabled === 'boolean' ? s.enabled : true,
        requireConfirm: typeof s.requireConfirm === 'boolean' ? s.requireConfirm : true,
        transport,
        command: typeof s.command === 'string' ? s.command.trim() : undefined,
        args: Array.isArray(s.args) ? s.args.map(String) : undefined,
        env,
        url: typeof s.url === 'string' ? s.url.trim() : undefined,
        headers,
        enabledTools,
        toolConfirmOverrides
      };
    });

  return { servers };
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, filePath);
}

export async function loadSettings(): Promise<AppSettings> {
  try {
    const text = await fs.readFile(SETTINGS_PATH, 'utf8');
    const parsed = JSON.parse(text) as Partial<AppSettings> & Record<string, unknown>;
    return sanitizeSettings(parsed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      await writeJsonAtomic(SETTINGS_PATH, DEFAULT_SETTINGS);
      return { ...DEFAULT_SETTINGS };
    }
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(next: Partial<AppSettings> & { clearOmniApiKey?: boolean }): Promise<AppSettings> {
  const current = await loadSettings();
  const nextApiKey = next.clearOmniApiKey
    ? ''
    : typeof next.omniApiKey === 'string'
      ? next.omniApiKey
      : current.omniApiKey;

  const merged = sanitizeSettings({
    ...current,
    ...next,
    omniApiKey: nextApiKey
  });
  await writeJsonAtomic(SETTINGS_PATH, merged);
  return merged;
}

export async function loadMcpConfig(): Promise<McpConfig> {
  try {
    const text = await fs.readFile(MCP_CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(text) as Partial<McpConfig>;
    return sanitizeMcpConfig(parsed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      await writeJsonAtomic(MCP_CONFIG_PATH, DEFAULT_MCP_CONFIG);
      return { servers: [] };
    }
    return { servers: [] };
  }
}

export async function saveMcpConfig(next: Partial<McpConfig>): Promise<McpConfig> {
  const sanitized = sanitizeMcpConfig(next);
  await writeJsonAtomic(MCP_CONFIG_PATH, sanitized);
  return sanitized;
}

export async function setMcpToolConfirmOverride(
  serverId: string,
  toolName: string,
  requireConfirm: boolean
): Promise<McpConfig> {
  const config = await loadMcpConfig();
  const target = config.servers.find((s) => s.id === serverId);
  if (!target) {
    throw new Error(`MCP server "${serverId}" not found.`);
  }
  target.toolConfirmOverrides[toolName] = requireConfirm;
  return saveMcpConfig(config);
}
