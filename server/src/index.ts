import cors from 'cors';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deleteChat,
  getChat,
  listChats,
  saveChat,
  searchChats,
  type StoredChatMessage
} from './chats.js';
import {
  VOICES_DIR,
  loadMcpConfig,
  loadSettings,
  saveMcpConfig,
  saveSettings,
  setMcpServerEnabled,
  setMcpToolConfirmOverride,
  toPublicSettings,
  type AppSettings,
  type McpConfig
} from './config.js';
import {
  LAN_COOKIE_NAME,
  LanAuthManager,
  ensureLanCertificate,
  getAllowedLanOrigins,
  getLanIps,
  isLanAdminRoute,
  isProxiedRemoteRequest
} from './lan.js';
import { cleanupStaleLlamaServer } from './lifecycle.js';
import { McpManager } from './mcp.js';
import {
  buildOmniSystemPrompt,
  clearCompletedReminders,
  ensureDataDir,
  estimateCorePromptTokens,
  getAssistantStats,
  isDefaultSoulContent,
  listMemoryFiles,
  readMemoryFile,
  restoreDefaultSoul,
  setReminderCompleted,
  writeMemoryFile
} from './memory.js';
import {
  OMNI_WS_PATH,
  OmniBridgeManager,
  OmniBusyError,
  OmniUnreachableError,
  checkOmniBackendStatus
} from './omni-bridge.js';
import { isAllowedOrigin, parseAllowedOriginsEnv } from './origin.js';
import { listSavedPhotos, resolveSafePhotoPath } from './photos.js';
import {
  applyReflectionSelections,
  generateReflection,
  ReflectionTimeoutError,
  undoReflectionSnapshot
} from './reflection.js';
import {
  buildGroundedGreeting,
  checkDueReminders,
  listDueReminders,
  snoozeReminder
} from './reminders.js';
import {
  DEFAULT_OMNI_MODEL_DIR,
  LlamaOmniManager,
  OMNI_MODEL_PACK,
  checkDiskSpaceForDownload,
  checkModelPack,
  runEnvCheck,
  type ModelProviderId
} from './runtime.js';
import {
  formatMcpRoutingSection,
  formatTextToolPromptSection,
  getActiveTools,
  runTextChatWithTools,
  toOpenAiTools
} from './tools.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_DIST_DIR = path.resolve(__dirname, '../../web/dist');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3456);

const mcpManager = new McpManager();
const runtimeManager = new LlamaOmniManager();
const lanAuth = new LanAuthManager();
let lanServer: https.Server | null = null;
let activeLanPort: number | null = null;

const omniBridge = new OmniBridgeManager({
  loadSettings,
  loadMcpConfig,
  mcpManager,
  getManagedEngineUrl: () => runtimeManager.getManagedUrl(),
  setToolConfirmOverride: async (serverId, toolName, requireConfirm) => {
    await setMcpToolConfirmOverride(serverId, toolName, requireConfirm);
  }
});

const app = express();

function isLanRequest(req: http.IncomingMessage): boolean {
  const localPort = req.socket.localPort;
  const onLanPort = activeLanPort !== null && localPort === activeLanPort;
  return onLanPort || isProxiedRemoteRequest(req);
}

const ENV_ALLOWED_ORIGINS = parseAllowedOriginsEnv(process.env.MARIMO_ALLOWED_ORIGINS);

function getExtraAllowedOrigins(): Set<string> {
  const merged = new Set<string>(ENV_ALLOWED_ORIGINS);
  if (activeLanPort !== null) {
    for (const origin of getAllowedLanOrigins(activeLanPort)) {
      merged.add(origin);
    }
  }
  return merged;
}

const LAN_PUBLIC_PATHS = new Set(['/api/health', '/api/lan/pair/verify', '/api/lan/session']);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  const extraOrigins = getExtraAllowedOrigins();
  if (origin && !isAllowedOrigin(origin, extraOrigins)) {
    res.status(403).json({ error: 'Origin not allowed.' });
    return;
  }
  next();
});

