import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isAllowedOrigin } from './origin.js';

describe('CORS origin allowlist', () => {
  it('allows localhost, loopback, and Tauri origins only', () => {
    assert.equal(isAllowedOrigin('http://localhost:5173'), true);
    assert.equal(isAllowedOrigin('http://127.0.0.1:5173'), true);
    assert.equal(isAllowedOrigin('http://[::1]:5173'), true);
    assert.equal(isAllowedOrigin('https://localhost:5173'), true);
    assert.equal(isAllowedOrigin('tauri://localhost'), true);
    assert.equal(isAllowedOrigin('http://tauri.localhost'), true);
    assert.equal(isAllowedOrigin('https://tauri.localhost'), true);

    assert.equal(isAllowedOrigin('https://evil.example'), false);
    assert.equal(isAllowedOrigin('http://localhost.evil.example'), false);
    assert.equal(isAllowedOrigin('http://localhost@evil.example'), false);
    assert.equal(isAllowedOrigin('null'), false);
    assert.equal(isAllowedOrigin('file://localhost'), false);
  });
});
