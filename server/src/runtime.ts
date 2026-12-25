import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { DATA_DIR, type AppSettings } from './config.js';

const execFileAsync = promisify(execFile);
import {
  LLAMA_PID_FILE,
  cleanupStaleLlamaServer,
  clearPidFile,
  writePidFile
} from './lifecycle.js';
import { clearLlmRuntimeCaches } from './llm.js';

export const MODELS_DIR = path.join(DATA_DIR, 'models');
export const BIN_DIR = path.join(DATA_DIR, 'bin');
export const ADAPTERS_DIR = path.join(DATA_DIR, 'adapters');
export const ADAPTER_MANIFEST_PATH = path.join(ADAPTERS_DIR, '.manifest.json');
export const RUNTIME_STATE_PATH = path.join(DATA_DIR, 'runtime-state.json');

const PART_SUFFIX = '.part';
const DEFAULT_LLAMA_PORT_START = 18766;
const DEFAULT_LLAMA_PORT_END = 18800;
const GGUF_MAGIC = Buffer.from('GGUF', 'ascii');
export const DEFAULT_LLAMA_CPP_RELEASE = 'b9371';

export type ModelProviderId = 'huggingface' | 'modelscope';
export type HardwareBackend = 'metal' | 'cuda' | 'vulkan' | 'cpu';

export interface LlamaReleaseAsset {
  tag: string;
  asset: string;
  url: string;
  archiveType: 'tar.gz' | 'zip';
  backend: HardwareBackend;
  approxBytes: number;
}

export interface LlamaInstallProgress {
  active: boolean;
  phase: 'idle' | 'start' | 'transfer' | 'extracting' | 'done' | 'error' | 'cancelled';
  tag?: string;
  asset?: string;
  backend?: HardwareBackend;
  bytesDone: number;
  bytesTotal: number;
  error?: string;
  path?: string;
}

export interface ModelPreset {
  id: string;
  label: string;
  filename: string;
  approxBytes: number;
  description: string;
  urls: Record<ModelProviderId, string>;
}

export const MODEL_PRESETS: ModelPreset[] = [
  {
    id: 'minicpm5-2b-q4_k_m',
    label: 'MiniCPM5-2B Q4_K_M',
    filename: 'MiniCPM5-2B-Q4_K_M.gguf',
    approxBytes: 1_560_000_000,
    description: 'Recommended balance of speed and quality (~1.56 GB, fits 4 GB GPU or CPU).',
    urls: {
      huggingface:
        'https://huggingface.co/openbmb/MiniCPM5-2B-GGUF/resolve/main/MiniCPM5-2B-Q4_K_M.gguf',
      modelscope:
        'https://modelscope.cn/models/OpenBMB/MiniCPM5-2B-GGUF/resolve/master/MiniCPM5-2B-Q4_K_M.gguf'
    }
  },
  {
    id: 'minicpm5-2b-q8_0',
    label: 'MiniCPM5-2B Q8_0',
    filename: 'MiniCPM5-2B-Q8_0.gguf',
    approxBytes: 2_680_000_000,
    description: 'Higher precision quantization (~2.68 GB, best on 8 GB+ RAM/VRAM).',
    urls: {
      huggingface:
        'https://huggingface.co/openbmb/MiniCPM5-2B-GGUF/resolve/main/MiniCPM5-2B-Q8_0.gguf',
      modelscope:
        'https://modelscope.cn/models/OpenBMB/MiniCPM5-2B-GGUF/resolve/master/MiniCPM5-2B-Q8_0.gguf'
    }
  }
];

export interface LocalModelEntry {
  name: string;
  path: string;
  sizeBytes: number;
  modifiedAt: string;
  source: 'managed-dir' | 'registered';
}

export interface AdapterManifestEntry {
  filename: string;
  displayName: string;
  aliases: string[];
  addedAt: string;
}

export interface AdapterManifest {
  version: number;
  items: AdapterManifestEntry[];
}

export interface AdapterListItem {
  name: string;
  path: string;
  displayName: string;
  aliases: string[];
  sizeBytes: number;
  preloaded: boolean;
}

