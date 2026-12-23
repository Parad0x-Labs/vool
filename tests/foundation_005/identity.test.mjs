import test from 'node:test';
import assert from 'node:assert/strict';
import { APP_VERSION, resolveRuntimeConfig } from '../../src/config.mjs';
import { SecretStore } from '../../src/secrets.mjs';

test('Foundation isolated identity defaults (semver, loopback port, dedicated Keychain service)', () => {
  assert.match(APP_VERSION, /^(?:[1-9]\d*\.\d+\.\d+|0\.\d+\.\d+-goblin\.\d{3})$/);
  const prevPort = process.env.GOBLIN_PORT;
  delete process.env.GOBLIN_PORT;
  try {
    const cfg = resolveRuntimeConfig();
    assert.ok(cfg.port >= 41821 && cfg.port <= 41899);
    assert.equal(cfg.host, '127.0.0.1');
  } finally {
    if (prevPort !== undefined) process.env.GOBLIN_PORT = prevPort;
  }
  const store = new SecretStore({ mode: 'memory' });
  assert.match(store.serviceName, /^(?:vool-desktop|vool-goblin-foundation-\d{3})$/);
});
