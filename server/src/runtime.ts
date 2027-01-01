import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { DATA_DIR, type AppSettings } from './config.js';
import {
  LLAMA_PID_FILE,
  cleanupStaleLlamaServer,
  clearPidFile,
  writePidFile
} from './lifecycle.js';

const execFileAsync = promisify(execFile);

export const MODELS_DIR = path.join(DATA_DIR, 'models');
export const DEFAULT_OMNI_MODEL_DIR = path.join(MODELS_DIR, 'MiniCPM-o-5_5');
export const BIN_DIR = path.join(DATA_DIR, 'bin');
export const OMNI_OUTPUT_DIR = path.join(DATA_DIR, 'omni-output');
export const MIN_RECOMMENDED_DISK_BYTES = 26 * 1024 ** 3; // ~26 GB free recommended
const PART_SUFFIX = '.part';

export type ModelProviderId = 'huggingface' | 'modelscope';
export type HardwareAccel = 'cuda' | 'metal' | 'cpu';

export interface OmniModelFileSpec {
  relPath: string;
  approxBytes: number;
  required: boolean;
  label: string;
}

export const OMNI_HF_REPO = 'openbmb/MiniCPM-o-5_5-gguf';
export const OMNI_MODELSCOPE_REPO = 'OpenBMB/MiniCPM-o-5_5-gguf';

export const OMNI_MODEL_PACK: OmniModelFileSpec[] = [
  {
    relPath: 'MiniCPM-o-5_5-Q4_K_M.gguf',
    approxBytes: 21_166_323_776,
    required: true,
    label: 'Core LLM (Q4_K_M)'
  },
  {
    relPath: 'vision/MiniCPM-o-5_5-vision-F16.gguf',
    approxBytes: 1_150_000_000,
    required: true,
    label: 'Vision encoder (F16)'
  },
  {
    relPath: 'audio/MiniCPM-o-5_5-audio-F16.gguf',
    approxBytes: 631_000_000,
    required: true,
    label: 'Audio encoder (F16)'
  },
  {
    relPath: 'tts/MiniCPM-o-5_5-tts-F16.gguf',
    approxBytes: 838_000_000,
    required: true,
    label: 'Speech synthesizer (F16)'
  },
  {
    relPath: 'tts/MiniCPM-o-5_5-projector-F16.gguf',
    approxBytes: 4_400_000,
    required: true,
    label: 'TTS projector (F16)'
  },
  {
    relPath: 'token2wav-gguf/flow_matching.gguf',
    approxBytes: 459_000_000,
    required: true,
    label: 'Token2Wav flow matching'
  },
  {
    relPath: 'token2wav-gguf/prompt_cache.gguf',
    approxBytes: 212_000_000,
    required: true,
    label: 'Token2Wav prompt cache (5-step)'
  },
  {
    relPath: 'token2wav-gguf/encoder.gguf',
    approxBytes: 152_000_000,
    required: true,
    label: 'Token2Wav encoder'
  },
  {
    relPath: 'token2wav-gguf/causal_hift.gguf',
    approxBytes: 84_000_000,
    required: true,
    label: 'Token2Wav vocoder'
  },
  {
    relPath: 'token2wav-gguf/flow_extra.gguf',
    approxBytes: 15_000_000,
    required: true,
    label: 'Token2Wav flow extra'
  }
];

export const OMNI_MODEL_TOTAL_BYTES = OMNI_MODEL_PACK.reduce((sum, f) => sum + f.approxBytes, 0);

export function buildModelFileUrl(relPath: string, provider: ModelProviderId): string {
  const clean = relPath.replace(/^\/+/, '');
  if (provider === 'modelscope') {
    return `https://modelscope.cn/models/${OMNI_MODELSCOPE_REPO}/resolve/master/${clean}`;
  }
  return `https://huggingface.co/${OMNI_HF_REPO}/resolve/main/${clean}`;
}

export interface ModelPackFileStatus {
  relPath: string;
  label: string;
  present: boolean;
  sizeBytes: number;
  approxBytes: number;
}

