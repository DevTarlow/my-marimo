import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { CERTS_DIR, LAN_DEVICES_PATH } from './config.js';

const execFileAsync = promisify(execFile);

export const LAN_CERT_PATH = path.join(CERTS_DIR, 'lan-cert.pem');
export const LAN_KEY_PATH = path.join(CERTS_DIR, 'lan-key.pem');
export const LAN_COOKIE_NAME = 'marimo_lan_token';

export const LAN_ADMIN_PREFIXES = [
  '/api/runtime/',
  '/api/lan/toggle',
  '/api/lan/pair/start',
  '/api/lan/devices',
  '/api/voices'
];

const LAN_MCP_TOGGLE_RE = /^\/api\/mcp\/servers\/[^/]+\/toggle$/;

export function isLanAdminRoute(method: string, pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (LAN_ADMIN_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return true;
  }
  if (normalized === '/api/mcp' || normalized.startsWith('/api/mcp/')) {
    const upper = method.toUpperCase();
    if (upper === 'GET' && normalized === '/api/mcp') return false;
    if (upper === 'POST' && normalized === '/api/mcp/refresh') return false;
    if (upper === 'POST' && LAN_MCP_TOGGLE_RE.test(normalized)) return false;
    return true;
  }
  return false;
}

export interface PairedDeviceRecord {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string;
}

export interface PairedDevicePublic {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string;
}

export interface ActivePairingPin {
  pin: string;
  expiresAt: string;
}

const VIRTUAL_IFACE_RE = /^(docker|veth|br-|virbr|tun|tap|wg|cni|flannel|kube|podman|vboxnet|vmnet|tailscale)/i;

export function scoreLanCandidate(ifaceName: string, address: string): number {
  let score = 0;
  if (VIRTUAL_IFACE_RE.test(ifaceName)) score -= 50;
  if (/^(wlan|wl|wi-?fi|en0|eth|enp|eno)/i.test(ifaceName)) score += 20;
  if (address.startsWith('192.168.')) score += 30;
  else if (address.startsWith('10.')) score += address.startsWith('10.0.2.') ? 0 : 20;
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) {
    score += address.startsWith('172.17.') ? -20 : 5;
  }
  return score;
}

export function getLanIps(): string[] {
  const ifaces = os.networkInterfaces();
  const candidates: Array<{ address: string; score: number }> = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) {
        if (!candidates.some((c) => c.address === info.address)) {
          candidates.push({ address: info.address, score: scoreLanCandidate(name, info.address) });
        }
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.map((c) => c.address);
}