export interface RuntimeStateFile {
  registeredModels: string[];
  lastModelPath: string;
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
  available: HardwareBackend[];
  recommended: HardwareBackend;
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
  platform: NodeJS.Platform;
  arch: string;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fssync.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fssync.accessSync(filePath, fssync.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function findBinaryOnPath(name: string): string | null {
  const exeName = process.platform === 'win32' && !name.endsWith('.exe') ? `${name}.exe` : name;
  const pathVar = process.env.PATH ?? '';
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function detectLlamaServerBinary(): string | null {
  const override = process.env.MARIMO_LLAMA_SERVER?.trim();
  if (override && isExecutableFile(override)) {
    return path.resolve(override);
  }

  const exeName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const managedCandidate = path.join(BIN_DIR, exeName);
  if (isExecutableFile(managedCandidate)) {
    return path.resolve(managedCandidate);
  }

  const bundledDir = process.env.MARIMO_BUNDLED_BIN_DIR?.trim();
  if (bundledDir) {
    const bundledCandidate = path.join(bundledDir, exeName);
    if (isExecutableFile(bundledCandidate)) {
      return path.resolve(bundledCandidate);
    }
  }

  for (const stagedDir of [
    path.resolve(process.cwd(), 'src-tauri', 'resources', 'llama-bin'),
    path.resolve(process.cwd(), '..', 'src-tauri', 'resources', 'llama-bin')
  ]) {
    const stagedCandidate = path.join(stagedDir, exeName);
    if (isExecutableFile(stagedCandidate)) {
      return stagedCandidate;
    }
  }

  const onPath = findBinaryOnPath(exeName);
  if (onPath) return path.resolve(onPath);

  if (process.platform !== 'win32') {
    for (const fallback of ['/usr/local/bin/llama-server', '/opt/homebrew/bin/llama-server']) {
      if (isExecutableFile(fallback)) return fallback;
    }
  }

  return null;
}

function hasVulkanRuntime(): boolean {
  if (process.platform === 'linux') {
    if (findBinaryOnPath('vulkaninfo')) return true;
    const libCandidates = [
      '/usr/lib/x86_64-linux-gnu/libvulkan.so.1',
      '/usr/lib/aarch64-linux-gnu/libvulkan.so.1',
      '/usr/lib64/libvulkan.so.1',
      '/usr/lib/libvulkan.so.1'
    ];
    return libCandidates.some((p) => {
      try {
        return fssync.statSync(p).isFile();
      } catch {
        return false;
      }
    });
  }
  if (process.platform === 'win32' && process.arch === 'x64') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    try {
      return fssync.statSync(path.join(sysRoot, 'System32', 'vulkan-1.dll')).isFile();
    } catch {
      return false;
    }
  }
  return false;
}

export function detectHardwareBackend(): BackendInfo {
  const available: HardwareBackend[] = [];
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    available.push('metal');
  }
  if (findBinaryOnPath('nvidia-smi')) {
    available.push('cuda');
  }
  if (hasVulkanRuntime()) {
    available.push('vulkan');
  }
  available.push('cpu');
  return {
    available,
    recommended: available[0]
  };
}

export function resolveLlamaReleaseAsset(params: {
  platform?: NodeJS.Platform;
  arch?: string;
  backend?: HardwareBackend | 'auto';
  tag?: string;
}): LlamaReleaseAsset | null {
  const plat = params.platform ?? process.platform;
  const arch = params.arch ?? process.arch;
  const tag = (params.tag || process.env.MARIMO_LLAMA_RELEASE || DEFAULT_LLAMA_CPP_RELEASE).trim();
  const requested = params.backend ?? 'auto';
  const baseUrl = `https://github.com/ggml-org/llama.cpp/releases/download/${encodeURIComponent(tag)}`;

  if (plat === 'darwin' && arch === 'arm64') {
    const asset = `llama-${tag}-bin-macos-arm64.tar.gz`;
    return {
      tag,
      asset,
      url: `${baseUrl}/${asset}`,
      archiveType: 'tar.gz',
      backend: 'metal',
      approxBytes: 10_000_000
    };
  }
  if (plat === 'darwin' && arch === 'x64') {
    const asset = `llama-${tag}-bin-macos-x64.tar.gz`;
    return {
      tag,
      asset,
      url: `${baseUrl}/${asset}`,
      archiveType: 'tar.gz',
      backend: 'cpu',
      approxBytes: 10_000_000
    };
  }
  if (plat === 'linux' && (arch === 'x64' || arch === 'arm64')) {
    const useVulkan = requested === 'vulkan' || (requested === 'auto' && hasVulkanRuntime());
    const asset = useVulkan
      ? `llama-${tag}-bin-ubuntu-vulkan-${arch}.tar.gz`
      : `llama-${tag}-bin-ubuntu-${arch}.tar.gz`;
    return {
      tag,
      asset,
      url: `${baseUrl}/${asset}`,
      archiveType: 'tar.gz',
      backend: useVulkan ? 'vulkan' : 'cpu',
      approxBytes: useVulkan ? 32_000_000 : 15_000_000
    };
  }
  if (plat === 'win32' && arch === 'x64') {
    const useVulkan = requested === 'vulkan' || (requested === 'auto' && hasVulkanRuntime());
    const asset = useVulkan
      ? `llama-${tag}-bin-win-vulkan-x64.zip`
      : `llama-${tag}-bin-win-cpu-x64.zip`;
    return {
      tag,
      asset,
      url: `${baseUrl}/${asset}`,
      archiveType: 'zip',
      backend: useVulkan ? 'vulkan' : 'cpu',
      approxBytes: useVulkan ? 33_000_000 : 16_000_000
    };
  }
  if (plat === 'win32' && arch === 'arm64') {
    const asset = `llama-${tag}-bin-win-cpu-arm64.zip`;
    return {
      tag,
      asset,
      url: `${baseUrl}/${asset}`,
      archiveType: 'zip',
      backend: 'cpu',
      approxBytes: 10_000_000
    };
  }
  return null;
}

export function getRecommendedLlamaRelease(backend: HardwareBackend | 'auto' = 'auto'): LlamaReleaseAsset | null {
  return resolveLlamaReleaseAsset({ backend });
}

export async function ensureRuntimeDirs(): Promise<void> {
  await Promise.all([
    fs.mkdir(MODELS_DIR, { recursive: true }),
    fs.mkdir(BIN_DIR, { recursive: true }),
    fs.mkdir(ADAPTERS_DIR, { recursive: true })
  ]);
}

async function readRuntimeState(): Promise<RuntimeStateFile> {
  try {
    const raw = await fs.readFile(RUNTIME_STATE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<RuntimeStateFile>;
    return {
      registeredModels: Array.isArray(parsed.registeredModels)
        ? parsed.registeredModels.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        : [],
      lastModelPath: typeof parsed.lastModelPath === 'string' ? parsed.lastModelPath : ''
    };
  } catch {
    return { registeredModels: [], lastModelPath: '' };
  }
}

async function writeRuntimeState(state: RuntimeStateFile): Promise<void> {
  await fs.mkdir(path.dirname(RUNTIME_STATE_PATH), { recursive: true });
  const tmp = `${RUNTIME_STATE_PATH}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, RUNTIME_STATE_PATH);
}

function shouldSkipModelEntry(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith(PART_SUFFIX) ||
    lower.endsWith('.bak') ||
    lower.endsWith('.update-staging') ||
    lower.startsWith('.')
  );
}

async function walkGgufFiles(rootDir: string): Promise<string[]> {
  const results: string[] = [];
  let entries: fssync.Dirent[];
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    if (shouldSkipModelEntry(entry.name)) continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkGgufFiles(full)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.gguf')) {
      results.push(full);
    }
  }
  return results;
}

export async function listLocalModels(): Promise<LocalModelEntry[]> {
  await ensureRuntimeDirs();
  const seen = new Set<string>();
  const models: LocalModelEntry[] = [];

  for (const filePath of await walkGgufFiles(MODELS_DIR)) {
    try {
      const resolved = path.resolve(filePath);
      if (seen.has(resolved)) continue;
      const stat = await fs.stat(resolved);
      if (!stat.isFile()) continue;
      seen.add(resolved);
      models.push({
        name: path.basename(resolved),
        path: resolved,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        source: 'managed-dir'
      });
    } catch {
      // Ignore unreadable files.
    }
  }

  const state = await readRuntimeState();
  for (const rawPath of state.registeredModels) {
    try {
      const resolved = path.resolve(rawPath);
      if (seen.has(resolved) || !resolved.toLowerCase().endsWith('.gguf')) continue;
      const stat = await fs.stat(resolved);
      if (!stat.isFile()) continue;
      seen.add(resolved);
      models.push({
        name: path.basename(resolved),
        path: resolved,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        source: 'registered'
      });
    } catch {
      // Skip vanished external paths.
    }
  }

  return models.sort((a, b) => a.name.localeCompare(b.name));
}

export async function validateGgufMagic(filePath: string): Promise<boolean> {
  const handle = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buf, 0, 4, 0);
    return bytesRead === 4 && buf.equals(GGUF_MAGIC);
  } finally {
    await handle.close();
  }
}

export async function registerLocalModel(filePath: string): Promise<LocalModelEntry> {
  const trimmed = filePath.trim();
  if (!trimmed) {
    throw new Error('Model file path is required.');
  }
  const resolved = path.resolve(trimmed);
  if (!resolved.toLowerCase().endsWith('.gguf')) {
    throw new Error('Selected model file must have a .gguf extension.');
  }
  let stat: fssync.Stats;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw new Error(`Model file not found: ${resolved}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Path is not a file: ${resolved}`);
  }
  const validHeader = await validateGgufMagic(resolved);
  if (!validHeader) {
    throw new Error('File does not appear to be a valid GGUF binary (missing GGUF header).');
  }

  const state = await readRuntimeState();
  if (!state.registeredModels.includes(resolved)) {
    state.registeredModels.push(resolved);
  }
  state.lastModelPath = resolved;
  await writeRuntimeState(state);

  return {
    name: path.basename(resolved),
    path: resolved,
    sizeBytes: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    source: 'registered'
  };
}

// ── Adapter manifest & upload management ───────────────────────────────────

export function sanitizeAdapterFilename(rawName: string): string {
  const base = path.basename(rawName.trim()).replace(/[^a-zA-Z0-9_.-]/g, '-');
  if (!base || base === '.' || base === '..') {
    throw new Error('Invalid adapter filename.');
  }
  if (base.toLowerCase().endsWith('.safetensors')) {
    throw new Error(
      'Only .gguf LoRA adapters are supported. Convert PEFT safetensors first with convert_lora_to_gguf.py --base openbmb/MiniCPM5-2B.'
    );
  }
  if (!base.toLowerCase().endsWith('.gguf')) {
    throw new Error('Adapter file must end with .gguf.');
  }
  return base;
}

export async function readAdapterManifest(): Promise<AdapterManifest> {
  try {
    const raw = await fs.readFile(ADAPTER_MANIFEST_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<AdapterManifest>;
    const items = Array.isArray(parsed.items)
      ? parsed.items
          .filter(
            (it): it is AdapterManifestEntry =>
              Boolean(it && typeof it === 'object' && typeof it.filename === 'string')
          )
          .map((it) => ({
            filename: path.basename(it.filename),
            displayName:
              typeof it.displayName === 'string' && it.displayName.trim()
                ? it.displayName.trim()
                : path.basename(it.filename, '.gguf'),
            aliases: Array.isArray(it.aliases)
              ? it.aliases.map((a) => String(a).trim()).filter(Boolean)
              : [],
            addedAt: typeof it.addedAt === 'string' ? it.addedAt : ''
          }))
      : [];
    return { version: 1, items };
  } catch {
    return { version: 1, items: [] };
  }
}

async function writeAdapterManifest(manifest: AdapterManifest): Promise<void> {
  await ensureRuntimeDirs();
  const tmp = `${ADAPTER_MANIFEST_PATH}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, ADAPTER_MANIFEST_PATH);
}

export async function listAdaptersWithManifest(
  preloadedPaths: string[] = []
): Promise<AdapterListItem[]> {
  await ensureRuntimeDirs();
  const manifest = await readAdapterManifest();
  const byFile = new Map(manifest.items.map((it) => [it.filename.toLowerCase(), it]));
  const preloadedSet = new Set(preloadedPaths.map((p) => path.resolve(p).toLowerCase()));

  let entries: fssync.Dirent[] = [];
  try {
    entries = await fs.readdir(ADAPTERS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: AdapterListItem[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.gguf')) continue;
    if (shouldSkipModelEntry(entry.name)) continue;
    const full = path.resolve(ADAPTERS_DIR, entry.name);
    let sizeBytes = 0;
    try {
      sizeBytes = (await fs.stat(full)).size;
    } catch {
      continue;
    }
    const meta = byFile.get(entry.name.toLowerCase());
    out.push({
      name: entry.name,
      path: full,
      displayName: meta?.displayName || entry.name.replace(/\.gguf$/i, ''),
      aliases: meta?.aliases ?? [],
      sizeBytes,
      preloaded: preloadedSet.has(full.toLowerCase())
    });
  }

  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveAdapterFile(input: {
  filename: string;
  buffer: Buffer;
  displayName?: string;
  aliases?: string[];
}): Promise<AdapterListItem> {
  await ensureRuntimeDirs();
  const filename = sanitizeAdapterFilename(input.filename);
  if (input.buffer.length < 4 || !input.buffer.subarray(0, 4).equals(GGUF_MAGIC)) {
    throw new Error('Uploaded file is not a valid GGUF adapter (missing GGUF magic header).');
  }

  const dest = path.resolve(ADAPTERS_DIR, filename);
  if (!dest.startsWith(`${path.resolve(ADAPTERS_DIR)}${path.sep}`)) {
    throw new Error('Invalid adapter target path.');
  }
  const tmp = `${dest}${PART_SUFFIX}`;
  await fs.writeFile(tmp, input.buffer);
  await fs.rename(tmp, dest);

  const manifest = await readAdapterManifest();
  const displayName = input.displayName?.trim() || filename.replace(/\.gguf$/i, '');
  const aliases = (input.aliases ?? []).map((a) => a.trim()).filter(Boolean);
  const existingIdx = manifest.items.findIndex(
    (it) => it.filename.toLowerCase() === filename.toLowerCase()
  );
  const entry: AdapterManifestEntry = {
    filename,
    displayName,
    aliases,
    addedAt: new Date().toISOString()
  };
  if (existingIdx >= 0) {
    manifest.items[existingIdx] = { ...manifest.items[existingIdx], ...entry };
  } else {
    manifest.items.push(entry);
  }
  await writeAdapterManifest(manifest);

  return {
    name: filename,
    path: dest,
    displayName,
    aliases,
    sizeBytes: input.buffer.length,
    preloaded: false
  };
}

export async function updateAdapterMetadata(
  rawName: string,
  patch: { displayName?: string; aliases?: string[] }
): Promise<AdapterManifestEntry> {
  const filename = sanitizeAdapterFilename(rawName);
  const full = path.resolve(ADAPTERS_DIR, filename);
  await fs.access(full);

  const manifest = await readAdapterManifest();
  const idx = manifest.items.findIndex(
    (it) => it.filename.toLowerCase() === filename.toLowerCase()
  );
  const current: AdapterManifestEntry =
    idx >= 0
      ? manifest.items[idx]
      : {
          filename,
          displayName: filename.replace(/\.gguf$/i, ''),
          aliases: [],
          addedAt: new Date().toISOString()
        };

  const next: AdapterManifestEntry = {
    ...current,
    displayName:
      typeof patch.displayName === 'string' && patch.displayName.trim()
        ? patch.displayName.trim()
        : current.displayName,
    aliases: Array.isArray(patch.aliases)
      ? patch.aliases.map((a) => String(a).trim()).filter(Boolean)
      : current.aliases
  };
  if (idx >= 0) {
    manifest.items[idx] = next;
  } else {
    manifest.items.push(next);
  }
  await writeAdapterManifest(manifest);
  return next;
}

export async function deleteAdapterFile(rawName: string): Promise<boolean> {
  const filename = sanitizeAdapterFilename(rawName);
  const full = path.resolve(ADAPTERS_DIR, filename);
  if (!full.startsWith(`${path.resolve(ADAPTERS_DIR)}${path.sep}`)) {
    throw new Error('Invalid adapter path.');
  }

  let deleted = false;
  try {
    await fs.unlink(full);
    deleted = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  const manifest = await readAdapterManifest();
  const nextItems = manifest.items.filter(
    (it) => it.filename.toLowerCase() !== filename.toLowerCase()
  );
  if (nextItems.length !== manifest.items.length) {
    await writeAdapterManifest({ ...manifest, items: nextItems });
  }
  return deleted;
}

// ── Environment check ──────────────────────────────────────────────────────

export async function runEnvCheck(): Promise<EnvCheckResult> {
  await ensureRuntimeDirs();
  let dataDirWritable = false;
  try {
    const probe = path.join(DATA_DIR, `.probe-${Date.now()}`);
    await fs.writeFile(probe, 'ok', 'utf8');
    await fs.unlink(probe);
    dataDirWritable = true;
  } catch {
    dataDirWritable = false;
  }

  let freeBytes: number | null = null;
  try {
    const stat = await fs.statfs(DATA_DIR);
    freeBytes = Number(stat.bavail) * Number(stat.bsize);
  } catch {
    freeBytes = null;
  }

  const llamaServerPath = detectLlamaServerBinary();
  const [models, adapters] = await Promise.all([listLocalModels(), listAdaptersWithManifest()]);

  return {
    dataDir: DATA_DIR,
    dataDirWritable,
    freeBytes,
    llamaServerFound: Boolean(llamaServerPath),
    llamaServerPath,
    llamaRelease: getRecommendedLlamaRelease(),
    backend: detectHardwareBackend(),
    modelCount: models.length,
    adapterCount: adapters.length,
    platform: process.platform,
    arch: process.arch
  };
}

// ── Official llama.cpp llama-server installer ──────────────────────────────

async function findFileRecursive(rootDir: string, filename: string): Promise<string | null> {
  const entries = await fs.readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isFile() && entry.name === filename) {
      return full;
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const found = await findFileRecursive(path.join(rootDir, entry.name), filename);
      if (found) return found;
    }
  }
  return null;
}

function isRuntimeCompanionFile(name: string, exeName: string): boolean {
  if (name === exeName) return true;
  const lower = name.toLowerCase();
  return (
    lower.endsWith('.dll') ||
    lower.endsWith('.dylib') ||
    lower.endsWith('.so') ||
    lower.includes('.so.') ||
    lower.endsWith('.metal') ||
    lower.endsWith('.msl')
  );
}

async function extractArchiveToDir(
  archivePath: string,
  archiveType: 'tar.gz' | 'zip',
  extractDir: string
): Promise<void> {
  if (archiveType === 'tar.gz') {
    await execFileAsync('tar', ['-xzf', archivePath, '-C', extractDir]);
    return;
  }
  if (process.platform === 'win32') {
    try {
      await execFileAsync('tar', ['-xf', archivePath, '-C', extractDir]);
      return;
    } catch {
      await execFileAsync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`
      ]);
      return;
    }
  }
  await execFileAsync('unzip', ['-o', archivePath, '-d', extractDir]);
}

export async function installLlamaServerToBinDir(params: {
  backend?: HardwareBackend | 'auto';
  tag?: string;
  url?: string;
  archiveType?: 'tar.gz' | 'zip';
  destDir?: string;
  signal: AbortSignal;
  onProgress: (progress: LlamaInstallProgress) => void;
}): Promise<string> {
  await ensureRuntimeDirs();
  const targetDir = path.resolve(params.destDir || BIN_DIR);
  await fs.mkdir(targetDir, { recursive: true });

  const resolved = resolveLlamaReleaseAsset({
    backend: params.backend ?? 'auto',
    tag: params.tag
  });
  const url = params.url?.trim() || resolved?.url;
  const archiveType =
    params.archiveType ??
    (url?.toLowerCase().endsWith('.zip') ? 'zip' : resolved?.archiveType ?? 'tar.gz');
  const assetName =
    resolved?.asset || (url ? path.basename(new URL(url).pathname) : 'llama-server-archive');
  const tag = params.tag || resolved?.tag || DEFAULT_LLAMA_CPP_RELEASE;
  const backend = resolved?.backend ?? 'cpu';

  if (!url) {
    throw new Error(
      `No prebuilt llama-server release is configured for ${process.platform}/${process.arch}.`
    );
  }

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'marimo-llama-install-'));
  const archivePath = path.join(tmpRoot, assetName);
  const extractDir = path.join(tmpRoot, 'extract');
  await fs.mkdir(extractDir, { recursive: true });

  try {
    params.onProgress({
      active: true,
      phase: 'start',
      tag,
      asset: assetName,
      backend,
      bytesDone: 0,
      bytesTotal: resolved?.approxBytes ?? 0
    });

    const resp = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': 'My-Marimo/0.4' },
      redirect: 'follow',
      signal: params.signal
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`Failed to download llama-server (HTTP ${resp.status}).`);
    }

    const contentLength = Number(resp.headers.get('content-length') ?? 0);
    const bytesTotal = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0;
    let bytesDone = 0;

    const writeStream = fssync.createWriteStream(archivePath);
    const bodyStream = Readable.fromWeb(resp.body as import('node:stream/web').ReadableStream);
    let lastEmit = 0;

    try {
      for await (const chunk of bodyStream) {
        if (params.signal.aborted) {
          throw new Error('Download cancelled.');
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (!writeStream.write(buf)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              cleanup();
              resolve();
            };
            const onError = (err: Error) => {
              cleanup();
              reject(err);
            };
            const onClose = () => {
              cleanup();
              reject(new Error('Write stream closed unexpectedly during llama-server download.'));
            };
            const cleanup = () => {
              writeStream.off('drain', onDrain);
              writeStream.off('error', onError);
              writeStream.off('close', onClose);
            };
            writeStream.once('drain', onDrain);
            writeStream.once('error', onError);
            writeStream.once('close', onClose);
          });
        }
        bytesDone += buf.length;
        const now = Date.now();
        if (now - lastEmit >= 100) {
          lastEmit = now;
          params.onProgress({
            active: true,
            phase: 'transfer',
            tag,
            asset: assetName,
            backend,
            bytesDone,
            bytesTotal
          });
        }
      }

      await new Promise<void>((resolve, reject) => {
        writeStream.end((err?: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
      });
    } catch (err) {
      writeStream.destroy();
      throw err;
    }

    if (params.signal.aborted) {
      throw new Error('Download cancelled.');
    }

    params.onProgress({
      active: true,
      phase: 'extracting',
      tag,
      asset: assetName,
      backend,
      bytesDone,
      bytesTotal: bytesTotal || bytesDone
    });

    await extractArchiveToDir(archivePath, archiveType, extractDir);

    const exeName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
    const foundBinary = await findFileRecursive(extractDir, exeName);
    if (!foundBinary) {
      throw new Error(`Archive ${assetName} did not contain ${exeName}.`);
    }

    const binSourceDir = path.dirname(foundBinary);
    const entries = await fs.readdir(binSourceDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!isRuntimeCompanionFile(entry.name, exeName)) continue;
      const src = path.join(binSourceDir, entry.name);
      const dst = path.join(targetDir, entry.name);
      if (entry.isSymbolicLink()) {
        const linkTarget = await fs.readlink(src);
        await fs.rm(dst, { force: true });
        await fs.symlink(linkTarget, dst);
      } else if (entry.isFile()) {
        const tmpDst = `${dst}.tmp-${process.pid}`;
        await fs.copyFile(src, tmpDst);
        if (process.platform !== 'win32' && entry.name === exeName) {
          await fs.chmod(tmpDst, 0o755);
        }
        await fs.rename(tmpDst, dst);
      }
    }

    const installedPath = path.join(targetDir, exeName);
    if (process.platform !== 'win32') {
      await fs.chmod(installedPath, 0o755);
    }
    if (!isExecutableFile(installedPath)) {
      throw new Error(`Installed binary at ${installedPath} is not executable.`);
    }

    params.onProgress({
      active: false,
      phase: 'done',
      tag,
      asset: assetName,
      backend,
      bytesDone,
      bytesTotal: bytesTotal || bytesDone,
      path: installedPath
    });
    return installedPath;
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

// ── Atomic resumable GGUF downloader ───────────────────────────────────────

export async function downloadModelToDisk(params: {
  url: string;
  filename: string;
  provider?: ModelProviderId;
  signal: AbortSignal;
  onProgress: (progress: DownloadProgress) => void;
}): Promise<string> {
  await ensureRuntimeDirs();
  const safeName = path.basename(params.filename.trim()).replace(/[^a-zA-Z0-9_.-]/g, '-');
  if (!safeName.toLowerCase().endsWith('.gguf')) {
    throw new Error('Downloaded model filename must end with .gguf.');
  }

  const destPath = path.resolve(MODELS_DIR, safeName);
  const partPath = `${destPath}${PART_SUFFIX}`;

  let existingBytes = 0;
  try {
    existingBytes = (await fs.stat(partPath)).size;
  } catch {
    existingBytes = 0;
  }

  const headers: Record<string, string> = {
    'User-Agent': 'My-Marimo/0.4'
  };
  if (existingBytes > 0) {
    headers.Range = `bytes=${existingBytes}-`;
  }

  const resp = await fetch(params.url, {
    method: 'GET',
    headers,
    redirect: 'follow',
    signal: params.signal
  });

  if (resp.status === 416 && existingBytes > 0) {
    // Partial file already holds the entire payload.
    await fs.rename(partPath, destPath);
    params.onProgress({
      active: false,
      phase: 'done',
      filename: safeName,
      provider: params.provider,
      bytesDone: existingBytes,
      bytesTotal: existingBytes,
      path: destPath
    });
    return destPath;
  }

  if (!resp.ok || !resp.body) {
    throw new Error(`Download failed with HTTP ${resp.status}`);
  }

  const resumed = resp.status === 206 && existingBytes > 0;
  let bytesDone = resumed ? existingBytes : 0;
  const contentLength = Number(resp.headers.get('content-length') ?? 0);
  const bytesTotal =
    Number.isFinite(contentLength) && contentLength > 0
      ? resumed
        ? existingBytes + contentLength
        : contentLength
      : 0;

  params.onProgress({
    active: true,
    phase: 'start',
    filename: safeName,
    provider: params.provider,
    bytesDone,
    bytesTotal
  });

  const writeStream = fssync.createWriteStream(partPath, {
    flags: resumed ? 'a' : 'w'
  });

  const bodyStream = Readable.fromWeb(resp.body as import('node:stream/web').ReadableStream);
  let lastEmit = 0;

  try {
    for await (const chunk of bodyStream) {
      if (params.signal.aborted) {
        throw new Error('Download cancelled.');
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!writeStream.write(buf)) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            cleanup();
            resolve();
          };
          const onError = (err: Error) => {
            cleanup();
            reject(err);
          };
          const onClose = () => {
            cleanup();
            reject(new Error('Write stream closed unexpectedly during download.'));
          };
          const cleanup = () => {
            writeStream.off('drain', onDrain);
            writeStream.off('error', onError);
            writeStream.off('close', onClose);
          };
          writeStream.once('drain', onDrain);
          writeStream.once('error', onError);
          writeStream.once('close', onClose);
        });
      }
      bytesDone += buf.length;
      const now = Date.now();
      if (now - lastEmit >= 120) {
        lastEmit = now;
        params.onProgress({
          active: true,
          phase: 'transfer',
          filename: safeName,
          provider: params.provider,
          bytesDone,
          bytesTotal
        });
      }
    }

    await new Promise<void>((resolve, reject) => {
      writeStream.end((err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });

    await fs.rename(partPath, destPath);
    params.onProgress({
      active: false,
      phase: 'done',
      filename: safeName,
      provider: params.provider,
      bytesDone,
      bytesTotal: bytesTotal || bytesDone,
      path: destPath
    });
    return destPath;
  } catch (err) {
    writeStream.destroy();
    throw err;
  }
}

// ── Port finder & managed llama-server lifecycle ───────────────────────────

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

async function pickLlamaPort(
  start = DEFAULT_LLAMA_PORT_START,
  end = DEFAULT_LLAMA_PORT_END
): Promise<number> {
  for (let port = start; port <= end; port += 1) {
    if (await isPortFree(port)) return port;
  }
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.once('listening', () => {
      const addr = server.address() as net.AddressInfo;
      server.close(() => resolve(addr.port));
    });
    server.listen(0, '127.0.0.1');
  });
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

export class LlamaServerManager {
  private proc: ChildProcess | null = null;
  private port: number | null = null;
  private modelPath: string | null = null;
  private loadedAdapters: string[] = [];
  private lastStderr: string[] = [];
  private startPromise: Promise<ManagedLlamaStatus> | null = null;
  private downloadController: AbortController | null = null;
  private downloadProgress: DownloadProgress = {
    active: false,
    phase: 'idle',
    bytesDone: 0,
    bytesTotal: 0
  };
  private llamaInstallController: AbortController | null = null;
  private llamaInstallProgress: LlamaInstallProgress = {
    active: false,
    phase: 'idle',
    bytesDone: 0,
    bytesTotal: 0
  };

  getLlamaInstallProgress(): LlamaInstallProgress {
    return { ...this.llamaInstallProgress };
  }

  cancelLlamaInstall(): boolean {
    if (!this.llamaInstallController) return false;
    this.llamaInstallController.abort();
    this.llamaInstallController = null;
    this.llamaInstallProgress = {
      ...this.llamaInstallProgress,
      active: false,
      phase: 'cancelled'
    };
    return true;
  }

  async installLlamaServer(params: {
    backend?: HardwareBackend | 'auto';
    tag?: string;
    onProgress: (p: LlamaInstallProgress) => void;
  }): Promise<string> {
    if (this.llamaInstallController) {
      throw new Error('llama-server installation is already in progress.');
    }
    const controller = new AbortController();
    this.llamaInstallController = controller;
    const emit = (p: LlamaInstallProgress) => {
      this.llamaInstallProgress = p;
      params.onProgress(p);
    };
    try {
      await this.stop();
      return await installLlamaServerToBinDir({
        backend: params.backend ?? 'auto',
        tag: params.tag,
        signal: controller.signal,
        onProgress: emit
      });
    } catch (err) {
      const cancelled = controller.signal.aborted;
      emit({
        ...this.llamaInstallProgress,
        active: false,
        phase: cancelled ? 'cancelled' : 'error',
        error: cancelled ? undefined : err instanceof Error ? err.message : String(err)
      });
      throw err;
    } finally {
      this.llamaInstallController = null;
    }
  }

  getDownloadProgress(): DownloadProgress {
    return { ...this.downloadProgress };
  }

  cancelDownload(): boolean {
    if (!this.downloadController) return false;
    this.downloadController.abort();
    this.downloadController = null;
    this.downloadProgress = {
      ...this.downloadProgress,
      active: false,
      phase: 'cancelled'
    };
    return true;
  }

  async startDownload(params: {
    url: string;
    filename: string;
    provider?: ModelProviderId;
    onProgress: (p: DownloadProgress) => void;
  }): Promise<string> {
    if (this.downloadController) {
      throw new Error('Another model download is already in progress.');
    }
    const controller = new AbortController();
    this.downloadController = controller;
    const emit = (p: DownloadProgress) => {
      this.downloadProgress = p;
      params.onProgress(p);
    };
    try {
      const savedPath = await downloadModelToDisk({
        url: params.url,
        filename: params.filename,
        provider: params.provider,
        signal: controller.signal,
        onProgress: emit
      });
      const state = await readRuntimeState();
      state.lastModelPath = savedPath;
      await writeRuntimeState(state);
      return savedPath;
    } catch (err) {
      const cancelled = controller.signal.aborted;
      emit({
        ...this.downloadProgress,
        active: false,
        phase: cancelled ? 'cancelled' : 'error',
        error: cancelled ? undefined : err instanceof Error ? err.message : String(err)
      });
      throw err;
    } finally {
      this.downloadController = null;
    }
  }

  getLoadedAdapters(): string[] {
    return [...this.loadedAdapters];
  }

  getStatus(): ManagedLlamaStatus {
    const binaryPath = detectLlamaServerBinary();
    const running = Boolean(this.proc && this.proc.exitCode === null && !this.proc.killed);
    return {
      found: Boolean(binaryPath),
      binaryPath,
      running,
      port: running ? this.port : null,
      endpoint: running && this.port ? `http://127.0.0.1:${this.port}/v1` : null,
      modelPath: running ? this.modelPath : null,
      modelName: running && this.modelPath ? path.basename(this.modelPath) : null,
      loadedAdapters: running ? [...this.loadedAdapters] : [],
      backend: detectHardwareBackend(),
      lastStderr: [...this.lastStderr]
    };
  }

  async start(settings: AppSettings, requestedModelPath?: string): Promise<ManagedLlamaStatus> {
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.startInternal(settings, requestedModelPath).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startInternal(
    settings: AppSettings,
    requestedModelPath?: string
  ): Promise<ManagedLlamaStatus> {
    await ensureRuntimeDirs();
    const binaryPath = detectLlamaServerBinary();
    if (!binaryPath) {
      throw new Error(
        'llama-server binary not found. Place it in data/bin/, install llama.cpp on PATH, or set MARIMO_LLAMA_SERVER.'
      );
    }

    let modelPath = requestedModelPath?.trim() || settings.managedModelPath.trim();
    if (!modelPath) {
      const models = await listLocalModels();
      if (models.length === 0) {
        throw new Error('No .gguf model found. Download or register a model first.');
      }
      modelPath = models[0].path;
    }
    const resolvedModel = path.resolve(modelPath);
    try {
      const st = await fs.stat(resolvedModel);
      if (!st.isFile()) throw new Error('not a file');
    } catch {
      throw new Error(`Model file not found: ${resolvedModel}`);
    }

    // Stop our own running instance (or stale orphan from a crash).
    await this.stop();
    await cleanupStaleLlamaServer(LLAMA_PID_FILE);

    const adapters = await listAdaptersWithManifest();
    const adapterPaths = adapters.map((a) => a.path);
    const port = await pickLlamaPort();
    const backend = detectHardwareBackend();

    const args = [
      '--model',
      resolvedModel,
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--ctx-size',
      String(settings.contextLimitTokens || 8192),
      '--jinja',
      '--min-p',
      '0',
      '--no-webui'
    ];

    if (backend.recommended !== 'cpu') {
      args.push('--gpu-layers', '-1');
    }

    // Pre-register every discovered .gguf LoRA without applying it globally so
    // per-request `lora` routing can switch cleanly and utility calls bypass it.
    for (const adapterPath of adapterPaths) {
      args.push('--lora', adapterPath);
    }
    if (adapterPaths.length > 0) {
      args.push('--lora-init-without-apply');
    }

    this.lastStderr = [];
    const binDir = path.dirname(binaryPath);
    const spawnEnv: NodeJS.ProcessEnv = {
      ...process.env,
      LLAMA_ARG_NO_DISPLAY_PROMPT: '1'
    };
    if (process.platform === 'linux') {
      spawnEnv.LD_LIBRARY_PATH = spawnEnv.LD_LIBRARY_PATH
        ? `${binDir}:${spawnEnv.LD_LIBRARY_PATH}`
        : binDir;
    } else if (process.platform === 'darwin') {
      spawnEnv.DYLD_LIBRARY_PATH = spawnEnv.DYLD_LIBRARY_PATH
        ? `${binDir}:${spawnEnv.DYLD_LIBRARY_PATH}`
        : binDir;
    }

    const child = spawn(binaryPath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: spawnEnv
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.lastStderr.push(trimmed);
        if (this.lastStderr.length > 60) {
          this.lastStderr.shift();
        }
      }
    });

    child.once('exit', () => {
      if (this.proc === child) {
        this.proc = null;
        this.port = null;
        this.loadedAdapters = [];
        void clearPidFile(LLAMA_PID_FILE);
      }
    });

    this.proc = child;
    this.port = port;
    this.modelPath = resolvedModel;
    this.loadedAdapters = adapterPaths;

    if (child.pid) {
      await writePidFile(LLAMA_PID_FILE, {
        pid: child.pid,
        binary: binaryPath,
        port
      });
    }

    try {
      await this.awaitReady(port, child, 90_000);
    } catch (err) {
      await this.stop();
      throw err;
    }

    const state = await readRuntimeState();
    state.lastModelPath = resolvedModel;
    await writeRuntimeState(state);
    clearLlmRuntimeCaches();

    return this.getStatus();
  }

  private async awaitReady(port: number, child: ChildProcess, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.killed) {
        const tail = this.lastStderr.slice(-20).join('\n') || '(no stderr)';
        throw new Error(`llama-server exited early (code ${child.exitCode}):\n${tail}`);
      }
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1500);
        const resp = await fetch(`http://127.0.0.1:${port}/health`, { signal: controller.signal });
        clearTimeout(timer);
        if (resp.ok) {
          return;
        }
      } catch {
        // Still booting.
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`llama-server did not become ready within ${Math.round(timeoutMs / 1000)}s.`);
  }

  async stop(timeoutMs = 5000): Promise<void> {
    const child = this.proc;
    this.proc = null;
    this.port = null;
    this.modelPath = null;
    this.loadedAdapters = [];

    if (child && child.exitCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already gone.
      }
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && child.exitCode === null) {
        await new Promise((r) => setTimeout(r, 80));
      }
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }

    await clearPidFile(LLAMA_PID_FILE);
    clearLlmRuntimeCaches();
  }
}