export interface ModelPackStatus {
  modelDir: string;
  complete: boolean;
  totalFiles: number;
  presentFiles: number;
  missingFiles: string[];
  bytesPresent: number;
  bytesTotal: number;
  files: ModelPackFileStatus[];
}

export async function checkModelPack(modelDir: string): Promise<ModelPackStatus> {
  const files: ModelPackFileStatus[] = [];
  const missingFiles: string[] = [];
  let bytesPresent = 0;

  for (const spec of OMNI_MODEL_PACK) {
    const fullPath = path.join(modelDir, spec.relPath);
    let sizeBytes = 0;
    let present = false;
    try {
      const stat = await fs.stat(fullPath);
      if (stat.isFile() && stat.size > 0) {
        sizeBytes = stat.size;
        present = true;
        bytesPresent += sizeBytes;
      }
    } catch {
      // missing
    }
    if (!present) {
      missingFiles.push(spec.relPath);
    }
    files.push({
      relPath: spec.relPath,
      label: spec.label,
      present,
      sizeBytes,
      approxBytes: spec.approxBytes
    });
  }

  return {
    modelDir,
    complete: missingFiles.length === 0,
    totalFiles: OMNI_MODEL_PACK.length,
    presentFiles: OMNI_MODEL_PACK.length - missingFiles.length,
    missingFiles,
    bytesPresent,
    bytesTotal: OMNI_MODEL_TOTAL_BYTES,
    files
  };
}

export interface HardwareProfile {
  platform: NodeJS.Platform;
  arch: string;
  cpuCores: number;
  totalRamBytes: number;
  gpuName: string | null;
  vramBytes: number | null;
  accel: HardwareAccel;
  recommendedMoeCpuLayers: number;
  recommendedContextSize: number;
  warnings: string[];
}

export function recommendMoeCpuLayers(input: {
  accel: HardwareAccel;
  vramBytes: number | null;
  totalRamBytes: number;
}): number {
  if (input.accel === 'metal') {
    return 0; // unified memory on Apple Silicon
  }
  if (input.accel === 'cuda' && input.vramBytes !== null) {
    const vramGb = input.vramBytes / 1024 ** 3;
    if (vramGb >= 24) return 0;
    if (vramGb >= 16) return 20;
    if (vramGb >= 11) return 35;
    if (vramGb >= 7.5) return 44;
    return 48;
  }
  return 48;
}

export async function probeHardware(): Promise<HardwareProfile> {
  const totalRamBytes = os.totalmem();
  const cpuCores = os.cpus().length || 4;
  let gpuName: string | null = null;
  let vramBytes: number | null = null;
  let accel: HardwareAccel = 'cpu';

  if (process.platform === 'darwin' && process.arch === 'arm64') {
    accel = 'metal';
    gpuName = 'Apple Silicon (Metal unified memory)';
    vramBytes = totalRamBytes;
  } else {
    try {
      const { stdout } = await execFileAsync(
        'nvidia-smi',
        ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
        { timeout: 2500 }
      );
      const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim();
      if (firstLine) {
        const [name, memMiB] = firstLine.split(',').map((s) => s.trim());
        if (name) gpuName = name;
        const parsedMiB = Number(memMiB);
        if (Number.isFinite(parsedMiB) && parsedMiB > 0) {
          vramBytes = Math.round(parsedMiB * 1024 * 1024);
          accel = 'cuda';
        }
      }
    } catch {
      // No NVIDIA GPU / nvidia-smi unavailable
    }
  }

  const warnings: string[] = [];
  const ramGb = totalRamBytes / 1024 ** 3;
  if (ramGb < 24) {
    warnings.push(
      `System RAM is ~${ramGb.toFixed(0)} GB. Local MiniCPM-o 5.5 works best with 32 GB+ RAM (or 24 GB+ VRAM).`
    );
  }
  if (accel === 'cpu') {
    warnings.push(
      'No CUDA or Apple Silicon GPU detected. Real-time voice/video duplex will be slow on CPU; consider pointing to a remote GPU or API gateway.'
    );
  }

  return {
    platform: process.platform,
    arch: process.arch,
    cpuCores,
    totalRamBytes,
    gpuName,
    vramBytes,
    accel,
    recommendedMoeCpuLayers: recommendMoeCpuLayers({ accel, vramBytes, totalRamBytes }),
    recommendedContextSize: 16384,
    warnings
  };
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

export function detectLlamaOmniBinary(): string | null {
  const override = process.env.MARIMO_LLAMA_OMNI_BIN?.trim();
  if (override && isExecutableFile(override)) {
    return path.resolve(override);
  }

  const exeName = process.platform === 'win32' ? 'llama-omni-server.exe' : 'llama-omni-server';
  const candidates = [
    path.join(BIN_DIR, exeName),
    path.join(os.homedir(), 'llama.cpp-omni', 'build', 'bin', exeName),
    '/usr/local/bin/llama-omni-server',
    '/opt/homebrew/bin/llama-omni-server'
  ];

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return path.resolve(candidate);
  }

  return findBinaryOnPath(exeName);
}

