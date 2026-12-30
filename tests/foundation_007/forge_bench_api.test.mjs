import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_VERSION, resolveRuntimeConfig } from '../../src/config.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';

test('Foundation Forge Bench isolated identity defaults (semver, dedicated port, Keychain service)', () => {
  assert.match(APP_VERSION, /^(?:[1-9]\d*\.\d+\.\d+|0\.\d+\.\d+-goblin\.\d{3})$/);
  const prevPort = process.env.GOBLIN_PORT;
  delete process.env.GOBLIN_PORT;
  try {
    const cfg = resolveRuntimeConfig({});
    assert.ok(cfg.port >= 41823 && cfg.port <= 41899);
    assert.equal(cfg.host, '127.0.0.1');
  } finally {
    if (prevPort !== undefined) process.env.GOBLIN_PORT = prevPort;
  }
  const store = new SecretStore({ mode: 'memory' });
  assert.match(store.serviceName, /^(?:vool-desktop|vool-goblin-foundation-\d{3})$/);
});

test('Forge Bench workspace tree, file preview confinement, symlink blocking, and vault named restore API', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-007-forge-api-'));
  const wsDir = path.join(tmp, 'ws');
  const outsideFile = path.join(tmp, 'secret.txt');
  fs.mkdirSync(path.join(wsDir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'forge-bench-ok\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'sub', 'nested.json'), '{"ok":true}\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET_DO_NOT_LEAK', 'utf8');
  let hasEscapeLink = false;
  try {
    fs.symlinkSync(outsideFile, path.join(wsDir, 'escape-link.txt'));
    hasEscapeLink = true;
  } catch (err) {
    if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
  }

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspaces'),
    ollamaUrl: 'http://127.0.0.1:1',
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const started = await app.start();
  const baseUrl = started.url;

  try {
    const created = await (
      await fetch(`${baseUrl}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Forge Explorer Test', tools_enabled: true }),
      })
    ).json();
    const chatId = created.chat.id;

    // Bind explicit workspace
    const bindRes = await fetch(`${baseUrl}/api/chats/${chatId}/workspace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: wsDir }),
    });
    assert.equal(bindRes.status, 200);

    // 1. Tree lists real files & skips symlinks
    const tree = await (await fetch(`${baseUrl}/api/chats/${chatId}/workspace/tree`)).json();
    assert.equal(tree.bound, true);
    assert.equal(tree.exists, true);
    const rels = tree.entries.map((e) => e.relative_path);
    assert.ok(rels.includes('hello.txt'));
    assert.ok(rels.includes('sub/nested.json'));
    assert.ok(!rels.includes('escape-link.txt'), 'Symlinks must NEVER be listed in explorer tree');

    // 2. Preview reads confined file accurately
    const prev = await (await fetch(`${baseUrl}/api/chats/${chatId}/workspace/preview?path=hello.txt`)).json();
    assert.equal(prev.relative_path, 'hello.txt');
    assert.equal(prev.is_binary, false);
    assert.equal(prev.content, 'forge-bench-ok\n');
    assert.equal(prev.sha256.length, 64);

    // 3. Binary file flagged safely with null text content
    const binPrev = await (await fetch(`${baseUrl}/api/chats/${chatId}/workspace/preview?path=bin.dat`)).json();
    assert.equal(binPrev.is_binary, true);
    assert.equal(binPrev.content, null);

    // 4. Traversal & symlink escape strictly blocked
    const travRes = await fetch(`${baseUrl}/api/chats/${chatId}/workspace/preview?path=../secret.txt`);
    assert.equal(travRes.status, 400);
    if (hasEscapeLink) {
      const symRes = await fetch(`${baseUrl}/api/chats/${chatId}/workspace/preview?path=escape-link.txt`);
      assert.equal(symRes.status, 400);
    }

    // 5. Direct vault deletion + UI Named Restore + conflict preservation
    const delRec = app.vault.deleteFile({
      ownerId: app.config.ownerId,
      chatId,
      turnId: 'turn_test_1',
      planId: null,
      workspaceRoot: wsDir,
      relativePath: 'hello.txt',
      expectedSha256: prev.sha256,
    });
    assert.equal(fs.existsSync(path.join(wsDir, 'hello.txt')), false);

    // Restore via API
    const restRes = await fetch(`${baseUrl}/api/chats/${chatId}/deletions/${encodeURIComponent(delRec.deletion_id)}/restore`, {
      method: 'POST',
    });
    assert.equal(restRes.status, 200);
    const restData = await restRes.json();
    assert.equal(restData.restored.sha256, prev.sha256);
    assert.equal(fs.readFileSync(path.join(wsDir, 'hello.txt'), 'utf8'), 'forge-bench-ok\n');

    // Delete again, then create conflicting file, confirm 409 preserves conflict bytes
    const delRec2 = app.vault.deleteFile({
      ownerId: app.config.ownerId,
      chatId,
      turnId: 'turn_test_2',
      planId: null,
      workspaceRoot: wsDir,
      relativePath: 'hello.txt',
      expectedSha256: prev.sha256,
    });
    fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'NEW_CONFLICTING_BYTES', 'utf8');
    const conflictRes = await fetch(`${baseUrl}/api/chats/${chatId}/deletions/${encodeURIComponent(delRec2.deletion_id)}/restore`, {
      method: 'POST',
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(fs.readFileSync(path.join(wsDir, 'hello.txt'), 'utf8'), 'NEW_CONFLICTING_BYTES');
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
