import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  LAN_COOKIE_NAME,
  LanAuthManager,
  isLanAdminRoute,
  isProxiedRemoteRequest,
  parseCookieValue,
  scoreLanCandidate
} from './lan.js';

describe('LanAuthManager', () => {
  it('pairs a device with a valid 6-digit PIN, verifies cookie/bearer token, and revokes it', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'marimo-lan-'));
    try {
      const manager = new LanAuthManager(path.join(tmp, 'lan-devices.json'));
      const { pin } = manager.startPairing(60_000);
      assert.match(pin, /^\d{6}$/);

      const bad = await manager.verifyPin('000000', 'Phone');
      assert.equal(bad.ok, false);

      const good = await manager.verifyPin(pin, 'My Phone');
      assert.equal(good.ok, true);
      if (!good.ok) return;

      // PIN is single-use
      const reused = await manager.verifyPin(pin, 'Second');
      assert.equal(reused.ok, false);

      const reqCookie = {
        headers: { cookie: `${LAN_COOKIE_NAME}=${encodeURIComponent(good.token)}` }
      } as IncomingMessage;
      const verified = await manager.verifyRequestToken(reqCookie);
      assert.equal(verified?.name, 'My Phone');

      const reqBearer = {
        headers: { authorization: `Bearer ${good.token}` }
      } as IncomingMessage;
      assert.ok(await manager.verifyRequestToken(reqBearer));

      const revoked = await manager.revokeDevice(good.device.id);
      assert.equal(revoked, true);
      assert.equal(await manager.verifyRequestToken(reqCookie), null);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('rejects expired pairing PINs', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'marimo-lan-exp-'));
    try {
      const manager = new LanAuthManager(path.join(tmp, 'lan-devices.json'));
      const { pin } = manager.startPairing(-10);
      assert.equal(manager.getActivePin(), null);
      const res = await manager.verifyPin(pin, 'Phone');
      assert.equal(res.ok, false);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('invalidates the active pairing PIN after 5 wrong attempts', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'marimo-lan-lock-'));
    try {
      const manager = new LanAuthManager(path.join(tmp, 'lan-devices.json'));
      const { pin } = manager.startPairing(60_000);

      for (let i = 0; i < 4; i += 1) {
        const res = await manager.verifyPin('000000', 'Phone');
        assert.equal(res.ok, false);
        assert.ok(manager.getActivePin());
      }

      const fifth = await manager.verifyPin('000000', 'Phone');
      assert.equal(fifth.ok, false);
      assert.match(fifth.error, /Too many incorrect attempts/);
      assert.equal(manager.getActivePin(), null);

      const afterLockout = await manager.verifyPin(pin, 'Phone');
      assert.equal(afterLockout.ok, false);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('parses cookie headers safely', () => {
    assert.equal(parseCookieValue('foo=bar; marimo_lan_token=abc%2B123; x=y', LAN_COOKIE_NAME), 'abc+123');
    assert.equal(parseCookieValue(undefined, LAN_COOKIE_NAME), null);
  });

  it('ranks physical Wi-Fi/LAN IPv4 interfaces above virtual container networks', () => {
    assert.ok(scoreLanCandidate('wlan0', '192.168.1.42') > scoreLanCandidate('docker0', '172.17.0.1'));
    assert.ok(scoreLanCandidate('en0', '10.0.0.15') > scoreLanCandidate('veth12ab', '172.18.0.5'));
  });

  it('allows LAN MCP read/refresh/toggle while keeping raw MCP editing and admin routes blocked', () => {
    assert.equal(isLanAdminRoute('GET', '/api/mcp'), false);
    assert.equal(isLanAdminRoute('GET', '/api/mcp/'), false);
    assert.equal(isLanAdminRoute('POST', '/api/mcp/refresh'), false);
    assert.equal(isLanAdminRoute('POST', '/api/mcp/servers/github/toggle'), false);
    assert.equal(isLanAdminRoute('POST', '/api/mcp/servers/github/toggle/'), false);

    assert.equal(isLanAdminRoute('PUT', '/api/mcp'), true);
    assert.equal(isLanAdminRoute('PUT', '/api/mcp/'), true);
    assert.equal(isLanAdminRoute('DELETE', '/api/mcp'), true);
    assert.equal(isLanAdminRoute('POST', '/api/mcp'), true);
    assert.equal(isLanAdminRoute('GET', '/api/mcp/refresh'), true);
    assert.equal(isLanAdminRoute('PUT', '/api/mcp/servers/github/toggle'), true);
    assert.equal(isLanAdminRoute('POST', '/api/mcp/servers/a/b/toggle'), true);
    assert.equal(isLanAdminRoute('GET', '/api/mcp/servers/github'), true);

    assert.equal(isLanAdminRoute('POST', '/api/runtime/start'), true);
    assert.equal(isLanAdminRoute('POST', '/api/lan/toggle'), true);
    assert.equal(isLanAdminRoute('GET', '/api/voices'), true);
    assert.equal(isLanAdminRoute('GET', '/api/settings'), false);
  });

  it('detects reverse-proxied remote requests (Tailscale / Cloudflare)', () => {
    assert.equal(isProxiedRemoteRequest({ headers: {} } as unknown as IncomingMessage), false);
    assert.equal(isProxiedRemoteRequest({ headers: { 'x-forwarded-for': '203.0.113.5' } } as unknown as IncomingMessage), true);
    assert.equal(isProxiedRemoteRequest({ headers: { 'cf-connecting-ip': '203.0.113.5' } } as unknown as IncomingMessage), true);
    assert.equal(isProxiedRemoteRequest({ headers: { 'tailscale-user-login': 'tarlow@example.com' } } as unknown as IncomingMessage), true);
  });
});