async function getFreeBytes(targetDir: string): Promise<number | null> {
  try {
    await fs.mkdir(targetDir, { recursive: true });
    const statfs = await fs.statfs(targetDir);
    return Number(statfs.bavail) * Number(statfs.bsize);
  } catch {
    return null;
  }
}

export interface EnvCheckResult {
  dataDir: string;
  dataDirWritable: boolean;
  freeBytes: number | null;
  enoughDiskSpace: boolean;
  omniBinaryFound: boolean;
  omniBinaryPath: string | null;
  hardware: HardwareProfile;
  modelPack: ModelPackStatus;
}

export const DISK_SAFETY_MARGIN_BYTES = 1024 ** 3; // 1 GiB headroom

export function evaluateDownloadDiskSpace(input: {
  complete: boolean;
  bytesTotal: number;
  bytesPresent: number;
  freeBytes: number | null;
}): { enoughDiskSpace: boolean; remainingBytes: number; requiredBytes: number } {
  const remainingBytes = Math.max(0, input.bytesTotal - input.bytesPresent);
  const requiredBytes = remainingBytes > 0 ? remainingBytes + DISK_SAFETY_MARGIN_BYTES : 0;
  const enoughDiskSpace =
    input.complete || input.freeBytes === null || input.freeBytes >= requiredBytes;
  return { enoughDiskSpace, remainingBytes, requiredBytes };
}

export async function checkDiskSpaceForDownload(modelDir: string): Promise<{
  enoughDiskSpace: boolean;
  freeBytes: number | null;
  remainingBytes: number;
  requiredBytes: number;
}> {
  const [freeBytes, modelPack] = await Promise.all([
    getFreeBytes(modelDir),
    checkModelPack(modelDir)
  ]);
  return {
    freeBytes,
    ...evaluateDownloadDiskSpace({
      complete: modelPack.complete,
      bytesTotal: modelPack.bytesTotal,
      bytesPresent: modelPack.bytesPresent,
      freeBytes
    })
  };
}

export async function runEnvCheck(modelDir = DEFAULT_OMNI_MODEL_DIR): Promise<EnvCheckResult> {
  let dataDirWritable = false;
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const probe = path.join(DATA_DIR, '.write-probe');
    await fs.writeFile(probe, 'ok', 'utf8');
    await fs.unlink(probe);
    dataDirWritable = true;
  } catch {
    dataDirWritable = false;
  }

  const [freeBytes, hardware, modelPack] = await Promise.all([
    getFreeBytes(modelDir),
    probeHardware(),
    checkModelPack(modelDir)
  ]);
  const omniBinaryPath = detectLlamaOmniBinary();
  const { enoughDiskSpace } = evaluateDownloadDiskSpace({
    complete: modelPack.complete,
    bytesTotal: modelPack.bytesTotal,
    bytesPresent: modelPack.bytesPresent,
    freeBytes
  });

  return {
    dataDir: DATA_DIR,
    dataDirWritable,
    freeBytes,
    enoughDiskSpace,
    omniBinaryFound: omniBinaryPath !== null,
    omniBinaryPath,
    hardware,
    modelPack
  };
}