export function getAllowedLanOrigins(port: number): Set<string> {
  const set = new Set<string>();
  for (const ip of getLanIps()) {
    set.add(`https://${ip}:${port}`);
  }
  return set;
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

export function isProxiedRemoteRequest(req: IncomingMessage): boolean {
  const h = req.headers;
  return Boolean(
    h['x-forwarded-for'] ||
      h['cf-connecting-ip'] ||
      h['tailscale-user-login'] ||
      h['x-real-ip'] ||
      h.forwarded
  );
}

export function extractTokenFromRequest(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  return parseCookieValue(req.headers.cookie, LAN_COOKIE_NAME);
}

export async function ensureLanCertificate(): Promise<{ cert: Buffer; key: Buffer; certPath: string }> {
  try {
    const [cert, key] = await Promise.all([
      fs.readFile(LAN_CERT_PATH),
      fs.readFile(LAN_KEY_PATH)
    ]);
    if (cert.length > 0 && key.length > 0) {
      return { cert, key, certPath: LAN_CERT_PATH };
    }
  } catch {
    // Generate below
  }

  await fs.mkdir(CERTS_DIR, { recursive: true });
  const ips = getLanIps();
  const sanEntries = ['DNS:localhost', 'IP:127.0.0.1', ...ips.map((ip) => `IP:${ip}`)].join(',');

  try {
    await execFileAsync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        LAN_KEY_PATH,
        '-out',
        LAN_CERT_PATH,
        '-days',
        '825',
        '-subj',
        '/CN=My Marimo Local',
        '-addext',
        `subjectAltName=${sanEntries}`
      ],
      { timeout: 10_000 }
    );
    await fs.chmod(LAN_KEY_PATH, 0o600).catch(() => {});
  } catch (err) {
    throw new Error(
      `Could not generate self-signed LAN certificate (is openssl installed?): ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const [cert, key] = await Promise.all([
    fs.readFile(LAN_CERT_PATH),
    fs.readFile(LAN_KEY_PATH)
  ]);
  return { cert, key, certPath: LAN_CERT_PATH };
}

const MAX_PIN_ATTEMPTS = 5;

export class LanAuthManager {
  private activePin: { pin: string; expiresAtMs: number; attempts: number } | null = null;
  private devicesPath: string;
  private devicesCache: PairedDeviceRecord[] | null = null;
  private lastSeenFlushMs = 0;
  private readonly lastSeenThrottleMs: number;

  constructor(devicesPath = LAN_DEVICES_PATH, lastSeenThrottleMs = 60_000) {
    this.devicesPath = devicesPath;
    this.lastSeenThrottleMs = lastSeenThrottleMs;
  }

  startPairing(ttlMs = 5 * 60_000): ActivePairingPin {
    const pin = String(crypto.randomInt(100000, 1000000));
    const expiresAtMs = Date.now() + ttlMs;
    this.activePin = { pin, expiresAtMs, attempts: 0 };
    return { pin, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  getActivePin(): ActivePairingPin | null {
    if (!this.activePin) return null;
    if (Date.now() > this.activePin.expiresAtMs) {
      this.activePin = null;
      return null;
    }
    return {
      pin: this.activePin.pin,
      expiresAt: new Date(this.activePin.expiresAtMs).toISOString()
    };
  }

  async loadDevices(): Promise<PairedDeviceRecord[]> {
    if (this.devicesCache !== null) {
      return this.devicesCache;
    }
    try {
      const raw = await fs.readFile(this.devicesPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      this.devicesCache = Array.isArray(parsed) ? (parsed as PairedDeviceRecord[]) : [];
    } catch {
      this.devicesCache = [];
    }
    return this.devicesCache;
  }

  private async saveDevices(devices: PairedDeviceRecord[]): Promise<void> {
    this.devicesCache = devices;
    this.lastSeenFlushMs = Date.now();
    await fs.mkdir(path.dirname(this.devicesPath), { recursive: true });
    const tmp = `${this.devicesPath}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(devices, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, this.devicesPath);
  }

  async listDevices(): Promise<PairedDevicePublic[]> {
    const devices = await this.loadDevices();
    return devices.map(({ id, name, createdAt, lastSeenAt }) => ({
      id,
      name,
      createdAt,
      lastSeenAt
    }));
  }

  async verifyPin(
    pin: string,
    deviceName = 'Paired device'
  ): Promise<{ ok: true; token: string; device: PairedDevicePublic } | { ok: false; error: string }> {
    const active = this.activePin;
    if (!active || Date.now() > active.expiresAtMs) {
      this.activePin = null;
      return { ok: false, error: 'No active pairing PIN. Start pairing on the host machine.' };
    }
    const cleaned = pin.replace(/\D/g, '').trim();
    if (!safeEqual(cleaned, active.pin)) {
      active.attempts += 1;
      if (active.attempts >= MAX_PIN_ATTEMPTS) {
        this.activePin = null;
        return { ok: false, error: 'Too many incorrect attempts. Start pairing again on the host machine.' };
      }
      return { ok: false, error: 'Incorrect pairing PIN.' };
    }

    this.activePin = null;
    const token = crypto.randomBytes(32).toString('base64url');
    const now = new Date().toISOString();
    const safeName = deviceName.trim().slice(0, 60) || 'Paired device';
    const record: PairedDeviceRecord = {
      id: `dev-${crypto.randomUUID().slice(0, 8)}`,
      name: safeName,
      tokenHash: hashToken(token),
      createdAt: now,
      lastSeenAt: now
    };
    const devices = await this.loadDevices();
    devices.push(record);
    await this.saveDevices(devices);
    return {
      ok: true,
      token,
      device: { id: record.id, name: record.name, createdAt: record.createdAt, lastSeenAt: record.lastSeenAt }
    };
  }

  async verifyRequestToken(req: IncomingMessage): Promise<PairedDevicePublic | null> {
    const token = extractTokenFromRequest(req);
    if (!token) return null;
    const incomingHash = hashToken(token);
    const devices = await this.loadDevices();
    const match = devices.find((d) => safeEqual(d.tokenHash, incomingHash));
    if (!match) return null;
    match.lastSeenAt = new Date().toISOString();
    if (Date.now() - this.lastSeenFlushMs >= this.lastSeenThrottleMs) {
      await this.saveDevices(devices).catch(() => {});
    }
    return { id: match.id, name: match.name, createdAt: match.createdAt, lastSeenAt: match.lastSeenAt };
  }

  async revokeDevice(id: string): Promise<boolean> {
    const devices = await this.loadDevices();
    const next = devices.filter((d) => d.id !== id);
    if (next.length === devices.length) return false;
    await this.saveDevices(next);
    return true;
  }
}
