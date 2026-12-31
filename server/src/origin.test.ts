import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isAllowedOrigin, parseAllowedOriginsEnv } from './origin.js';

describe('CORS origin allowlist', () => {
  it('allows localhost and loopback origins by default', () => {
    assert.equal(isAllowedOrigin('http://localhost:5173'), true);
    assert.equal(isAllowedOrigin('http://127.0.0.1:5173'), true);
    assert.equal(isAllowedOrigin('http://[::1]:5173'), true);
    assert.equal(isAllowedOrigin('https://localhost:3456'), true);

    assert.equal(isAllowedOrigin('https://evil.example'), false);
    assert.equal(isAllowedOrigin('http://localhost.evil.example'), false);
    assert.equal(isAllowedOrigin('http://localhost@evil.example'), false);
    assert.equal(isAllowedOrigin('null'), false);
    assert.equal(isAllowedOrigin('file://localhost'), false);
    assert.equal(isAllowedOrigin('tauri://localhost'), false);
  });

  it('allows configured LAN HTTPS origins only when explicitly passed', () => {
    const allowed = new Set(['https://10.0.0.150:9530']);
    assert.equal(isAllowedOrigin('https://10.0.0.150:9530', allowed), true);
    assert.equal(isAllowedOrigin('http://10.0.0.150:9530', allowed), false);
    assert.equal(isAllowedOrigin('https://10.0.0.151:9530', allowed), false);
    assert.equal(isAllowedOrigin('https://10.0.0.150:9530'), false);
  });

  it('parses MARIMO_ALLOWED_ORIGINS safely for BYO remote tunnels', () => {
    const parsed = parseAllowedOriginsEnv('https://marimo.tailnet.ts.net/, https://marimo.example.com:8443/path, not-a-url, ftp://bad');
    assert.equal(parsed.has('https://marimo.tailnet.ts.net'), true);
    assert.equal(parsed.has('https://marimo.example.com:8443'), true);
    assert.equal(parsed.size, 2);
    assert.equal(isAllowedOrigin('https://marimo.tailnet.ts.net', parsed), true);
  });
});
