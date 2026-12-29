import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const LLAMA_PID_FILE = path.join(DATA_DIR, 'llama-omni-server.pid');

export interface PidFilePayload {
  pid: number;
  binary?: string;
  port?: number;
  startedAt: string;
}

/**
 * Checks whether a PID exists using signal 0 (no signal delivered).
 * EPERM means the process exists under another owner.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

async function processLooksLikeLlamaServer(pid: number): Promise<boolean> {
  if (process.platform === 'linux') {
    try {
      const cmdline = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8');
      const lower = cmdline.toLowerCase();
      return lower.includes('llama-omni-server') || lower.includes('llama-server');
    } catch {
      return false;
    }
  }
  // On non-Linux hosts we rely on the PID file itself being scoped to our app data dir.
  return true;
}

export async function writePidFile(
  filePath: string,
  payload: Omit<PidFilePayload, 'startedAt'>
): Promise<void> {
  try {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const content: PidFilePayload = {
      ...payload,
      startedAt: new Date().toISOString()
    };
    const tmp = `${filePath}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(content, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, filePath);
  } catch {
    // Lifecycle bookkeeping should never prevent server startup.
  }
}

export async function readPidFile(filePath: string): Promise<PidFilePayload | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PidFilePayload>;
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return {
        pid: parsed.pid,
        binary: typeof parsed.binary === 'string' ? parsed.binary : undefined,
        port: typeof parsed.port === 'number' ? parsed.port : undefined,
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : ''
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function clearPidFile(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch {
    // Ignore missing PID file.
  }
}

/**
 * Reaps an orphaned llama-server recorded by a previous crashed run before
 * claiming a new port. Verifies process identity on Linux so recycled PIDs
 * are never touched.
 */
export async function cleanupStaleLlamaServer(filePath = LLAMA_PID_FILE): Promise<{
  reaped: boolean;
  pid?: number;
}> {
  const entry = await readPidFile(filePath);
  if (!entry) return { reaped: false };

  if (entry.pid === process.pid || !isPidAlive(entry.pid)) {
    await clearPidFile(filePath);
    return { reaped: false };
  }

  const looksLikeLlama = await processLooksLikeLlamaServer(entry.pid);
  if (!looksLikeLlama) {
    await clearPidFile(filePath);
    return { reaped: false };
  }

  try {
    process.kill(entry.pid, 'SIGTERM');
  } catch {
    await clearPidFile(filePath);
    return { reaped: false };
  }

  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (!isPidAlive(entry.pid)) {
      await clearPidFile(filePath);
      return { reaped: true, pid: entry.pid };
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  try {
    process.kill(entry.pid, 'SIGKILL');
  } catch {
    // Already exited.
  }
  await clearPidFile(filePath);
  return { reaped: true, pid: entry.pid };
}

/**
 * Polls MARIMO_PARENT_PID (injected by the Tauri desktop shell) and invokes
 * `onParentGone` if the parent vanishes (e.g. kill -9 / crash), preventing
 * orphaned Node and llama-server child processes.
 */
export class ParentWatchdog {
  private timer: NodeJS.Timeout | null = null;
  private fired = false;

  constructor(
    private readonly targetPid: number,
    private readonly onParentGone: () => void,
    private readonly intervalMs = 2000
  ) {}

  start(): void {
    if (!Number.isInteger(this.targetPid) || this.targetPid <= 1) return;
    if (this.timer) return;

    if (!isPidAlive(this.targetPid)) {
      this.fire();
      return;
    }

    this.timer = setInterval(() => {
      if (!isPidAlive(this.targetPid)) {
        this.fire();
      }
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private fire(): void {
    if (this.fired) return;
    this.fired = true;
    this.stop();
    try {
      this.onParentGone();
    } catch {
      // Ignore errors during forced teardown.
    }
  }
}