export interface DownloadProgress {
  active: boolean;
  phase: 'idle' | 'start' | 'transfer' | 'done' | 'error' | 'cancelled';
  provider?: ModelProviderId;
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
}

export function buildOmniServerArgs(options: {
  modelPath: string;
  port: number;
  moeCpuLayers: number;
  contextSize: number;
  cpuCores: number;
}): string[] {
  // On 12+ thread desktop CPUs (including hybrid P+E architectures), 6 decode threads
  // avoid barrier-syncing on slower E-cores during MoE CPU offload while 10 batch threads
  // keep prompt prefill fast.
  const threads =
    options.cpuCores >= 12 ? 6 : Math.max(2, Math.min(8, options.cpuCores));
  const threadsBatch = Math.max(threads, Math.min(10, options.cpuCores));
  return [
    '-m',
    options.modelPath,
    '-ncmoe',
    String(Math.max(0, options.moeCpuLayers)),
    '-ngl',
    '99',
    '--no-mmap',
    '-c',
    String(options.contextSize),
    '-ctk',
    'q8_0',
    '-ctv',
    'q8_0',
    '-fa',
    'on',
    '-b',
    '2048',
    '-ub',
    '512',
    '-t',
    String(threads),
    '-tb',
    String(threadsBatch),
    '--seed',
    '123',
    '--host',
    '127.0.0.1',
    '--port',
    String(options.port)
  ];
}

export function buildOmniInitPayload(options: {
  fcMode: boolean;
  outputDir: string;
  visionBackend?: 'metal' | 'coreml' | 'trt';
}): Record<string, unknown> {
  return {
    media_type: 2,
    duplex_mode: true,
    use_tts: true,
    fc_mode: options.fcMode,
    ...(options.visionBackend ? { vision_backend: options.visionBackend } : {}),
    vision_coreml_model_path: '',
    output_dir: options.outputDir
  };
}

export class LlamaOmniManager {
  private child: ChildProcess | null = null;
  private phase: ManagedRuntimeStatus['phase'] = 'idle';
  private port: number | null = null;
  private binaryPath: string | null = null;
  private modelDir: string | null = null;
  private fcMode = false;
  private lastError: string | undefined;
  private logs: string[] = [];
  private downloadAbort: AbortController | null = null;
  private downloadState: DownloadProgress = {
    active: false,
    phase: 'idle',
    fileIndex: 0,
    fileTotal: OMNI_MODEL_PACK.length,
    bytesDone: 0,
    bytesTotal: OMNI_MODEL_TOTAL_BYTES
  };

  getManagedUrl(): string | null {
    return this.phase === 'ready' && this.port ? `http://127.0.0.1:${this.port}` : null;
  }

  getStatus(): ManagedRuntimeStatus {
    return {
      phase: this.phase,
      running: this.child !== null && this.phase === 'ready',
      pid: this.child?.pid ?? null,
      port: this.port,
      url: this.getManagedUrl(),
      binaryPath: this.binaryPath,
      modelDir: this.modelDir,
      fcMode: this.fcMode,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      download: { ...this.downloadState },
      logsTail: this.logs.slice(-40)
    };
  }