app.use(
  cors({
    origin: (origin, callback) => {
      const extraOrigins = getExtraAllowedOrigins();
      callback(null, !origin || isAllowedOrigin(origin, extraOrigins));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
  })
);
app.use(express.json({ limit: '2mb' }));

// Gate LAN HTTPS traffic behind paired device token; restrict admin routes to loopback.
app.use(async (req, res, next) => {
  if (!isLanRequest(req) || !req.path.startsWith('/api/')) {
    next();
    return;
  }
  if (LAN_PUBLIC_PATHS.has(req.path)) {
    next();
    return;
  }
  const device = await lanAuth.verifyRequestToken(req);
  if (!device) {
    res.status(401).json({ error: 'Device pairing required.', needsPairing: true });
    return;
  }
  if (isLanAdminRoute(req.method, req.path)) {
    res.status(403).json({ error: 'This setting can only be changed on the host machine.' });
    return;
  }
  res.locals.lanDevice = device;
  next();
});

// ── Health & Omni Status ───────────────────────────────────────────────────

app.get('/api/health', async (_req, res) => {
  const [mcpConfig, settings] = await Promise.all([loadMcpConfig(), loadSettings()]);
  const activeTools = settings.omniFcEnabled ? getActiveTools(mcpManager, mcpConfig) : [];
  const corePromptTokens = await estimateCorePromptTokens();
  const toolsChars =
    activeTools.length > 0 ? JSON.stringify(toOpenAiTools(activeTools)).length : 0;
  res.json({
    ok: true,
    service: 'my-marimo',
    edition: 'minicpm-o-5.5',
    fcEnabled: settings.omniFcEnabled,
    activeToolCount: activeTools.length,
    promptOverheadTokens: corePromptTokens + Math.ceil(toolsChars / 4),
    corePromptTokens
  });
});

let modelPackCache: {
  dir: string;
  checkedAt: number;
  summary: {
    complete: boolean;
    presentFiles: number;
    totalFiles: number;
    bytesPresent: number;
    bytesTotal: number;
  };
} | null = null;

async function getCachedModelPackSummary(modelDir: string) {
  const now = Date.now();
  const dlActive = runtimeManager.getStatus().download.active;
  if (!dlActive && modelPackCache && modelPackCache.dir === modelDir && now - modelPackCache.checkedAt < 30_000) {
    return modelPackCache.summary;
  }
  const pack = await checkModelPack(modelDir);
  const summary = {
    complete: pack.complete,
    presentFiles: pack.presentFiles,
    totalFiles: pack.totalFiles,
    bytesPresent: pack.bytesPresent,
    bytesTotal: pack.bytesTotal
  };
  modelPackCache = { dir: modelDir, checkedAt: now, summary };
  return summary;
}

app.get('/api/omni/status', async (_req, res) => {
  const settings = await loadSettings();
  const backend = await checkOmniBackendStatus(settings, {
    managedEngineUrl: runtimeManager.getManagedUrl(),
    activeSession: omniBridge.getActiveSessionInfo()
  });
  const modelPack = await getCachedModelPackSummary(settings.omniModelDir || DEFAULT_OMNI_MODEL_DIR);
  res.json({
    ...backend,
    runtime: runtimeManager.getStatus(),
    modelPack
  });
});

app.post('/api/omni/session/force-close', async (_req, res) => {
  const closed = await omniBridge.forceCloseActive('force_closed_by_user');
  res.json({ ok: true, closed });
});

// ── Managed llama-omni-server runtime & model pack routes ──────────────────

app.get('/api/runtime/env-check', async (_req, res) => {
  try {
    const settings = await loadSettings();
    const result = await runEnvCheck(settings.omniModelDir || DEFAULT_OMNI_MODEL_DIR);
    res.json({ ...result, modelPackSpec: OMNI_MODEL_PACK });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/runtime/status', (_req, res) => {
  res.json({
    ...runtimeManager.getStatus(),
    activeSession: omniBridge.getActiveSessionInfo()
  });
});

app.post('/api/runtime/start', async (_req, res) => {
  try {
    const settings = await loadSettings();
    const status = await runtimeManager.start(settings);
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/runtime/stop', async (_req, res) => {
  try {
    await omniBridge.forceCloseActive('runtime_stopped');
    await runtimeManager.stop();
    res.json(runtimeManager.getStatus());
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/runtime/models/download', async (req, res) => {
  try {
    if (runtimeManager.getStatus().download.active) {
      res.status(409).json({ error: 'A model download is already running.' });
      return;
    }

    const settings = await loadSettings();
    const body = (req.body ?? {}) as { provider?: ModelProviderId; modelDir?: string };
    const provider: ModelProviderId = body.provider === 'modelscope' ? 'modelscope' : 'huggingface';
    const modelDir =
      typeof body.modelDir === 'string' && body.modelDir.trim()
        ? body.modelDir.trim()
        : settings.omniModelDir || DEFAULT_OMNI_MODEL_DIR;

    const space = await checkDiskSpaceForDownload(modelDir);
    if (!space.enoughDiskSpace && space.freeBytes !== null) {
      const freeGb = (space.freeBytes / 1024 ** 3).toFixed(1);
      const needGb = (space.requiredBytes / 1024 ** 3).toFixed(1);
      res.status(400).json({
        error: `Not enough free disk space in ${modelDir} (~${freeGb} GB free, ~${needGb} GB needed including 1 GB headroom).`
      });
      return;
    }

    if (modelDir !== settings.omniModelDir) {
      await saveSettings({ omniModelDir: modelDir });
    }
    modelPackCache = null;
    void runtimeManager.startModelDownload(modelDir, provider);
    res.json({ ok: true, status: runtimeManager.getStatus() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/runtime/models/download/cancel', (_req, res) => {
  const cancelled = runtimeManager.cancelDownload();
  res.json({ ok: true, cancelled, status: runtimeManager.getStatus() });
});

app.post('/api/runtime/onboarding/complete', async (_req, res) => {
  const saved = await saveSettings({ onboardingCompleted: true });
  res.json(toPublicSettings(saved));
});

app.post('/api/runtime/onboarding/reset', async (_req, res) => {
  const saved = await saveSettings({ onboardingCompleted: false });
  res.json(toPublicSettings(saved));
});

// ── Optional LAN HTTPS + Pairing Auth routes ───────────────────────────────

async function startLanServer(port: number): Promise<void> {
  if (lanServer && activeLanPort === port) return;
  await stopLanServer();
  const { cert, key } = await ensureLanCertificate();
  const server = https.createServer({ cert, key }, app);
  server.on('upgrade', async (req, socket, head) => {
    const device = await lanAuth.verifyRequestToken(req);
    if (!device) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    omniBridge.handleUpgrade(req, socket, head, 'lan');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  lanServer = server;
  activeLanPort = port;
}

async function stopLanServer(): Promise<void> {
  if (!lanServer) return;
  const current = lanServer;
  lanServer = null;
  activeLanPort = null;
  await new Promise<void>((resolve) => current.close(() => resolve()));
}

app.get('/api/lan/session', async (req, res) => {
  const isLan = isLanRequest(req);
  if (!isLan) {
    res.json({ isLan: false, paired: true });
    return;
  }
  const device = await lanAuth.verifyRequestToken(req);
  res.json({ isLan: true, paired: Boolean(device), device: device ?? null });
});

app.get('/api/lan/status', async (_req, res) => {
  const settings = await loadSettings();
  const ips = getLanIps();
  const urls = activeLanPort ? ips.map((ip) => `https://${ip}:${activeLanPort}/`) : [];
  res.json({
    enabled: activeLanPort !== null,
    configuredEnabled: settings.lanModeEnabled,
    port: activeLanPort ?? settings.lanPort,
    urls,
    activePin: lanAuth.getActivePin(),
    devices: await lanAuth.listDevices()
  });
});

app.post('/api/lan/toggle', async (req, res) => {
  const body = (req.body ?? {}) as { enabled?: boolean; port?: number };
  const settings = await loadSettings();
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : !settings.lanModeEnabled;
  const port =
    typeof body.port === 'number' && Number.isInteger(body.port) && body.port >= 1024 && body.port <= 65535
      ? body.port
      : settings.lanPort;

  try {
    if (enabled) {
      await startLanServer(port);
    } else {
      await stopLanServer();
    }
    await saveSettings({ lanModeEnabled: enabled, lanPort: port });
    const ips = getLanIps();
    res.json({
      enabled: activeLanPort !== null,
      port: activeLanPort ?? port,
      urls: activeLanPort ? ips.map((ip) => `https://${ip}:${activeLanPort}/`) : [],
      activePin: lanAuth.getActivePin(),
      devices: await lanAuth.listDevices()
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/lan/pair/start', (_req, res) => {
  const active = lanAuth.startPairing();
  res.json(active);
});

app.post('/api/lan/pair/verify', async (req, res) => {
  const body = (req.body ?? {}) as { pin?: string; deviceName?: string };
  const pin = typeof body.pin === 'string' ? body.pin : '';
  const deviceName = typeof body.deviceName === 'string' ? body.deviceName : 'Phone';
  const result = await lanAuth.verifyPin(pin, deviceName);
  if (!result.ok) {
    res.status(401).json({ error: result.error });
    return;
  }
  res.setHeader(
    'Set-Cookie',
    `${LAN_COOKIE_NAME}=${encodeURIComponent(result.token)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${60 * 60 * 24 * 90}`
  );
  res.json({ ok: true, device: result.device });
});

app.delete('/api/lan/devices/:id', async (req, res) => {
  const deleted = await lanAuth.revokeDevice(req.params.id);
  if (!deleted) {
    res.status(404).json({ error: 'Device not found.' });
    return;
  }
  res.json({ ok: true });
});

// ── Custom voice reference WAVs (data/voices/) ─────────────────────────────

app.get('/api/voices', async (_req, res) => {
  try {
    await fs.promises.mkdir(VOICES_DIR, { recursive: true });
    const entries = await fs.promises.readdir(VOICES_DIR);
    const voices = entries
      .filter((name) => name.toLowerCase().endsWith('.wav') && /^[a-zA-Z0-9_.-]+$/.test(name))
      .sort();
    res.json({ voices });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post(
  '/api/voices',
  express.raw({ type: ['audio/wav', 'audio/x-wav', 'application/octet-stream'], limit: '5mb' }),
  async (req, res) => {
    try {
      const rawName = String(req.headers['x-voice-filename'] ?? 'custom-voice.wav');
      const cleaned = path.basename(rawName).replace(/[^a-zA-Z0-9_.-]/g, '_');
      const filename = cleaned.toLowerCase().endsWith('.wav') ? cleaned : `${cleaned}.wav`;
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length < 44 || body.subarray(0, 4).toString('ascii') !== 'RIFF') {
        res.status(400).json({ error: 'Please upload a valid .wav audio file (max 5 MB).' });
        return;
      }
      await fs.promises.mkdir(VOICES_DIR, { recursive: true });
      await fs.promises.writeFile(path.join(VOICES_DIR, filename), body);
      res.json({ ok: true, filename, sizeBytes: body.length });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }
);

app.delete('/api/voices/:name', async (req, res) => {
  try {
    const safeName = path.basename(req.params.name).replace(/[^a-zA-Z0-9_.-]/g, '');
    if (!safeName.toLowerCase().endsWith('.wav')) {
      res.status(400).json({ error: 'Invalid voice filename.' });
      return;
    }
    await fs.promises.unlink(path.join(VOICES_DIR, safeName)).catch(() => {});
    const settings = await loadSettings();
    if (settings.omniVoiceFile === safeName) {
      await saveSettings({ omniVoiceFile: '' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Settings ───────────────────────────────────────────────────────────────

app.get('/api/settings', async (_req, res) => {
  const settings = await loadSettings();
  res.json(toPublicSettings(settings));
});

app.put('/api/settings', async (req, res) => {
  try {
    const incoming = (req.body ?? {}) as Partial<AppSettings> & { clearOmniApiKey?: boolean };
    if (isLanRequest(req)) {
      delete incoming.omniApiKey;
      delete incoming.clearOmniApiKey;
      delete incoming.lanModeEnabled;
      delete incoming.lanPort;
      delete incoming.runtimeMode;
      delete incoming.omniModelDir;
      delete incoming.omniEngineUrl;
      delete incoming.omniGatewayUrl;
    }
    const saved = await saveSettings(incoming);
    res.json(toPublicSettings(saved));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Memory, Reminders & Assistant Stats ────────────────────────────────────

app.get('/api/memory', async (_req, res) => {
  try {
    const files = await listMemoryFiles();
    const corePromptTokens = await estimateCorePromptTokens();
    res.json({ files, corePromptTokens });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/memory/file', async (req, res) => {
  const relPath = typeof req.query.path === 'string' ? req.query.path : '';
  try {
    const content = await readMemoryFile(relPath);
    res.json({
      path: relPath,
      content,
      ...(relPath === 'SOUL.md' ? { isDefault: isDefaultSoulContent(content) } : {})
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.put('/api/memory/file', async (req, res) => {
  const { path: relPath, content } = (req.body ?? {}) as { path?: string; content?: string };
  if (typeof relPath !== 'string' || typeof content !== 'string') {
    res.status(400).json({ error: 'Both "path" and "content" are required.' });
    return;
  }
  try {
    await writeMemoryFile(relPath, content);
    res.json({
      ok: true,
      path: relPath,
      ...(relPath === 'SOUL.md' ? { isDefault: isDefaultSoulContent(content) } : {})
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/soul/restore-default', async (_req, res) => {
  try {
    const restored = await restoreDefaultSoul();
    res.json(restored);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/reminders/clear-completed', async (_req, res) => {
  try {
    const result = await clearCompletedReminders();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/reminders/due', async (req, res) => {
  try {
    const peek = req.query.peek === '1' || req.query.peek === 'true';
    const result = peek
      ? { due: (await listDueReminders()).due, newlyDue: [] }
      : await checkDueReminders();
    res.json({ due: result.due, newlyDue: result.newlyDue, count: result.due.length });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/reminders/complete', async (req, res) => {
  const { query } = (req.body ?? {}) as { query?: string };
  if (typeof query !== 'string' || !query.trim()) {
    res.status(400).json({ error: '"query" is required.' });
    return;
  }
  try {
    const result = await setReminderCompleted(query, true);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/reminders/snooze', async (req, res) => {
  const { key, minutes } = (req.body ?? {}) as { key?: string; minutes?: number };
  if (typeof key !== 'string' || !key.trim()) {
    res.status(400).json({ error: '"key" is required.' });
    return;
  }
  try {
    const result = await snoozeReminder(key, typeof minutes === 'number' ? minutes : 15);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/photos', async (_req, res) => {
  try {
    const photos = await listSavedPhotos(60);
    res.json({ photos });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/photos/:filename', async (req, res) => {
  let fullPath: string;
  try {
    fullPath = resolveSafePhotoPath(String(req.params.filename ?? ''));
  } catch {
    res.status(400).json({ error: 'Invalid photo filename.' });
    return;
  }
  try {
    await fs.promises.access(fullPath);
  } catch {
    res.status(404).json({ error: 'Photo not found.' });
    return;
  }
  const contentType = fullPath.endsWith('.png') ? 'image/png' : 'image/jpeg';
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(fullPath);
});

app.get('/api/greeting', async (_req, res) => {
  try {
    const greeting = await buildGroundedGreeting();
    res.json({ greeting });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/assistant/stats', async (_req, res) => {
  try {
    res.json(await getAssistantStats());
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── MCP ────────────────────────────────────────────────────────────────────

function estimateActiveToolTokens(mcpConfig: McpConfig): number {
  const activeTools = getActiveTools(mcpManager, mcpConfig);
  if (activeTools.length === 0) return 0;
  return Math.ceil(JSON.stringify(toOpenAiTools(activeTools)).length / 4);
}

app.get('/api/mcp', async (req, res) => {
  const config = await loadMcpConfig();
  const statuses = mcpManager.getStatuses(config);
  const estimatedToolTokens = estimateActiveToolTokens(config);
  res.json(isLanRequest(req) ? { statuses, estimatedToolTokens } : { config, statuses, estimatedToolTokens });
});

app.put('/api/mcp', async (req, res) => {
  try {
    const incoming = (req.body ?? {}) as Partial<McpConfig>;
    const saved = await saveMcpConfig(incoming);
    await mcpManager.sync(saved);
    res.json({
      config: saved,
      statuses: mcpManager.getStatuses(saved),
      estimatedToolTokens: estimateActiveToolTokens(saved)
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/mcp/refresh', async (req, res) => {
  const config = await loadMcpConfig();
  await mcpManager.sync(config);
  const statuses = mcpManager.getStatuses(config);
  const estimatedToolTokens = estimateActiveToolTokens(config);
  res.json(isLanRequest(req) ? { statuses, estimatedToolTokens } : { config, statuses, estimatedToolTokens });
});

app.post('/api/mcp/servers/:id/toggle', async (req, res) => {
  const body = (req.body ?? {}) as { enabled?: unknown };
  if (typeof body.enabled !== 'boolean') {
    res.status(400).json({ error: '"enabled" boolean is required.' });
    return;
  }
  try {
    const saved = await setMcpServerEnabled(req.params.id, body.enabled);
    if (!saved) {
      res.status(404).json({ error: 'MCP server not found.' });
      return;
    }
    await mcpManager.sync(saved);
    const statuses = mcpManager.getStatuses(saved);
    const estimatedToolTokens = estimateActiveToolTokens(saved);
    res.json(isLanRequest(req) ? { statuses, estimatedToolTokens } : { config: saved, statuses, estimatedToolTokens });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Typed text chat via turn_based WS mode ─────────────────────────────────

app.post('/api/chat/text', async (req, res) => {
  const body = (req.body ?? {}) as {
    chatId?: string;
    messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
  };
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (messages.length === 0) {
    res.status(400).json({ error: 'At least one message is required.' });
    return;
  }

  try {
    const [settings, mcpConfig, due] = await Promise.all([
      loadSettings(),
      loadMcpConfig(),
      listDueReminders().catch(() => ({ due: [] }))
    ]);
    const activeTools = settings.omniFcEnabled ? getActiveTools(mcpManager, mcpConfig) : [];
    const mcpSection = settings.omniFcEnabled
      ? [
          formatMcpRoutingSection(activeTools, mcpManager.getStatuses(mcpConfig)),
          formatTextToolPromptSection(activeTools)
        ]
          .filter(Boolean)
          .join('\n\n')
      : undefined;
    const dueLabels = due.due.map((r) => `${r.task} (due ${r.dueLabel})`);
    const [systemPrompt, answerSystemPrompt] = await Promise.all([
      buildOmniSystemPrompt({
        mcpSection,
        dueReminders: dueLabels,
        modality: 'text',
        fcEnabled: settings.omniFcEnabled,
        language: settings.omniLanguage
      }),
      settings.omniFcEnabled
        ? buildOmniSystemPrompt({
            dueReminders: dueLabels,
            modality: 'text',
            fcEnabled: false,
            language: settings.omniLanguage
          })
        : Promise.resolve(undefined)
    ]);

    const { reply, usedTools } = await runTextChatWithTools(messages, {
      tools: activeTools,
      systemPrompt,
      answerSystemPrompt,
      runTextTurn: (msgs, opts) =>
        omniBridge.runTextTurn(msgs, {
          systemPrompt: opts.systemPrompt,
          timeoutMs: opts.timeoutMs
        }),
      timeoutMs: 60_000
    });
    const stored: StoredChatMessage[] = [
      ...messages.map((m, idx) => ({
        id: `u-${Date.now()}-${idx}`,
        role: m.role,
        content: m.content
      })),
      {
        id: `a-${Date.now()}`,
        role: 'assistant',
        content: reply,
        ...(usedTools.length > 0
          ? {
              toolCalls: usedTools.map((tool, idx) => ({
                toolCallId: `text-tool-${Date.now()}-${idx}`,
                toolName: tool.name,
                ...(tool.serverName ? { serverName: tool.serverName } : {}),
                source: tool.source,
                arguments: {},
                status: 'completed' as const
              }))
            }
          : {})
      }
    ];
    const saved = await saveChat({
      id: body.chatId,
      mode: 'text',
      messages: stored
    });
    res.json({ reply, chat: saved, usedTools });
  } catch (err) {
    if (err instanceof OmniBusyError) {
      res.status(409).json({ error: err.message, code: 'session_busy' });
      return;
    }
    if (err instanceof OmniUnreachableError) {
      res.status(503).json({ error: err.message, code: 'backend_unreachable' });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Saved Sessions (Chats) ─────────────────────────────────────────────────

app.get('/api/chats', async (_req, res) => {
  try {
    const chats = await listChats();
    res.json({ chats });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/chats/search', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  try {
    const matches = await searchChats(q);
    res.json({ matches });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/chats/:id', async (req, res) => {
  try {
    const chat = await getChat(req.params.id);
    if (!chat) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    res.json(chat);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.put('/api/chats/:id', async (req, res) => {
  const body = (req.body ?? {}) as {
    title?: string;
    mode?: 'text' | 'voice' | 'omni';
    messages?: StoredChatMessage[];
    reflectedAt?: string;
  };
  try {
    const saved = await saveChat({
      id: req.params.id,
      title: body.title,
      mode: body.mode,
      reflectedAt: body.reflectedAt,
      messages: Array.isArray(body.messages) ? body.messages : []
    });
    res.json(saved);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.delete('/api/chats/:id', async (req, res) => {
  try {
    const deleted = await deleteChat(req.params.id);
    res.json({ ok: true, deleted });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Reflection (with turn_based + deterministic fallback) ──────────────────

app.post('/api/chat/reflect', async (req, res) => {
  const body = (req.body ?? {}) as {
    chatId?: string;
    messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
  };
  const messages = Array.isArray(body.messages) ? body.messages : [];
  try {
    const settings = await loadSettings();
    const outcome = await generateReflection(messages, settings, {
      runTextTurn: (msgs, opts) =>
        omniBridge.runTextTurn(msgs, {
          systemPrompt: opts.systemPrompt,
          timeoutMs: opts.timeoutMs,
          signal: opts.signal
        })
    });
    if (body.chatId) {
      const existing = await getChat(body.chatId).catch(() => null);
      if (existing) {
        await saveChat({
          ...existing,
          reflectedAt: new Date().toISOString()
        });
      }
    }
    res.json(outcome);
  } catch (err) {
    if (err instanceof ReflectionTimeoutError) {
      res.status(504).json({ error: err.message });
      return;
    }
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/reflection/apply', async (req, res) => {
  const { memoryFacts, voiceCues } = (req.body ?? {}) as {
    memoryFacts?: string[];
    voiceCues?: string[];
  };
  try {
    const applied = await applyReflectionSelections(
      Array.isArray(memoryFacts) ? memoryFacts : [],
      Array.isArray(voiceCues) ? voiceCues : []
    );
    res.json(applied);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/reflection/undo', async (req, res) => {
  const { previousMemoryContent, previousVoiceContent } = (req.body ?? {}) as {
    previousMemoryContent?: string;
    previousVoiceContent?: string;
  };
  try {
    await undoReflectionSnapshot({ previousMemoryContent, previousVoiceContent });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Static SPA serving when web/dist is built ──────────────────────────────

if (fs.existsSync(WEB_DIST_DIR)) {
  app.use(express.static(WEB_DIST_DIR));
  app.get('/{*splat}', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path === OMNI_WS_PATH) {
      next();
      return;
    }
    res.sendFile(path.join(WEB_DIST_DIR, 'index.html'));
  });
}

// ── Boot & Shutdown ────────────────────────────────────────────────────────

async function main(): Promise<void> {
  await ensureDataDir();
  await cleanupStaleLlamaServer();
  const [settings, mcpConfig] = await Promise.all([loadSettings(), loadMcpConfig()]);
  void mcpManager.sync(mcpConfig);

  const server = http.createServer(app);
  server.on('upgrade', async (req, socket, head) => {
    if (isProxiedRemoteRequest(req)) {
      const device = await lanAuth.verifyRequestToken(req);
      if (!device) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      omniBridge.handleUpgrade(req, socket, head, 'lan');
      return;
    }
    omniBridge.handleUpgrade(req, socket, head, 'local');
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        console.error(
          `[my-marimo] Port ${PORT} is already in use on ${HOST}. Stop the existing server or start with PORT=<other-port>.`
        );
      } else if (err.code === 'EACCES') {
        console.error(
          `[my-marimo] Permission denied binding ${HOST}:${PORT}. Choose a port >= 1024 (for example PORT=3456).`
        );
      } else {
        console.error(`[my-marimo] Failed to start server on ${HOST}:${PORT}: ${err.message}`);
      }
      reject(err);
    };
    server.once('error', onError);
    server.listen(PORT, HOST, () => {
      server.removeListener('error', onError);
      console.log(`[my-marimo] Local server ready at http://${HOST}:${PORT}`);
      resolve();
    });
  }).catch(() => {
    process.exit(1);
  });

  if (settings.lanModeEnabled) {
    try {
      await startLanServer(settings.lanPort);
      const ips = getLanIps();
      console.log(
        `[my-marimo] LAN HTTPS ready on ${ips.map((ip) => `https://${ip}:${settings.lanPort}/`).join(', ') || `port ${settings.lanPort}`}`
      );
    } catch (err) {
      console.warn(`[my-marimo] LAN HTTPS failed to start: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const shutdown = async () => {
    await omniBridge.forceCloseActive('server_shutdown');
    await runtimeManager.stop();
    await stopLanServer();
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main();
