import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRuntimeConfig } from '../../src/config.mjs';
import { OllamaClient } from '../../src/ollama.mjs';
import { collectSystemInfo } from '../../src/tools.mjs';

test('system_info returns verified OS, RAM, disk, build provenance, paths, and honest unavailable when Ollama is offline', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-sysinfo-'));
  try {
    const config = resolveRuntimeConfig({
      profileDir: path.join(tmp, 'profile'),
      workspaceBase: path.join(tmp, 'workspace'),
      ollamaUrl: 'http://127.0.0.1:1', // intentionally unreachable port
    });
    fs.mkdirSync(config.profileDir, { recursive: true });
    const ollama = new OllamaClient(config.ollamaUrl);

    const info = await collectSystemInfo({ scope: 'all', config, ollama, chatWorkspaceRoot: path.join(tmp, 'workspace/ws1') });
    assert.equal(info.ok, true);
    // Time & uptime match OS independently
    assert.ok(Math.abs(info.time.uptime_seconds - Math.floor(os.uptime())) <= 2);
    assert.ok(info.time.local_iso.includes('T'));
    assert.ok(info.time.timezone.length > 0);
    // Hardware matches os.totalmem() exactly
    assert.equal(info.hardware.total_ram_bytes, os.totalmem());
    assert.equal(info.hardware.platform, process.platform);
    assert.equal(info.hardware.arch, process.arch);
    assert.ok(info.hardware.disk.total_bytes > 0 || info.hardware.disk.status === 'unavailable');
    // Runtime build identity & real paths
    assert.equal(info.runtime.paths.db_path, config.dbPath);
    assert.equal(info.runtime.paths.chat_workspace_root, path.join(tmp, 'workspace/ws1'));
    assert.ok(info.runtime.build.git_commit && info.runtime.build.git_commit.length === 40);
    assert.ok(info.runtime.build.source_manifest_sha256 && info.runtime.build.source_manifest_sha256.length === 64);
    // Unreachable Ollama reported honestly as unavailable (never invented!)
    assert.equal(info.models.ollama_reachable, false);
    assert.equal(info.models.installed, 'unavailable');
    assert.equal(info.models.ollama_version, 'unavailable');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