  private pushLog(chunk: string): void {
    const lines = chunk.split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      this.logs.push(line.slice(0, 400));
    }
    if (this.logs.length > 200) {
      this.logs = this.logs.slice(-200);
    }
  }

  async start(settings: AppSettings): Promise<ManagedRuntimeStatus> {
    if (this.child && (this.phase === 'ready' || this.phase === 'spawning' || this.phase === 'initializing-omni')) {
      return this.getStatus();
    }

    await cleanupStaleLlamaServer(LLAMA_PID_FILE);

    const bin = detectLlamaOmniBinary();
    if (!bin) {
      this.phase = 'error';
      this.lastError =
        'llama-omni-server binary not found. Run "npm run fetch:omni" or set MARIMO_LLAMA_OMNI_BIN.';
      throw new Error(this.lastError);
    }

    const modelDir = path.resolve(settings.omniModelDir || DEFAULT_OMNI_MODEL_DIR);
    const pack = await checkModelPack(modelDir);
    if (!pack.complete) {
      this.phase = 'error';
      this.lastError = `Model pack incomplete (${pack.presentFiles}/${pack.totalFiles} files in ${modelDir}). Missing: ${pack.missingFiles.slice(0, 3).join(', ')}`;
      throw new Error(this.lastError);
    }

    const hw = await probeHardware();
    const moeLayers = settings.omniMoeCpuLayers ?? hw.recommendedMoeCpuLayers;
    const port = settings.managedEnginePort || 19096;
    const modelPath = path.join(modelDir, 'MiniCPM-o-5_5-Q4_K_M.gguf');
    await fs.mkdir(OMNI_OUTPUT_DIR, { recursive: true });

    this.phase = 'spawning';
    this.binaryPath = bin;
    this.modelDir = modelDir;
    this.port = port;
    this.fcMode = settings.omniFcEnabled;
    this.lastError = undefined;
    this.logs = [];

    const args = buildOmniServerArgs({
      modelPath,
      port,
      moeCpuLayers: moeLayers,
      contextSize: settings.omniContextSize,
      cpuCores: hw.cpuCores
    });

    const child = spawn(bin, args, {
      env: {
        ...process.env,
        OMNI_TTS_RETRY_FIRST: '1',
        OMNI_O5_WINDOW_MODE: 'capacity',
        OMNI_O5_EAGER_PCM: '1',
        OMNI_O5_AUDIO_GRACE_MS: '120',
        OMNI_O5_REQUIRE_PROMPT_CACHE: '1',
        OMNI_VIDEO_EVERY_N: '2'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    this.child = child;
    if (child.pid) {
      await writePidFile(LLAMA_PID_FILE, { pid: child.pid, binary: bin, port });
    }

    child.stdout?.on('data', (d) => this.pushLog(String(d)));
    child.stderr?.on('data', (d) => this.pushLog(String(d)));
    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null;
        void clearPidFile(LLAMA_PID_FILE);
        if (this.phase !== 'idle') {
          this.phase = code === 0 ? 'idle' : 'error';
          if (code !== 0) {
            this.lastError = `llama-omni-server exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`;
          }
        }
      }
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      let healthy = false;
      for (let i = 0; i < 45; i += 1) {
        if (!this.child) throw new Error(this.lastError || 'llama-omni-server exited during startup.');
        try {
          const resp = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
          if (resp.ok) {
            healthy = true;
            break;
          }
        } catch {
          // still warming up
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (!healthy) {
        throw new Error('Timed out waiting for llama-omni-server /health.');
      }

      this.phase = 'initializing-omni';
      const initResp = await fetch(`${baseUrl}/v1/stream/omni_init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          buildOmniInitPayload({
            fcMode: settings.omniFcEnabled,
            outputDir: OMNI_OUTPUT_DIR,
            visionBackend: hw.accel === 'metal' ? 'metal' : undefined
          })
        ),
        signal: AbortSignal.timeout(300_000)
      });
      if (!initResp.ok) {
        const body = await initResp.text().catch(() => '');
        throw new Error(`omni_init failed (HTTP ${initResp.status}): ${body.slice(0, 200)}`);
      }

      this.phase = 'ready';
      return this.getStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      await this.stop();
      this.phase = 'error';
      throw err;
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.phase = 'idle';
    if (!child) {
      await clearPidFile(LLAMA_PID_FILE);
      return;
    }
    try {
      child.kill('SIGTERM');
    } catch {
      // already exited
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 4000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await clearPidFile(LLAMA_PID_FILE);
  }

  cancelDownload(): boolean {
    if (!this.downloadAbort) return false;
    this.downloadAbort.abort();
    this.downloadAbort = null;
    this.downloadState = {
      ...this.downloadState,
      active: false,
      phase: 'cancelled'
    };
    return true;
  }

  async startModelDownload(
    modelDir: string,
    provider: ModelProviderId = 'huggingface'
  ): Promise<void> {
    if (this.downloadState.active) {
      throw new Error('A model download is already running.');
    }

    const abort = new AbortController();
    this.downloadAbort = abort;
    const statusBefore = await checkModelPack(modelDir);
    let cumulativeDone = statusBefore.bytesPresent;

    this.downloadState = {
      active: true,
      phase: 'start',
      provider,
      modelDir,
      fileIndex: statusBefore.presentFiles,
      fileTotal: OMNI_MODEL_PACK.length,
      bytesDone: cumulativeDone,
      bytesTotal: OMNI_MODEL_TOTAL_BYTES
    };

    try {
      await fs.mkdir(modelDir, { recursive: true });
      for (let i = 0; i < OMNI_MODEL_PACK.length; i += 1) {
        if (abort.signal.aborted) {
          throw new Error('Download cancelled.');
        }
        const spec = OMNI_MODEL_PACK[i]!;
        const targetPath = path.join(modelDir, spec.relPath);
        const existingStat = await fs.stat(targetPath).catch(() => null);
        if (existingStat?.isFile() && existingStat.size > 0) {
          continue;
        }

        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        const partPath = `${targetPath}${PART_SUFFIX}`;
        const partStat = await fs.stat(partPath).catch(() => null);
        const startByte = partStat?.isFile() ? partStat.size : 0;

        this.downloadState = {
          ...this.downloadState,
          phase: 'transfer',
          fileIndex: i + 1,
          currentFile: spec.relPath,
          bytesDone: cumulativeDone + startByte
        };

        const url = buildModelFileUrl(spec.relPath, provider);
        const headers: Record<string, string> = {};
        if (startByte > 0) {
          headers.Range = `bytes=${startByte}-`;
        }

        const resp = await fetch(url, { headers, signal: abort.signal });
        if (!resp.ok && resp.status !== 206) {
          throw new Error(`Failed downloading ${spec.relPath} (HTTP ${resp.status}).`);
        }

        const append = startByte > 0 && resp.status === 206;
        const writtenBase = append ? startByte : 0;
        const body = resp.body;
        if (!body) {
          throw new Error(`Empty response body for ${spec.relPath}.`);
        }

        let fileWritten = writtenBase;
        const handle = fssync.createWriteStream(partPath, { flags: append ? 'a' : 'w' });
        const nodeStream = Readable.fromWeb(body as unknown as import('node:stream/web').ReadableStream);
        await new Promise<void>((resolve, reject) => {
          nodeStream.on('data', (chunk: Buffer) => {
            fileWritten += chunk.length;
            this.downloadState = {
              ...this.downloadState,
              phase: 'transfer',
              bytesDone: cumulativeDone + fileWritten
            };
          });
          nodeStream.on('error', reject);
          handle.on('error', reject);
          handle.on('finish', resolve);
          nodeStream.pipe(handle);
        });

        await fs.rename(partPath, targetPath);
        cumulativeDone += fileWritten;
      }

      this.downloadState = {
        active: false,
        phase: 'done',
        provider,
        modelDir,
        fileIndex: OMNI_MODEL_PACK.length,
        fileTotal: OMNI_MODEL_PACK.length,
        bytesDone: cumulativeDone,
        bytesTotal: Math.max(cumulativeDone, OMNI_MODEL_TOTAL_BYTES)
      };
    } catch (err) {
      const cancelled = abort.signal.aborted;
      this.downloadState = {
        ...this.downloadState,
        active: false,
        phase: cancelled ? 'cancelled' : 'error',
        error: cancelled ? undefined : err instanceof Error ? err.message : String(err)
      };
    } finally {
      if (this.downloadAbort === abort) {
        this.downloadAbort = null;
      }
    }
  }
}
