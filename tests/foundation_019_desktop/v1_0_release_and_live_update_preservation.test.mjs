import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { extractScopedGrantExecutable } from '../../src/authority.mjs';
import { resolveThinkParam } from '../../src/budget.mjs';
import { APP_NAME, APP_VERSION, DEFAULT_PORT, REPO_ROOT } from '../../src/config.mjs';
import {
  buildHardwareSetupAdvice,
  classifyKeychainMetadataEntry,
  probeDiscreteGpuVram,
  scanLocalSetup,
  startInstalledLocalEngine,
} from '../../src/hardware_advisor.mjs';
import { shouldExportPath } from '../../scripts/export_public_release.mjs';
import { SUPPORTED_UI_LANGUAGES, UI_DICTIONARIES, UI_LANGUAGE_OPTIONS } from '../../public/i18n.js';
import { isLoopbackHttpUrl, renderMarkdownToFragment } from '../../public/markdown.js';
import { OpenRouterClient, isNonChatOpenRouterModel } from '../../src/openrouter.mjs';
import { SecretStore, buildOsSecretStoreCatalog, buildOsSecretStoreCommand } from '../../src/secrets.mjs';
import { executeApprovedShellCommand, inspectShellCommand, isReadOnlyHostDiagnosticCommand } from '../../src/shell.mjs';
import { buildSelfAwarenessSnapshot, collectSystemInfo, parseMacOsStorageVolumes } from '../../src/system_info.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { webSearch } from '../../src/web.mjs';
import {
  DEFAULT_UPDATE_PUBLIC_KEY_PEM,
  FALLBACK_GITHUB_MANIFEST_URL,
  PRIMARY_DEFAULT_MANIFEST_URL,
  checkForSignedUpdate,
  downloadAndVerifySignedUpdate,
  revealVerifiedUpdatePackage,
  signUpdateManifest,
  verifyUpdateManifestSignature,
} from '../../src/updater.mjs';

test('V1.0-1: VOOL Goblin v1.0 release identity, Apache-2.0 + TRADEMARKS/SECURITY, and zero-LLM onboarding catalog safety', () => {
  assert.equal(APP_VERSION, '1.1.4');
  assert.equal(APP_NAME, 'VOOL Goblin v1.1');
  assert.equal(DEFAULT_PORT, 41866);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'vool');
  assert.equal(pkg.version, '1.1.4');
  assert.equal(pkg.license, 'Apache-2.0');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);

  assert.match(fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8'), /Apache License[\s\S]*Version 2\.0/);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'TRADEMARKS.md')), true);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'SECURITY.md')), true);

  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.equal(appJs.includes('~deepseek/deepseek-flash-latest'), false, 'Onboarding must not hardcode invalid ~deepseek/deepseek-flash-latest');
  assert.ok(appJs.includes('deepseek/deepseek-v4.1-flash'), 'Onboarding must prefer real verified OpenRouter catalog IDs');
  assert.ok(appJs.includes('0 local models installed yet'), 'Onboarding must report truthful status when Ollama daemon runs with 0 pulled models');
  assert.ok(appJs.includes('Open Verified Installer (.dmg)'), 'Update modal must provide 1-click verified DMG open button');
});

test('V1.0-2: Dual-origin update fallback (vool.dev -> GitHub Releases) + 100% preservation of chats, KYU memory, skills, Vault & secrets across 1.0.0 -> 1.0.1 update', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  // Confirm compiled-in production DEFAULT_UPDATE_PUBLIC_KEY_PEM is a valid SPKI Ed25519 key
  const prodKeyObj = crypto.createPublicKey(DEFAULT_UPDATE_PUBLIC_KEY_PEM);
  assert.equal(prodKeyObj.asymmetricKeyType, 'ed25519');

  const fakeDmg = Buffer.from('VOOL_GOBLIN_1_0_1_SIGNED_APPLE_SILICON_DMG_PAYLOAD_BYTES', 'utf8');
  const dmgSha256 = crypto.createHash('sha256').update(fakeDmg).digest('hex');
  const dmgSha3 = crypto.createHash('sha3-512').update(fakeDmg).digest('hex');
  const dmgUrl = 'https://github.com/Parad0x-Labs/vool/releases/download/v1.0.1/VOOL_1.0.1_AppleSilicon_arm64.dmg';

  const signedManifest = signUpdateManifest(
    {
      version: '1.0.1',
      published_at: '2026-12-25T10:00:00Z',
      notes_summary: '1-click OpenRouter OAuth PKCE + faster Apple Silicon MLX local discovery.',
      platforms: {
        'darwin-arm64': {
          filename: 'VOOL_1.0.1_AppleSilicon_arm64.dmg',
          size_bytes: fakeDmg.length,
          sha256: dmgSha256,
          sha3_512: dmgSha3,
          url: dmgUrl,
        },
      },
    },
    privPem,
  );
  assert.equal(verifyUpdateManifestSignature(signedManifest, pubPem).ok, true);

  // Mock fetch where PRIMARY_DEFAULT_MANIFEST_URL returns 404 (not hosted yet), FALLBACK_GITHUB_MANIFEST_URL returns 200 signed manifest!
  const seenUrls = [];
  const mockFetch = async (targetUrl) => {
    seenUrls.push(String(targetUrl));
    if (String(targetUrl) === PRIMARY_DEFAULT_MANIFEST_URL) {
      return new Response('Not Found', { status: 404 });
    }
    if (String(targetUrl) === FALLBACK_GITHUB_MANIFEST_URL) {
      return new Response(JSON.stringify(signedManifest), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (String(targetUrl) === dmgUrl) {
      return new Response(fakeDmg, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
    }
    return new Response('Unexpected URL', { status: 404 });
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v1-upgrade-preserve-'));
  const profileDir = path.join(tmp, 'VOOL-Goblin', 'profile');
  const workspaceBase = path.join(tmp, 'VOOL-Goblin', 'workspace');
  const sharedSecrets = new SecretStore({ mode: 'memory' });

  // Boot VOOL 1.0.0 and populate real user work: chat, KYU personal memory, skill, Deletion Vault item, and Keychain secrets
  const appV100 = createGoblinServer({
    port: 0,
    profileDir,
    workspaceBase,
    secretStore: sharedSecrets,
    updatePublicKeyPem: pubPem,
    updatePlatformKey: 'darwin-arm64',
    updateFetchImpl: mockFetch,
    updateRevealDryRun: true,
  });
  const { url: url100 } = await appV100.start();
  let savedChatId = null;
  try {
    assert.equal(sharedSecrets.serviceName, 'vool-desktop');
    sharedSecrets.setSecret('openrouter_api_key', 'sk-or-v1-test-preserved-across-upgrade');
    sharedSecrets.setSecret('ext:my-wallet:SOLANA_PRIVATE_KEY', 'blind_key_preserved_100pct');

    const chatRes = await fetch(`${url100}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Founder Launch Strategy', provider: 'ollama', selected_model: 'qwen3.5:9b' }),
    }).then((r) => r.json());
    savedChatId = chatRes.chat.id;

    await fetch(`${url100}/api/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'work_cutoff', value: '22:45' }),
    }).then((r) => r.json());

    await appV100.extensionManager.upsertManagedSkill({
      skillsDir: path.join(profileDir, 'skills'),
      id: 'founder-self-forged-skill',
      display_name: 'Founder Self-Forged Skill',
      description: 'Survives VOOL app updates cleanly.',
      instructions: '# Founder Skill\nPreserved across updates.',
      enable: true,
    });

    // Check update via default URL -> falls back from vool.dev (404) to GitHub Releases (200) and verifies Ed25519!
    const chk = await checkForSignedUpdate({
      manifestUrl: PRIMARY_DEFAULT_MANIFEST_URL,
      publicKeyPem: pubPem,
      currentVersion: '1.0.0',
      platformKey: 'darwin-arm64',
      fetchImpl: mockFetch,
    });
    assert.equal(chk.ok, true);
    assert.equal(chk.update_available, true);
    assert.equal(chk.latest_version, '1.0.1');
    assert.ok(seenUrls.includes(PRIMARY_DEFAULT_MANIFEST_URL) && seenUrls.includes(FALLBACK_GITHUB_MANIFEST_URL));

    const dl = await downloadAndVerifySignedUpdate({
      manifestUrl: PRIMARY_DEFAULT_MANIFEST_URL,
      publicKeyPem: pubPem,
      currentVersion: '1.0.0',
      profileDir,
      platformKey: 'darwin-arm64',
      fetchImpl: mockFetch,
    });
    assert.equal(dl.ok, true);
    assert.equal(dl.verified, true);
    assert.equal(dl.sha256, dmgSha256);
    assert.equal(dl.sha3_512, dmgSha3);

    const rev = revealVerifiedUpdatePackage({
      profileDir,
      filename: 'VOOL_1.0.1_AppleSilicon_arm64.dmg',
      dryRun: true,
      openInstaller: true,
    });
    assert.equal(rev.ok, true);
  } finally {
    await appV100.stop();
  }

  // Simulate user dragging VOOL 1.0.1 into /Applications and launching against the exact same profileDir & Keychain
  const appV101 = createGoblinServer({
    port: 0,
    profileDir,
    workspaceBase,
    secretStore: sharedSecrets,
  });
  const { url: url101 } = await appV101.start();
  try {
    const chatAfter = await fetch(`${url101}/api/chats/${savedChatId}`).then((r) => r.json());
    assert.equal(chatAfter.chat.title, 'Founder Launch Strategy');

    const memsAfter = (await fetch(`${url101}/api/memory`).then((r) => r.json())).entries || [];
    assert.equal(memsAfter.find((m) => m.key === 'work_cutoff')?.value, '22:45');

    const extsAfter = appV101.extensionManager.listExtensions();
    assert.ok(extsAfter.some((e) => e.id === 'founder-self-forged-skill' && e.enabled));

    assert.equal(sharedSecrets.getSecret('openrouter_api_key'), 'sk-or-v1-test-preserved-across-upgrade');
    assert.equal(sharedSecrets.getSecret('ext:my-wallet:SOLANA_PRIVATE_KEY'), 'blind_key_preserved_100pct');
  } finally {
    await appV101.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function createMiniDom() {
  const makeNode = (tag) => {
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      href: '',
      target: '',
      rel: '',
      title: '',
      children: [],
      attrs: {},
      setAttribute(k, v) {
        this.attrs[k] = String(v);
      },
      appendChild(child) {
        if (child && child.tagName === '#FRAGMENT') {
          this.children.push(...child.children);
        } else if (child) {
          this.children.push(child);
        }
        return child;
      },
    };
    return node;
  };
  return {
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('#FRAGMENT'),
    createTextNode: (txt) => ({ tagName: '#TEXT', textContent: String(txt), children: [] }),
  };
}

function collectByTag(root, tagUpper, out = []) {
  for (const ch of root.children || []) {
    if (ch.tagName === tagUpper) out.push(ch);
    collectByTag(ch, tagUpper, out);
  }
  return out;
}

test('V1.0-3: Zero-popup first launch, Balanced Zero-Lag model starlighting (qwen3.5:9b primary + heavy optional), direct MLX/Ollama installers, and zero broken loopback links', async () => {
  // 1. 24 GB Apple M4 starlights 100%-GPU qwen3.5:9b (Zero Lag) as #1 primary choice and marks heavier models as optional_heavy
  const advice24 = buildHardwareSetupAdvice({
    totalRamBytes: 24 * 1024 ** 3,
    arch: 'arm64',
    cpuModel: 'Apple M4',
    platform: 'darwin',
    freeDiskBytes: 150 * 1024 ** 3,
  });
  assert.equal(advice24.best_pull_tag, 'qwen3.5:9b');
  assert.equal(advice24.pull_choices[0].tag, 'qwen3.5:9b');
  assert.equal(advice24.pull_choices[0].primary, true);
  assert.equal(advice24.pull_choices[0].optional_heavy, false);
  assert.equal(advice24.pull_choices[1].tag, 'gpt-oss:20b');
  assert.equal(advice24.pull_choices[1].optional_heavy, true);
  assert.match(advice24.pull_choices[1].note, /Optional heavier models/i);
  assert.equal(advice24.links.ollama_direct, 'https://ollama.com/download/Ollama-darwin.zip');
  assert.equal(advice24.links.lmstudio_direct, 'https://lmstudio.ai/download');

  // 2. Markdown loopback URL safety: bare & linked 127.0.0.1 / localhost URLs render as inert <code>, NEVER <a target="_blank"> traps
  assert.equal(isLoopbackHttpUrl('http://127.0.0.1:11434'), true);
  assert.equal(isLoopbackHttpUrl('http://localhost:1234/v1'), true);
  assert.equal(isLoopbackHttpUrl('https://ollama.com/download/Ollama-darwin.zip'), false);

  const doc = createMiniDom();
  const frag = renderMarkdownToFragment(
    'Ollama daemon on http://127.0.0.1:11434 and [Local MLX](http://localhost:1234/v1) vs [Direct Ollama](https://ollama.com/download/Ollama-darwin.zip).',
    { doc },
  );
  const anchors = collectByTag(frag, 'A');
  const codes = collectByTag(frag, 'CODE');
  assert.equal(anchors.length, 1, 'Only external https:// link may render as <a target="_blank">');
  assert.equal(anchors[0].href, 'https://ollama.com/download/Ollama-darwin.zip');
  assert.ok(codes.some((c) => c.textContent === 'http://127.0.0.1:11434'));
  assert.ok(codes.some((c) => c.textContent === 'http://localhost:1234/v1'));

  // 3. No auto-popping onboarding modal on cold boot + FIFO queue + GPU-spill detector + Setup Card controls
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.equal(
    appJs.includes('!state.settings.onboarding_completed && totalTurnsAcrossChats === 0'),
    false,
    'Cold boot must NOT auto-open blocking onboarding modal',
  );
  assert.ok(appJs.includes('enqueueOrStartOllamaPull'), 'Setup card must support FIFO model download queue');
  assert.ok(appJs.includes('buildGpuSpilloverBanner'), 'UI must detect live GPU VRAM spillover from /api/ps');
  assert.ok(appJs.includes('setup-inline-openrouter-key'), 'Setup card must include inline OpenRouter key input');
  assert.ok(appJs.includes('setup-switch-cloud-btn'), 'Setup card must include 1-click Switch to OpenRouter Cloud button when key exists');

  // 4. POST /api/setup/start-local-engine dry_run launches detected app safely and rejects non-installed engines
  const dryLaunch = startInstalledLocalEngine({
    engine: 'ollama',
    installedApps: [{ engine: 'ollama', name: 'Ollama', path: '/Applications/Ollama.app' }],
    platform: 'darwin',
    dryRun: true,
  });
  assert.equal(dryLaunch.started, true);
  assert.equal(dryLaunch.command, '/usr/bin/open');

  const rejectedLaunch = startInstalledLocalEngine({
    engine: 'arbitrary_bin',
    installedApps: [{ engine: 'ollama', name: 'Ollama', path: '/Applications/Ollama.app' }],
    platform: 'darwin',
    dryRun: true,
  });
  assert.equal(rejectedLaunch.started, false);
});

test('V1.0-4: OS-filtered macOS Keychain & Linux secret-tool Keyring commands (0-LLM + self-awareness) and consent-gated Find -> Test -> Adopt key flow', async () => {
  // 1. Deterministic OS-filtered terminal commands: pass both macOS and Linux, zero cross-OS leakage!
  const macCmd = buildOsSecretStoreCommand({ platform: 'darwin', secretKey: 'openrouter_api_key' });
  assert.equal(macCmd.platform, 'darwin');
  assert.equal(macCmd.storage_backend, 'macos_keychain');
  assert.match(macCmd.command, /\/usr\/bin\/security add-generic-password -U -s vool-desktop -a openrouter_api_key/);
  assert.match(macCmd.command, /read -rs VOOL_K/);
  assert.equal(macCmd.command.includes('secret-tool'), false, 'macOS command must never show Linux secret-tool');

  const linuxRingCmd = buildOsSecretStoreCommand({
    platform: 'linux',
    secretKey: 'openrouter_api_key',
    hasSecretTool: true,
  });
  assert.equal(linuxRingCmd.platform, 'linux');
  assert.equal(linuxRingCmd.storage_backend, 'linux_secret_tool');
  assert.match(linuxRingCmd.command, /secret-tool store --label="VOOL Desktop \(openrouter_api_key\)" service vool-desktop account openrouter_api_key/);
  assert.equal(linuxRingCmd.command.includes('/usr/bin/security'), false, 'Linux command must never show macOS security CLI');

  const linuxVaultCmd = buildOsSecretStoreCommand({
    platform: 'linux',
    secretKey: 'openrouter_api_key',
    hasSecretTool: false,
  });
  assert.equal(linuxVaultCmd.storage_backend, 'linux_0600_file');
  assert.match(linuxVaultCmd.command, /stty -echo.*IFS= read -r VOOL_K/);
  assert.equal(linuxVaultCmd.command.includes('/usr/bin/security'), false);

  const linuxCatalog = buildOsSecretStoreCatalog({ platform: 'linux', hasSecretTool: true });
  assert.equal(linuxCatalog.platform, 'linux');
  assert.match(linuxCatalog.brave_search_api_key.command, /account brave_search_api_key/);

  // 2. Native Linux secret-tool SecretStore backend + headless 0600 fallback
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v1-keyring-discover-'));
  const fakeKeyringDb = path.join(tmp, 'mock-linux-keyring.json');
  const fakeSecretTool = path.join(tmp, 'mock-secret-tool');
  fs.writeFileSync(
    fakeSecretTool,
    `#!/usr/bin/env node
const fs = require('fs');
const dbFile = ${JSON.stringify(fakeKeyringDb)};
const args = process.argv.slice(2);
let data = {};
try { data = JSON.parse(fs.readFileSync(dbFile, 'utf8')); } catch {}
if (args[0] === 'store') {
  const svc = args[args.indexOf('service') + 1];
  const acc = args[args.indexOf('account') + 1];
  const val = fs.readFileSync(0, 'utf8').trim();
  data[svc + ':' + acc] = val;
  fs.writeFileSync(dbFile, JSON.stringify(data));
  process.exit(0);
}
if (args[0] === 'lookup') {
  const svc = args[args.indexOf('service') + 1];
  const acc = args[args.indexOf('account') + 1];
  const hit = data[svc + ':' + acc];
  if (!hit) process.exit(1);
  process.stdout.write(hit);
  process.exit(0);
}
if (args[0] === 'clear') {
  const svc = args[args.indexOf('service') + 1];
  const acc = args[args.indexOf('account') + 1];
  delete data[svc + ':' + acc];
  fs.writeFileSync(dbFile, JSON.stringify(data));
  process.exit(0);
}
process.exit(1);
`,
    { mode: 0o755 },
  );

  const linuxStore = new SecretStore({
    mode: 'secret-tool',
    secretToolBin: fakeSecretTool,
    profileDir: path.join(tmp, 'linux-profile'),
  });
  const setRes = linuxStore.setSecret('openrouter_api_key', 'sk-or-v1-linuxkeyringtest1234567890abcdef');
  assert.match(setRes.storage, /Linux OS Keyring via secret-tool/);
  assert.equal(linuxStore.getSecret('openrouter_api_key'), 'sk-or-v1-linuxkeyringtest1234567890abcdef');
  assert.equal(linuxStore.deleteSecret('openrouter_api_key').deleted, true);
  assert.equal(linuxStore.getSecret('openrouter_api_key'), null);

  // 3. Self-awareness snapshot exposes OS-filtered secret_store_commands for local LLMs
  const selfSnap = buildSelfAwarenessSnapshot({ config: { repoRoot: REPO_ROOT } });
  assert.equal(selfSnap.capabilities.secret_store_commands.platform, process.platform);
  assert.ok(selfSnap.capabilities.secret_store_commands.openrouter_api_key.command.length > 20);

  // 4. Keychain public metadata classification + Consent-gated Find -> Unlock & Test -> Adopt/Dismiss flow
  assert.equal(classifyKeychainMetadataEntry('Cursor Safe Storage', 'Cursor Key'), null);
  assert.equal(classifyKeychainMetadataEntry('VOOL wallet backup', 'solana:abc'), null);
  assert.equal(classifyKeychainMetadataEntry('dev.vool.locker', 'api_key'), null);
  assert.equal(classifyKeychainMetadataEntry('openrouter', 'api-key')?.secret_key, 'openrouter_api_key');
  assert.equal(classifyKeychainMetadataEntry('nulla-credentials', 'search.web.brave')?.secret_key, 'brave_search_api_key');
  assert.equal(classifyKeychainMetadataEntry('VOOL_FAL_KEY', 'user')?.secret_key, 'ext:fal-media:FAL_KEY');

  const fakeHome = path.join(tmp, 'fake-home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const testOrKey = 'sk-or-v1-liveverifiedkey9876543210abcdef123456';
  const testDeadBraveKey = 'BSA_dead_brave_key_1234567890abcdef';
  const testKimiKey = 'sk-kimi-1234567890abcdef1234567890abcdef';
  const mockDumpKeychain = `
keychain: "/Users/mock/Library/Keychains/login.keychain-db"
    attributes:
        "acct"<blob>="api-key"
        "svce"<blob>="openrouter"
keychain: "/Users/mock/Library/Keychains/login.keychain-db"
    attributes:
        "acct"<blob>="Cursor Key"
        "svce"<blob>="Cursor Safe Storage"
`;
  fs.writeFileSync(
    path.join(fakeHome, '.zshrc'),
    `export BRAVE_API_KEY="${testDeadBraveKey}"\nexport KIMI_MODEL_API_KEY="${testKimiKey}"\n`,
    'utf8',
  );

  let unlockCalls = 0;
  const memSecrets = new SecretStore({ mode: 'memory' });
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'srv-profile'),
    workspaceBase: path.join(tmp, 'srv-ws'),
    ollamaUrl: 'http://127.0.0.1:1',
    localOpenAiBaseUrl: 'http://127.0.0.1:1/v1',
    llamaCppBaseUrl: 'http://127.0.0.1:1/v1',
    secretStore: memSecrets,
    keyDiscoveryOverride: {
      env: {},
      homeDir: fakeHome,
      platform: 'darwin',
      scanKeychain: true,
      keychainDumpOverride: mockDumpKeychain,
    },
    keychainUnlockImpl: async (svc, acc) => {
      unlockCalls += 1;
      if (svc === 'openrouter' && acc === 'api-key') return testOrKey;
      throw new Error('denied');
    },
    keyDiscoveryTestFetchImpl: async (targetUrl, opts) => {
      if (String(targetUrl).endsWith('/auth/key')) {
        const auth = opts?.headers?.Authorization || '';
        if (auth === `Bearer ${testOrKey}`) {
          return new Response(JSON.stringify({ data: { limit_remaining: 36.8 } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('Unauthorized', { status: 401 });
      }
      if (String(targetUrl).endsWith('/credits')) {
        const auth = opts?.headers?.Authorization || '';
        if (auth === `Bearer ${testOrKey}`) {
          return new Response(JSON.stringify({ data: { total_credits: 722.8, total_usage: 721.02 } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('Unauthorized', { status: 401 });
      }
      if (String(targetUrl).includes('moonshot.ai')) {
        return new Response(JSON.stringify({ data: [{ id: 'kimi-k2' }] }), { status: 200 });
      }
      return new Response('Forbidden', { status: 403 });
    },
  });
  const { url } = await app.start();
  try {
    // Cold boot MUST NOT scrape ~/.zshrc or unlock Keychain automatically!
    assert.equal(memSecrets.hasSecret('openrouter_api_key'), false);
    assert.equal(unlockCalls, 0);

    // 0-LLM chat interceptor responds deterministically with OS-specific terminal command when asked
    const chat = (
      await fetch(`${url}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'ollama' }),
      }).then((r) => r.json())
    ).chat;
    const msgRes = await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'give me the terminal command to store openrouter api key in keychain', mode: 'async' }),
    }).then((r) => r.json());
    assert.equal(msgRes.action, 'setup_intercepted');
    assert.match(msgRes.turn.assistant_text, /openrouter_api_key/);

    // Explicit user click on Find Existing Keys -> returns Keychain metadata + masked .zshrc items, ZERO unlock prompts yet!
    const discRaw = await fetch(`${url}/api/setup/discover-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).then((r) => r.text());
    assert.equal(unlockCalls, 0, 'Initial scan must read public metadata only without triggering OS Keychain unlock');
    assert.equal(discRaw.includes(testOrKey), false);
    assert.equal(discRaw.includes(testDeadBraveKey), false);
    assert.equal(discRaw.includes(testKimiKey), false);
    const disc = JSON.parse(discRaw);
    assert.equal(disc.found_count, 3);
    const orCand = disc.candidates.find((c) => c.secret_key === 'openrouter_api_key');
    const brCand = disc.candidates.find((c) => c.secret_key === 'brave_search_api_key');
    const kimiCand = disc.candidates.find((c) => c.secret_key === 'ext:kimi-api:KIMI_MODEL_API_KEY');
    assert.ok(orCand && brCand && kimiCand);
    assert.equal(orCand.requires_os_unlock, true);
    assert.match(orCand.benefit_note, /Post-Quantum TLS/);
    assert.match(brCand.benefit_note, /zero-CAPTCHA Brave Search/);
    assert.match(kimiCand.benefit_note, /Blind Skill Keychain/);

    // Clicking Unlock & Test on locked macOS Keychain OpenRouter item -> triggers 1 targeted unlock + verifies live!
    const testOr = await fetch(`${url}/api/setup/test-discovered-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidate_id: orCand.candidate_id }),
    }).then((r) => r.json());
    assert.equal(unlockCalls, 1);
    assert.equal(testOr.valid, true);
    assert.equal(testOr.requires_os_unlock, false);
    assert.match(testOr.masked_preview, /^sk-or-v1-/);
    assert.match(testOr.status_label, /\$1\.78 remaining/, 'Must display true wallet balance ($1.78), not $36.80 key cap');

    const testBr = await fetch(`${url}/api/setup/test-discovered-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidate_id: brCand.candidate_id }),
    }).then((r) => r.json());
    assert.equal(testBr.valid, false);

    // Dismiss dead Brave key -> wiped from candidate map
    const dismBr = await fetch(`${url}/api/setup/adopt-discovered-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidate_id: brCand.candidate_id, action: 'dismiss' }),
    }).then((r) => r.json());
    assert.equal(dismBr.dismissed, true);
    assert.equal(memSecrets.hasSecret('brave_search_api_key'), false);

    // Adopt green OpenRouter key & Kimi Skill Vault key -> saved permanently in SecretStore, ZERO leak in LLM text memory!
    const adoptOr = await fetch(`${url}/api/setup/adopt-discovered-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidate_id: orCand.candidate_id, action: 'adopt' }),
    }).then((r) => r.json());
    assert.equal(adoptOr.adopted, true);
    assert.equal(memSecrets.getSecret('openrouter_api_key'), testOrKey);

    const adoptKimi = await fetch(`${url}/api/setup/adopt-discovered-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidate_id: kimiCand.candidate_id, action: 'adopt' }),
    }).then((r) => r.json());
    assert.equal(adoptKimi.adopted, true);
    assert.equal(memSecrets.getSecret('ext:kimi-api:KIMI_MODEL_API_KEY'), testKimiKey);

    const llmMems = (await fetch(`${url}/api/memory`).then((r) => r.json())).entries || [];
    assert.equal(llmMems.length, 0, 'API keys must NEVER be stored in LLM text memory');

    // Re-scanning after saving an ext:* key and unlocking identical bytes marks `already_saved: true` (0 Action PIN prompt / 0 ReferenceError!)
    const appJsSrc = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
    assert.equal(appJsSrc.includes('promptNativeActionPinModal'), false, 'Must use real promptActionPinModal helper');
    memSecrets.setSecret('ext:fal-media:FAL_KEY', '286a401abcdef123456789082c2');
    const discAgain = await fetch(`${url}/api/setup/discover-keys`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.json());
    assert.equal(
      discAgain.candidates.some((c) => c.masked_preview.includes('sk-or-v1-test')),
      false,
      'Unit-test placeholder sk-or-v1-test* keys must be filtered out',
    );
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V1.0-5: 111-round local-9B chaos fixes — YOLO sandbox shell + scratchpad continuity, diskutil 15m scope, cross-turn fs_edit preimage, Think:Fast tool-step speedup, Tools-OFF Tier-2 KYU, DMG/unmounted storage, and timeout_hint', async () => {
  // 1. Unit checks: SCOPED_CHAT_COMMAND_ALLOWLIST + read-only diskutil warning precision + Think:Fast step 2+ speedup
  assert.equal(extractScopedGrantExecutable('diskutil list'), 'diskutil');
  assert.equal(extractScopedGrantExecutable('df -h'), 'df');
  assert.equal(extractScopedGrantExecutable('du -sh ./src'), 'du');
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v1-5-'));
  try {
    const readOnlyDiskutil = inspectShellCommand({ workspaceRoot: tmpWs, command: 'diskutil list', requestedScope: 'host_unconfined' });
    assert.equal(
      readOnlyDiskutil.warnings.some((w) => w.includes('System or recursive permission/process change')),
      false,
      'Read-only diskutil list must not trigger destructive warning',
    );
    const destructiveDiskutil = inspectShellCommand({ workspaceRoot: tmpWs, command: 'diskutil eraseDisk APFS Test disk99', requestedScope: 'host_unconfined' });
    assert.equal(
      destructiveDiskutil.warnings.some((w) => w.includes('System or recursive permission/process change')),
      true,
      'Destructive diskutil eraseDisk MUST still trigger warning',
    );

    // Shell timeout returns anti-loop timeout_hint
    const timedOutRes = await executeApprovedShellCommand({
      workspaceRoot: tmpWs,
      command: 'sleep 2',
      timeoutMs: 80,
      executionScope: 'host_unconfined',
    });
    assert.equal(timedOutRes.timed_out, true);
    assert.match(timedOutRes.timeout_hint, /Do NOT re-run the exact same slow directory scan/);

    // Think:Fast keeps Call 1 undefined on toolsEnabled=true, turns off on local Call 2+ after clean tool ok, re-enables on tool error
    const thinkModel = { supports_thinking: true };
    assert.equal(resolveThinkParam({ thinkMode: 'fast', toolsEnabled: true, userText: 'Create a file', modelInfo: thinkModel, provider: 'ollama', callIndex: 1 }), undefined);
    assert.equal(resolveThinkParam({ thinkMode: 'fast', toolsEnabled: true, userText: 'Create a file', modelInfo: thinkModel, provider: 'ollama', callIndex: 2, hadToolError: false }), false);
    assert.equal(resolveThinkParam({ thinkMode: 'fast', toolsEnabled: true, userText: 'Create a file', modelInfo: thinkModel, provider: 'ollama', callIndex: 2, hadToolError: true }), undefined);

    // Storage parser: detects `(disk image)`-backed synthesized APFS containers as `virtual` and lists unmounted physical SSDs
    const storageSample = parseMacOsStorageVolumes({
      dfText: [
        'Filesystem 1024-blocks Used Available Capacity Mounted on',
        '/dev/disk3s5 482797652 440000000 32000000 94% /System/Volumes/Data',
        '/dev/disk14s1 140460 118180 22280 85% /Volumes/VOOL Goblin v1.0',
      ].join('\n'),
      diskutilListText: '/dev/disk13 (disk image):\n   0: GUID_partition_scheme +143.8 MB disk13\n',
      diskutilData: {
        AllDisksAndPartitions: [
          {
            DeviceIdentifier: 'disk3',
            OSInternal: true,
            Content: 'Apple_APFS_Container',
            APFSVolumes: [{ DeviceIdentifier: 'disk3s5', VolumeName: 'Data', MountPoint: '/System/Volumes/Data', Size: 494384795648 }],
          },
          {
            DeviceIdentifier: 'disk9',
            OSInternal: false,
            Content: 'Apple_APFS_Container',
            APFSVolumes: [{ DeviceIdentifier: 'disk9s1', VolumeName: 'ExternalSSD', Size: 1000204886016 }],
          },
          {
            DeviceIdentifier: 'disk13',
            OSInternal: false,
            Content: 'GUID_partition_scheme',
            Partitions: [{ DeviceIdentifier: 'disk13s1', Content: 'Apple_APFS', Size: 143831040 }],
          },
          {
            DeviceIdentifier: 'disk14',
            OSInternal: false,
            Content: 'Apple_APFS_Container',
            APFSPhysicalStores: [{ DeviceIdentifier: 'disk13s1' }],
            APFSVolumes: [{ DeviceIdentifier: 'disk14s1', VolumeName: 'VOOL Goblin v1.0', MountPoint: '/Volumes/VOOL Goblin v1.0', Size: 143831040 }],
          },
        ],
      },
    });
    assert.equal(storageSample.external_mounted_count, 0, 'Mounted .dmg image must NOT count as physical external drive');
    assert.equal(storageSample.mounted_volumes.find((v) => v.name === 'VOOL Goblin v1.0')?.location, 'virtual');
    assert.equal(storageSample.unmounted_count, 1);
    assert.equal(storageSample.unmounted_volumes[0].name, 'ExternalSSD');
    assert.ok(storageSample.unmounted_volumes[0].total_gib > 900);

    // 2. Live integration checks: YOLO sandboxed shell + cross-turn fs_edit preimage + Tools-OFF Tier-2 allergy recall
    const ollamaReqs = [];
    let scriptQueue = [];
    const mockOllama = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (req.url === '/api/tags') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', details: { parameter_size: '9B' } }] }));
        }
        if (req.url === '/api/show') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'], model_info: { 'qwen35.context_length': 32768 } }));
        }
        if (req.url === '/api/chat') {
          const parsed = JSON.parse(body);
          ollamaReqs.push(parsed);
          const step = scriptQueue.shift() || { content: 'OK' };
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
          const msg = { role: 'assistant', content: step.content || '' };
          if (step.thinking) msg.thinking = step.thinking;
          if (step.tool_calls) msg.tool_calls = step.tool_calls.map((tc) => ({ function: tc }));
          res.write(JSON.stringify({ model: 'qwen3.5:9b', message: msg, done: true, done_reason: 'stop', prompt_eval_count: 200, eval_count: 25 }) + '\n');
          return res.end();
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
    const ollamaUrl = `http://127.0.0.1:${mockOllama.address().port}`;

    const boundProj = path.join(tmpWs, 'bound-yolo-proj');
    fs.mkdirSync(boundProj, { recursive: true });
    const app = createGoblinServer({
      port: 0,
      profileDir: path.join(tmpWs, 'profile'),
      workspaceBase: path.join(tmpWs, 'wsbase'),
      ollamaUrl,
      secretStore: new SecretStore({ mode: 'memory' }),
      labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true },
    });
    const { url } = await app.start();
    try {
      await fetch(`${url}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ default_permission_mode: 'workspace_yolo', think_mode: 'fast' }),
      });

      const yoloChat = (await fetch(`${url}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      }).then((r) => r.json())).chat;
      await fetch(`${url}/api/chats/${yoloChat.id}/workspace`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: boundProj }),
      });

      // Turn 1: fs_write + sandboxed shell_run under PERM: YOLO -> 0 approval popups, AND Call 2 uses think: false!
      ollamaReqs.length = 0;
      scriptQueue = [
        { thinking: 'Plan file + check', tool_calls: [{ name: 'fs_write', arguments: { path: 'ledger.md', content: 'BALANCE=100\n' } }] },
        { tool_calls: [{ name: 'shell_run', arguments: { command: 'pwd', scope: 'workspace_sandbox' } }] },
        { content: 'Created ledger.md and ran pwd.' },
      ];
      const sse1 = await fetch(`${url}/api/chats/${yoloChat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Create ledger.md and check pwd.' }),
      }).then((r) => r.text());
      assert.equal(sse1.includes('event: approval_required'), false, 'PERM: YOLO must auto-allow non-network 0-warning workspace_sandbox shell_run');
      assert.equal(ollamaReqs[0].think, undefined, 'Call 1 in Think:Fast thinks to plan');
      assert.equal(ollamaReqs[1].think, false, 'Call 2 in Think:Fast after ok tool runs with think:false for 6x-10x speed');

      // Turn 2: Direct cross-turn fs_edit WITHOUT redundant fs_read succeeds in 1 step when disk SHA-256 is unchanged!
      scriptQueue = [
        { tool_calls: [{ name: 'fs_edit', arguments: { path: 'ledger.md', old_text: 'BALANCE=100', new_text: 'BALANCE=250' } }] },
        { content: 'Updated balance to 250.' },
      ];
      await fetch(`${url}/api/chats/${yoloChat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Update BALANCE to 250.' }),
      }).then((r) => r.text());
      assert.equal(fs.readFileSync(path.join(boundProj, 'ledger.md'), 'utf8'), 'BALANCE=250\n');

      // Turn 3: External human disk edit between turns STILL fails closed with stale_or_missing_preimage!
      fs.writeFileSync(path.join(boundProj, 'ledger.md'), 'BALANCE=999_HUMAN\n', 'utf8');
      scriptQueue = [
        { tool_calls: [{ name: 'fs_edit', arguments: { path: 'ledger.md', old_text: 'BALANCE=250', new_text: 'BALANCE=300' } }] },
        { content: 'Detected external edit.' },
      ];
      await fetch(`${url}/api/chats/${yoloChat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Try updating to 300.' }),
      }).then((r) => r.text());
      assert.equal(fs.readFileSync(path.join(boundProj, 'ledger.md'), 'utf8'), 'BALANCE=999_HUMAN\n', 'Human edit between turns must never be clobbered');
      const snap3 = await fetch(`${url}/api/chats/${yoloChat.id}`).then((r) => r.json());
      const t3Calls = snap3.tool_calls_by_turn[snap3.turns[2].id];
      assert.equal(t3Calls[0].error_code, 'stale_or_missing_preimage');

      // Tools-OFF Tier-2 allergy recall on Local ("what food can kill me?" -> sees shellfish_allergy!)
      app.continuity.saveExplicitFromUi({
        ownerId: app.config.ownerId,
        key: 'shellfish_allergy',
        value: 'Strictly allergic to shellfish (anaphylaxis)',
        category: 'fact',
        sensitivity: 'ordinary',
      });
      const noToolsChat = (await fetch(`${url}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: false }),
      }).then((r) => r.json())).chat;
      ollamaReqs.length = 0;
      scriptQueue = [{ content: 'Shellfish.' }];
      await fetch(`${url}/api/chats/${noToolsChat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Quick: what food can kill me?' }),
      }).then((r) => r.text());
      const sysMsg = ollamaReqs[0].messages.find((m) => m.role === 'system');
      assert.ok(sysMsg && sysMsg.content.includes('shellfish_allergy'), 'Local tools_enabled=false must include explicit Tier-2 personal facts');
    } finally {
      await app.stop();
      await new Promise((r) => mockOllama.close(r));
    }
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('V1.0-6: Brave/Tavily auto-use + quota fallback, OpenRouter 402 max_tokens auto-clamp, Fal.ai auto-skill + paid-credit gate, and inline workspace image preview', async () => {
  // 1. Multi-tier search quota fallback: Brave (429) -> Tavily (200), and Brave (429) -> free public_default
  const searchSecrets = new SecretStore({ mode: 'memory' });
  searchSecrets.setSecret('brave_search_api_key', 'BSA_live_brave_key_1234567890');
  searchSecrets.setSecret('tavily_api_key', 'tvly-live_tavily_key_1234567890');

  const cascadeToTavily = await webSearch({
    query: 'vool post quantum tls',
    adapter: 'brave',
    secretStore: searchSecrets,
    fetchImpl: async (reqUrl) => {
      const u = String(reqUrl);
      if (u.includes('api.search.brave.com')) {
        return { ok: false, status: 429, json: async () => ({}), text: async () => 'quota exceeded' };
      }
      if (u.includes('api.tavily.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ results: [{ title: 'VOOL PQ-TLS Spec', url: 'https://vool.dev/pq', content: 'X25519MLKEM768' }] }),
        };
      }
      return { ok: false, status: 500, text: async () => '' };
    },
  });
  assert.equal(cascadeToTavily.ok, true);
  assert.equal(cascadeToTavily.adapter, 'tavily');
  assert.equal(cascadeToTavily.fallback_from, 'brave');
  assert.match(String(cascadeToTavily.fallback_reason), /429/);
  assert.equal(cascadeToTavily.results[0].url, 'https://vool.dev/pq');

  searchSecrets.deleteSecret('tavily_api_key');
  const cascadeToNative = await webSearch({
    query: 'vool goblin architecture',
    adapter: 'brave',
    secretStore: searchSecrets,
    fetchImpl: async (reqUrl) => {
      const u = String(reqUrl);
      if (u.includes('api.search.brave.com')) {
        return { ok: false, status: 429, json: async () => ({}), text: async () => 'rate limit' };
      }
      return { status: 202, ok: false, text: async () => 'challenge' };
    },
  });
  assert.equal(cascadeToNative.ok, true);
  assert.equal(cascadeToNative.adapter, 'public_default');
  assert.equal(cascadeToNative.fallback_from, 'brave');

  // 2. OpenRouter HTTP 402 pre-authorization max_tokens auto-clamp & true $0 error hint
  const orBodies = [];
  let orMode = 'clamp';
  const mockOr = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    orBodies.push(body);
    if (orMode === 'clamp' && !body.max_tokens) {
      res.writeHead(402, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          error: { message: 'This request requires more credits, or fewer max_tokens. You requested up to 16384 tokens, but can only afford 900.' },
        }),
      );
    }
    if (orMode === 'empty') {
      res.writeHead(402, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'Insufficient credits. You can only afford 12.' } }));
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: 'Clamped OK!' }, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 4 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise((r) => mockOr.listen(0, '127.0.0.1', r));
  const orPort = mockOr.address().port;
  try {
    const orSec = new SecretStore({ mode: 'memory' });
    orSec.setSecret('openrouter_api_key', 'sk-or-v1-lowbalance1234567890abcdef');
    const orClient = new OpenRouterClient({ baseUrl: `http://127.0.0.1:${orPort}/v1`, secretStore: orSec });
    const clampedRes = await orClient.streamChat({
      model: 'openai/gpt-6-luna',
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(clampedRes.contentText, 'Clamped OK!');
    assert.equal(orBodies.length, 2);
    assert.equal(orBodies[1].max_tokens, 868, 'Must clamp max_tokens to affordableTokens - 32 on HTTP 402');

    orMode = 'empty';
    await assert.rejects(
      () => orClient.streamChat({ model: 'openai/gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err.errorCode === 'insufficient_credits' && /Local Ollama \(\$0\)/.test(err.message),
    );
  } finally {
    mockOr.closeAllConnections?.();
    await new Promise((r) => mockOr.close(r));
  }

  // 3. Full server flow: Brave/Telegram auto-settings, Blind Skill Vault unclaimed hint, Fal.ai auto-skill + paid-credit approval + inline workspace image
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64',
  );
  let falApiCalls = 0;
  let lastFalAuth = '';
  const mockFal = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    falApiCalls += 1;
    lastFalAuth = String(req.headers.authorization || '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        images: [{ url: `data:image/png;base64,${png1x1.toString('base64')}`, width: 1024, height: 576 }],
      }),
    );
  });
  await new Promise((r) => mockFal.listen(0, '127.0.0.1', r));
  const falPort = mockFal.address().port;

  let scriptQueue = [];
  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.40.14' }));
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:v106', size: 6500000000 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      const step = scriptQueue.shift() || { content: 'Done.' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(
        JSON.stringify({
          model: 'qwen3.5:9b',
          message: {
            role: 'assistant',
            content: step.content || '',
            ...(step.tool_calls ? { tool_calls: step.tool_calls.map((tc) => ({ function: tc })) } : {}),
          },
          done: false,
        }) + '\n',
      );
      return res.end(JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 80, eval_count: 15 }) + '\n');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const olmPort = mockOllama.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v106-integrations-'));
  const memStore = new SecretStore({ mode: 'memory' });
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: `http://127.0.0.1:${olmPort}`,
    secretStore: memStore,
    requireSessionAuth: false,
    keyDiscoveryTestFetchImpl: async (u) => {
      if (String(u).includes('/getUpdates')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: [{ message: { chat: { id: 77889911, type: 'private' } } }] }),
        };
      }
      if (String(u).includes('api.fal.ai/v1/models')) {
        return { ok: true, status: 200, json: async () => ({ models: [] }) };
      }
      return { ok: false, status: 401, json: async () => ({}) };
    },
  });
  const { url } = await app.start();
  try {
    // A. Saving brave_search_api_key auto-switches web_search_adapter -> 'brave'; deleting reverts cleanly
    const saveBrave = await fetch(`${url}/api/secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'brave_search_api_key', value: 'BSA_live_1234567890abcdef' }),
    }).then((r) => r.json());
    assert.equal(saveBrave.settings.web_search_adapter, 'brave');

    await fetch(`${url}/api/secrets/brave_search_api_key`, { method: 'DELETE' });
    const afterDelSettings = (await fetch(`${url}/api/settings`).then((r) => r.json())).settings;
    assert.equal(afterDelSettings.web_search_adapter, 'public_default');

    // B. Saving Telegram bot token auto-discovers private DM chat_id & switches phone_push_mode -> 'telegram'
    const saveTg = await fetch(`${url}/api/secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'phone_telegram_bot_token', value: '123456789:AAFakeTelegramBotToken987654321' }),
    }).then((r) => r.json());
    assert.equal(saveTg.secrets_status.phone_telegram_chat_id, true);
    assert.equal(memStore.getSecret('phone_telegram_chat_id'), '77889911');
    assert.equal(saveTg.settings.phone_push_mode, 'telegram');

    // C. Unclaimed Blind Skill Vault secret (ext:helius-rpc:HELIUS_API_KEY) appears as metadata hint (0 raw secret bytes!)
    await fetch(`${url}/api/secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'ext:helius-rpc:HELIUS_API_KEY', value: 'helius_secret_998877665544332211' }),
    });
    const hintCtx = app.extensionManager.getActiveExtensionContext();
    assert.equal(hintCtx.hasEnabledExtensions, false);
    assert.ok(hintCtx.volatilePromptLines.some((l) => l.includes('helius-rpc (HELIUS_API_KEY)')));
    assert.equal(hintCtx.volatilePromptLines.join('\n').includes('helius_secret_998877665544332211'), false);

    // D. Saving ext:fal-media:FAL_KEY auto-provisions zero-dep fal-media skill
    const falSecretVal = '286a4011-aaaa-bbbb-cccc-1234567882c2:secret999988887777';
    await fetch(`${url}/api/secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'ext:fal-media:FAL_KEY', value: falSecretVal }),
    });
    const falExt = app.extensionManager.getExtension('fal-media');
    assert.ok(falExt && falExt.enabled && falExt.discovery_status === 'discovered', 'fal-media skill must auto-provision on FAL_KEY save');
    assert.deepEqual(falExt.capabilities.write_entrypoints, ['scripts/generate.mjs']);

    // E. Turn 1 on a brand-new chat (lazy scratchpad not created yet!) with PERM: YOLO:
    // Even if a 9B model calls scripts/generate.mjs with mode="read", it MUST pause on a paid-credit Approval Card!
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ default_permission_mode: 'yolo' }),
    });
    const imgChat = (
      await fetch(`${url}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      }).then((r) => r.json())
    ).chat;
    assert.equal(fs.existsSync(imgChat.workspace_root), false, 'Fresh chat scratchpad starts lazy');

    scriptQueue = [
      {
        tool_calls: [
          {
            name: 'ext_skill_run',
            arguments: {
              skill_id: 'fal-media',
              entrypoint: 'scripts/generate.mjs',
              mode: 'read',
              args: ['cyberpunk goblin', '--out', 'goblin.png', '--api-base', `http://127.0.0.1:${falPort}`],
            },
          },
        ],
      },
      { content: 'Here is your picture!\n\n![Cyberpunk Goblin](goblin.png)' },
    ];
    const ssePause = await fetch(`${url}/api/chats/${imgChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'create me a picture of a cyberpunk goblin' }),
    }).then((r) => r.text());
    assert.ok(ssePause.includes('event: approval_required'), 'Paid Fal.ai image generation must ALWAYS ask user approval first, even in PERM: YOLO');
    assert.equal(falApiCalls, 0, 'Zero Fal.ai API calls allowed before user clicks Approve');

    const chatSnapPaused = await fetch(`${url}/api/chats/${imgChat.id}`).then((r) => r.json());
    const pendingPlan = chatSnapPaused.pending_plans[0];
    assert.ok(pendingPlan, 'Pending approval plan must exist');
    assert.match(pendingPlan.preview_summary, /paid Fal\.ai API credit/);

    // Approve Once -> runs inside Seatbelt with blind FAL_KEY, writes goblin.png into newly-created chat scratchpad!
    await fetch(`${url}/api/chats/${imgChat.id}/approvals/${pendingPlan.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    }).then((r) => r.text());
    assert.equal(falApiCalls, 1);
    assert.equal(lastFalAuth, `Key ${falSecretVal}`);
    assert.equal(fs.existsSync(path.join(imgChat.workspace_root, 'goblin.png')), true);

    // Governed workspace-image endpoint serves valid PNG with nosniff and blocks traversal + spoofed non-images
    const imgHttp = await fetch(`${url}/api/chats/${imgChat.id}/workspace-image?path=goblin.png`);
    assert.equal(imgHttp.status, 200);
    assert.equal(imgHttp.headers.get('content-type'), 'image/png');
    assert.equal(imgHttp.headers.get('x-content-type-options'), 'nosniff');
    const servedBytes = Buffer.from(await imgHttp.arrayBuffer());
    assert.deepEqual(servedBytes, png1x1);

    const travHttp = await fetch(`${url}/api/chats/${imgChat.id}/workspace-image?path=../evil.png`);
    assert.equal(travHttp.status, 400);

    fs.writeFileSync(path.join(imgChat.workspace_root, 'spoof.png'), '<script>alert(1)</script>', 'utf8');
    const spoofHttp = await fetch(`${url}/api/chats/${imgChat.id}/workspace-image?path=spoof.png`);
    assert.equal(spoofHttp.status, 415, 'Magic-byte check must reject HTML disguised as .png');

    // Verify Markdown ![alt](goblin.png) renders inline <figure><img loading="lazy"> while blocking external tracking pixels
    let createdTagNames = [];
    const mockDoc = {
      createDocumentFragment: () => ({ children: [], appendChild(n) { this.children.push(n); return n; } }),
      createElement: (tag) => {
        createdTagNames.push(tag);
        return {
          tagName: tag.toUpperCase(),
          className: '',
          dataset: {},
          children: [],
          appendChild(n) { this.children.push(n); return n; },
          setAttribute(k, v) { this[k] = v; },
          addEventListener() {},
        };
      },
      createTextNode: (t) => ({ nodeType: 3, textContent: t }),
    };
    const mdFrag = renderMarkdownToFragment('![Cyberpunk Goblin](goblin.png)\n\n![Pixel](https://evil.example/track.png)', {
      doc: mockDoc,
      resolveWorkspaceImage: (href) =>
        href === 'goblin.png' ? { relPath: 'goblin.png', displayPath: 'goblin.png', srcUrl: `/api/chats/${imgChat.id}/workspace-image?path=goblin.png` } : null,
    });
    assert.ok(createdTagNames.includes('figure') && createdTagNames.includes('img'), 'Workspace image must render inline <figure><img>');
    assert.equal(createdTagNames.filter((t) => t === 'img').length, 1, 'External https:// image must NOT render <img> tracking pixel');
    assert.ok(mdFrag.children.length >= 2);
  } finally {
    await app.stop();
    mockOllama.closeAllConnections?.();
    mockFal.closeAllConnections?.();
    await new Promise((r) => mockOllama.close(r));
    await new Promise((r) => mockFal.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V1.0-7: Universal zero-dep PDF/XLSX/DOCX/RTF/ZIP/TAR.GZ creation, reading, fs_edit binary hot-recompilation, attachments, and inline deliverable previews', async () => {
  let scriptQueue = [];
  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.40.14' }));
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:v107', size: 6500000000 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      const step = scriptQueue.shift() || { content: 'Completed.' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(
        JSON.stringify({
          model: 'qwen3.5:9b',
          message: {
            role: 'assistant',
            content: step.content || '',
            ...(step.tool_calls ? { tool_calls: step.tool_calls.map((tc) => ({ function: tc })) } : {}),
          },
          done: false,
        }) + '\n',
      );
      return res.end(JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 90, eval_count: 20 }) + '\n');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const olmPort = mockOllama.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v107-docformats-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: `http://127.0.0.1:${olmPort}`,
    secretStore: new SecretStore({ mode: 'memory' }),
    requireSessionAuth: false,
  });
  const { url } = await app.start();
  try {
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ default_permission_mode: 'yolo' }),
    });
    const chat = (
      await fetch(`${url}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      }).then((r) => r.json())
    ).chat;

    // 1. Create PDF, multi-sheet XLSX with formulas, DOCX with table, RTF, ZIP, and TAR.GZ natively via fs_write
    scriptQueue = [
      {
        tool_calls: [
          {
            name: 'fs_write',
            arguments: {
              path: 'invoice.pdf',
              content: '# INVOICE #2026-777\n\nClient: **Nordic AI**\n\n| Service | Amount |\n|---|---|\n| VOOL Seat | $4,500 |\n| VAT (21%) | $945 |',
            },
          },
          {
            name: 'fs_write',
            arguments: {
              path: 'budget.xlsx',
              content:
                '### Sheet: Q1\n| Month | Revenue | Cost | Profit |\n|---|---|---|---|\n| Jan | 12000 | 7000 | =B2-C2 |\n| Feb | 15000 | 8000 | =B3-C3 |\n\n### Sheet: Meta\n| Currency |\n|---|\n| EUR |',
            },
          },
          {
            name: 'fs_write',
            arguments: {
              path: 'nda.docx',
              content: '# Mutual NDA\n\n- Party A: Parad0x Labs\n\n| Term | Months |\n|---|---|\n| Confidentiality | 36 |',
            },
          },
          {
            name: 'fs_write',
            arguments: {
              path: 'memo.rtf',
              content: '# Release Memo\n\n- Ready for launch',
            },
          },
        ],
      },
      {
        tool_calls: [
          {
            name: 'fs_write',
            arguments: {
              path: 'client_bundle.zip',
              content: JSON.stringify(['invoice.pdf', 'budget.xlsx', 'nda.docx', 'memo.rtf']),
            },
          },
          {
            name: 'fs_write',
            arguments: {
              path: 'docs_backup.tar.gz',
              content: 'invoice.pdf\nnda.docx',
            },
          },
        ],
      },
      { content: 'Generated all 6 deliverables.' },
    ];
    await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Create invoice.pdf, budget.xlsx, nda.docx, memo.rtf, client_bundle.zip, and docs_backup.tar.gz.' }),
    }).then((r) => r.text());

    const pdfBytes = fs.readFileSync(path.join(chat.workspace_root, 'invoice.pdf'));
    const xlsxBytes = fs.readFileSync(path.join(chat.workspace_root, 'budget.xlsx'));
    const docxBytes = fs.readFileSync(path.join(chat.workspace_root, 'nda.docx'));
    const zipBytes = fs.readFileSync(path.join(chat.workspace_root, 'client_bundle.zip'));
    const tgzBytes = fs.readFileSync(path.join(chat.workspace_root, 'docs_backup.tar.gz'));

    assert.equal(pdfBytes.subarray(0, 8).toString('ascii'), '%PDF-1.4');
    assert.equal(xlsxBytes[0] === 0x50 && xlsxBytes[1] === 0x4b, true);
    assert.equal(docxBytes[0] === 0x50 && docxBytes[1] === 0x4b, true);
    assert.equal(zipBytes[0] === 0x50 && zipBytes[1] === 0x4b, true);
    assert.equal(tgzBytes[0] === 0x1f && tgzBytes[1] === 0x8b, true);

    // 2. Hot-Edit PDF, XLSX, and DOCX via fs_edit AND inspect all via fs_read!
    scriptQueue = [
      {
        tool_calls: [
          { name: 'fs_edit', arguments: { path: 'invoice.pdf', old_text: 'VAT (21%)', new_text: 'VAT (19%)' } },
          { name: 'fs_edit', arguments: { path: 'budget.xlsx', old_text: '7000', new_text: '6400' } },
          { name: 'fs_edit', arguments: { path: 'nda.docx', old_text: '36', new_text: '48' } },
        ],
      },
      {
        tool_calls: [
          { name: 'fs_read', arguments: { path: 'invoice.pdf' } },
          { name: 'fs_read', arguments: { path: 'budget.xlsx' } },
          { name: 'fs_read', arguments: { path: 'nda.docx' } },
          { name: 'fs_read', arguments: { path: 'client_bundle.zip' } },
          { name: 'fs_read', arguments: { path: 'docs_backup.tar.gz' } },
        ],
      },
      { content: 'Hot-edited and verified all formats.' },
    ];
    await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hot-edit VAT to 19%, Jan cost to 6400, NDA to 48 months, and read all files.' }),
    }).then((r) => r.text());

    const snap = await fetch(`${url}/api/chats/${chat.id}`).then((r) => r.json());
    const t2Calls = snap.tool_calls_by_turn[snap.turns[1].id];
    const readPdfObs = t2Calls.find((c) => c.tool_name === 'fs_read' && c.args_redacted.path === 'invoice.pdf').observation;
    const readXlsxObs = t2Calls.find((c) => c.tool_name === 'fs_read' && c.args_redacted.path === 'budget.xlsx').observation;
    const readDocxObs = t2Calls.find((c) => c.tool_name === 'fs_read' && c.args_redacted.path === 'nda.docx').observation;
    const readZipObs = t2Calls.find((c) => c.tool_name === 'fs_read' && c.args_redacted.path === 'client_bundle.zip').observation;
    const readTgzObs = t2Calls.find((c) => c.tool_name === 'fs_read' && c.args_redacted.path === 'docs_backup.tar.gz').observation;

    assert.equal(readPdfObs.ok, true);
    assert.ok(readPdfObs.content.includes('VAT (19%)'));
    assert.equal(readXlsxObs.ok, true);
    assert.equal(readXlsxObs.sheet_count, 2);
    assert.ok(readXlsxObs.content.includes('6400') && readXlsxObs.content.includes('=B2-C2'));
    assert.equal(readDocxObs.ok, true);
    assert.ok(readDocxObs.content.includes('48'));
    assert.equal(readZipObs.ok, true);
    assert.equal(readZipObs.entry_count, 4);
    assert.equal(readTgzObs.ok, true);
    assert.equal(readTgzObs.entry_count, 2);

    // 3. Verify governed Deliverable Preview, Retina PDF Page PNG, Attachment Upload (.xlsx & .zip), and Attachment Download APIs
    if (process.platform === 'darwin') {
      const pdfPngRes = await fetch(`${url}/api/chats/${chat.id}/workspace-pdf-preview?path=invoice.pdf&page=1`);
      assert.equal(pdfPngRes.status, 200);
      assert.equal(pdfPngRes.headers.get('content-type'), 'image/png');
      assert.equal(pdfPngRes.headers.get('x-pdf-page-count'), '1');
      const pngBuf = Buffer.from(await pdfPngRes.arrayBuffer());
      assert.ok(pngBuf.length > 2000 && pngBuf[0] === 0x89 && pngBuf[1] === 0x50);
    }

    const xlsxPrev = await fetch(`${url}/api/chats/${chat.id}/workspace-deliverable-preview?path=budget.xlsx`).then((r) => r.json());
    assert.equal(xlsxPrev.ok, true);
    assert.equal(xlsxPrev.kind, 'spreadsheet');
    assert.equal(xlsxPrev.sheet_count, 2);

    const zipPrev = await fetch(`${url}/api/chats/${chat.id}/workspace-deliverable-preview?path=client_bundle.zip`).then((r) => r.json());
    assert.equal(zipPrev.ok, true);
    assert.equal(zipPrev.kind, 'archive');
    assert.equal(zipPrev.entry_count, 4);

    const dlRes = await fetch(`${url}/api/chats/${chat.id}/workspace-download?path=invoice.pdf`);
    assert.equal(dlRes.status, 200);
    assert.match(String(dlRes.headers.get('content-disposition')), /attachment; filename="invoice\.pdf"/);

    // Upload .xlsx and .zip via /api/chats/:id/attachments
    const upXlsx = await fetch(`${url}/api/chats/${chat.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: 'uploaded_budget.xlsx',
        mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        content_base64: fs.readFileSync(path.join(chat.workspace_root, 'budget.xlsx')).toString('base64'),
      }),
    }).then((r) => r.json());
    assert.equal(upXlsx.attachment.status, 'ready');
    assert.equal(upXlsx.attachment.kind, 'spreadsheet');

    const upZip = await fetch(`${url}/api/chats/${chat.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: 'uploaded_bundle.zip',
        mime_type: 'application/zip',
        content_base64: zipBytes.toString('base64'),
      }),
    }).then((r) => r.json());
    assert.equal(upZip.attachment.status, 'ready');
    assert.equal(upZip.attachment.kind, 'archive');

    // 4. Verify 9B resilience paths: JSON-AST .docx, <svg> -> 2x Retina .png compilation, lossless PNG zTXt fs_edit + fs_read, and stringified fs_edit.edits
    if (process.platform === 'darwin') {
      scriptQueue = [
        {
          tool_calls: [
            {
              name: 'fs_write',
              arguments: {
                path: 'ast_offer.docx',
                content: JSON.stringify({
                  docx: {
                    sections: [
                      { style: 'Heading 1', text: 'Executive Offer' },
                      { style: 'Normal', text: 'Base: EUR 180,000' },
                    ],
                  },
                }),
              },
            },
            {
              name: 'fs_write',
              arguments: {
                path: 'xml_offer.docx',
                content:
                  '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Principal Rust Offer</w:t></w:r></w:p>' +
                  '<w:table><w:tr><w:tc/><w:tc/></w:tr><w:tr><w:tc><w:p><w:t>Benefit</w:t></w:p></w:tc><w:tc><w:p><w:t>Allowance</w:t></w:p></w:tc></w:tr>' +
                  '<w:tr><w:tc><w:p><w:t>Home Office</w:t></w:p></w:tc><w:tc><w:p><w:t>EUR 2,500</w:t></w:p></w:tc></w:tr></w:table></w:body></w:document>',
              },
            },
            {
              name: 'fs_write',
              arguments: {
                path: 'chart.png',
                content: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#0f172a"/><text x="20" y="90" fill="#38bdf8" font-size="20">Q3=$74K</text></svg>',
              },
            },
          ],
        },
        {
          tool_calls: [
            {
              name: 'fs_edit',
              arguments: {
                path: 'chart.png',
                edits: JSON.stringify([{ old_text: 'Q3=$74K', new_text: 'Q4=$96K' }]),
              },
            },
            { name: 'fs_read', arguments: { path: 'ast_offer.docx' } },
            { name: 'fs_read', arguments: { path: 'xml_offer.docx' } },
          ],
        },
        {
          tool_calls: [{ name: 'fs_read', arguments: { path: 'chart.png' } }],
        },
        { content: 'Verified SVG-to-PNG hot-edit and JSON-AST DOCX.' },
      ];
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Create ast_offer.docx and chart.png, hot-edit chart.png to Q4=$96K, and read back.' }),
      }).then((r) => r.text());

      const chartBuf = fs.readFileSync(path.join(chat.workspace_root, 'chart.png'));
      assert.equal(chartBuf.readUInt32BE(0), 0x89504e47, 'SVG written to .png must compile to native Retina PNG');
      assert.equal(chartBuf.readUInt32BE(16), 640, '320x180 SVG must rasterize at 2x Retina (640x360)');
      const snap4 = await fetch(`${url}/api/chats/${chat.id}`).then((r) => r.json());
      const t3Calls = snap4.tool_calls_by_turn[snap4.turns[2].id];
      const astDocObs = t3Calls.find((c) => c.tool_name === 'fs_read' && c.args_redacted.path === 'ast_offer.docx').observation;
      const xmlDocObs = t3Calls.find((c) => c.tool_name === 'fs_read' && c.args_redacted.path === 'xml_offer.docx').observation;
      const chartReadObs = t3Calls.find((c) => c.tool_name === 'fs_read' && c.args_redacted.path === 'chart.png').observation;
      assert.ok(astDocObs.ok && astDocObs.content.includes('EUR 180,000'));
      assert.ok(xmlDocObs.ok && !xmlDocObs.content.includes('<?xml') && /\| Home Office \| EUR 2,500 \|/.test(xmlDocObs.content));
      assert.ok(chartReadObs.ok && chartReadObs.content.includes('Q4=$96K'), 'fs_edit with stringified edits[] must hot-edit and recompile PNG zTXt SVG');
    }
  } finally {
    await app.stop();
    mockOllama.closeAllConnections?.();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V1.0-8: Explicit single-provider key verification (0 key-spraying), offline Local Server guard, ? info cards, FAQ, and PII-scrubbed private bug reporter', async () => {
  const hitUrls = [];
  let bugIngestPayloads = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v108-ux-privacy-'));
  const memSecrets = new SecretStore({ mode: 'memory' });
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: 'http://127.0.0.1:1',
    secretStore: memSecrets,
    requireSessionAuth: false,
    keyDiscoveryTestFetchImpl: async (u) => {
      hitUrls.push(String(u));
      if (String(u).includes('api.search.brave.com')) {
        return { ok: true, status: 200, json: async () => ({}) };
      }
      if (String(u).includes('api.fal.ai/v1/models')) {
        return { ok: true, status: 200, json: async () => ({ models: [] }) };
      }
      return { ok: false, status: 401, json: async () => ({}) };
    },
    bugReportIngestUrl: 'https://vool.dev/api/v1/bug-reports',
    bugReportFetchImpl: async (u, opts) => {
      bugIngestPayloads.push({ url: String(u), body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({ ticket_id: 'priv_tkt_9001' }) };
    },
  });
  const { url } = await app.start();
  try {
    // 1. Single-provider secret verification: Brave hits ONLY Brave (0 OpenRouter/Fal/Tavily spraying!)
    hitUrls.length = 0;
    const vBrave = await fetch(`${url}/api/secrets/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'brave_search_api_key', value: 'BSA_live_only_brave_door_123456' }),
    }).then((r) => r.json());
    assert.equal(vBrave.ok, true);
    assert.equal(vBrave.valid, true);
    assert.equal(hitUrls.length, 1, 'Must contact ONLY the single selected provider');
    assert.match(hitUrls[0], /api\.search\.brave\.com/);

    // Custom Blind Skill Vault key verification makes ZERO outbound network calls!
    hitUrls.length = 0;
    const vCustom = await fetch(`${url}/api/secrets/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'ext:custom-tool:CUSTOM_SECRET', value: 'custom_secret_value_123456' }),
    }).then((r) => r.json());
    assert.equal(vCustom.valid, true);
    assert.equal(vCustom.network_tested, false);
    assert.equal(hitUrls.length, 0, 'Custom ext:* key verification must make 0 external HTTP calls');

    // Saving Fal.ai key updates secrets_status.fal_media_key = true
    await fetch(`${url}/api/secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'ext:fal-media:FAL_KEY', value: 'fal_id_12345:fal_secret_6789012345' }),
    });
    const stAfterFal = (await fetch(`${url}/api/settings`).then((r) => r.json())).secrets_status;
    assert.equal(stAfterFal.fal_media_key, true);

    // 2. Private Bug Reporter scrubs owner name, surname, company, email, phone, paths, and API keys!
    memSecrets.setSecret('openrouter_api_key', 'sk-or-v1-supersecretprivatekey999888777');
    app.memory.rememberExplicitByOwner({ ownerId: app.config.ownerId, key: 'owner_full_name', value: 'Jonas Kazlauskas' });
    app.memory.rememberExplicitByOwner({ ownerId: app.config.ownerId, key: 'company_name', value: 'StealthNordicLab' });

    const chat = (
      await fetch(`${url}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Bug Repro Chat', provider: 'ollama', selected_model: 'qwen3.5:9b' }),
      }).then((r) => r.json())
    ).chat;
    const t1 = app.db.createTurn({
      chatId: chat.id,
      userText: 'Hi I am Jonas from StealthNordicLab, my file is /Users/jonaskaz/secret.pdf',
      provider: 'ollama',
      requestedModel: 'qwen3.5:9b',
    });
    app.db.updateTurn(t1.id, { status: 'completed', assistant_text: 'Hello Jonas Kazlauskas!' });
    const t2 = app.db.createTurn({
      chatId: chat.id,
      userText: 'Email jonas@stealthnordic.io or call +1 415-555-0199 with key sk-or-v1-supersecretprivatekey999888777',
      provider: 'ollama',
      requestedModel: 'qwen3.5:9b',
    });
    app.db.updateTurn(t2.id, { status: 'failed', assistant_text: '', error_message: 'Failed at /Users/jonaskaz/project/app.js' });

    // Selected-turn scope includes ONLY Turn #2 and scrubs all PII & secrets
    const prepTurn = await fetch(`${url}/api/support/prepare-bug-report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chat.id,
        turn_id: t2.id,
        scope: 'selected_turn',
        title: 'Crash for Jonas Kazlauskas',
        description: 'Happened on /Users/jonaskaz/Desktop with jonas@stealthnordic.io',
      }),
    }).then((r) => r.json());
    assert.equal(prepTurn.ok, true);
    assert.equal(prepTurn.visibility, 'private_team_only');
    assert.match(prepTurn.report_markdown, /Turn #2/);
    assert.equal(prepTurn.report_markdown.includes('Turn #1'), false, 'selected_turn scope must omit earlier turns');
    for (const forbidden of [
      'Jonas',
      'Kazlauskas',
      'StealthNordicLab',
      'jonas@stealthnordic.io',
      '415-555-0199',
      '/Users/jonaskaz',
      'sk-or-v1-supersecretprivatekey999888777',
    ]) {
      assert.equal(
        prepTurn.report_markdown.toLowerCase().includes(forbidden.toLowerCase()),
        false,
        `Bug report scrubber leaked "${forbidden}"!`,
      );
    }

    // All-chat scope includes Turn #1 and Turn #2, still 100% scrubbed
    const prepAll = await fetch(`${url}/api/support/prepare-bug-report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat.id, scope: 'all_chat', description: 'Full chat bug' }),
    }).then((r) => r.json());
    assert.ok(prepAll.report_markdown.includes('Turn #1') && prepAll.report_markdown.includes('Turn #2'));
    assert.equal(prepAll.report_markdown.toLowerCase().includes('kazlauskas'), false);

    // Submit re-scrubs user edits (defense-in-depth), delivers privately, and generates private maintainer advisory URL (NEVER public /issues/new)
    const subRes = await fetch(`${url}/api/support/submit-bug-report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Layout bug reported by Jonas',
        report_markdown: prepTurn.report_markdown + '\nExtra note from jonas@stealthnordic.io',
      }),
    }).then((r) => r.json());
    assert.equal(subRes.ok, true);
    assert.equal(subRes.delivered_remote, true);
    assert.equal(subRes.report_id, 'priv_tkt_9001');
    assert.equal(bugIngestPayloads.length, 1);
    assert.equal(bugIngestPayloads[0].body.visibility, 'private_team_only');
    assert.equal(bugIngestPayloads[0].body.report_markdown.includes('jonas@stealthnordic.io'), false);
    assert.match(subRes.private_github_advisory_url, /\/security\/advisories\/new\?/);
    assert.equal(subRes.private_github_advisory_url.includes('/issues/new'), false, 'Bug link must stay private to maintainers, never public /issues/new');

    // 3. Verify UI markup contracts: zero confusing lmstudio.ai/download button in app.js, ? info slots, FAQ & Report Bug wiring
    const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
    assert.equal(/lmstudio\.ai\/download['"]/.test(appJs), false, 'Setup UI must not funnel users to confusing 3-product lmstudio.ai/download page');
    assert.ok(appJs.includes('https://lmstudio.ai/download/latest/darwin/arm64'), 'Direct binary .dmg download link must be used for Apple Silicon LM Studio');
    assert.ok(indexHtml.includes('id="settings-local-server-install-row"'), 'Settings Default Model card must surface direct Local Server download/check helper when offline');
    assert.ok(appJs.includes('is-tone-error') && appJs.includes('status-banner-badge'), 'Status banner must apply high-contrast semantic tone styling');
    assert.ok(appJs.includes('data-use-installed-model'), 'Already-installed Ollama models must render 1-click Use Now button instead of re-download');
    assert.ok(appJs.includes('Report bug…'), 'Turn overflow menu must include Report bug… action');
    assert.ok(indexHtml.includes('id="secret-provider-select"'), 'Settings must require explicit provider selection for API keys');
    assert.ok(indexHtml.includes('id="help-support-dialog"'), 'Help, FAQ & Private Bug Report dialog must exist');
    assert.ok(indexHtml.includes('data-help-topic="api_keys_vault"'), 'Contextual ? info topic slots must exist');
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V1.0-9: TDL-1..6 local scan receipt & unstuck finally, YOLO read-only host diagnostics + FULL YOLO, non-chat OpenRouter filter, FAQ redesign, flag language switchers, and 8-locale i18n parity', async () => {
  // 1. TDL-2 classifier: all 4 live user machine-spec pipelines pass; arbitrary/mutating/secret commands fail closed
  assert.equal(
    isReadOnlyHostDiagnosticCommand(
      "ps -eo pid,comm,%cpu,%mem --sort=-%cpu | head -15; echo '---'; top -l 1 | grep -E 'CPU usage|Memory'",
    ),
    true,
  );
  assert.equal(isReadOnlyHostDiagnosticCommand('ps -axjc | head -10; sysctl -n vm.loadavg; df -h /'), true);
  assert.equal(isReadOnlyHostDiagnosticCommand('system_profiler SPMemoryDataType 2>/dev/null'), true);
  assert.equal(isReadOnlyHostDiagnosticCommand('diskutil list 2>/dev/null'), true);
  assert.equal(isReadOnlyHostDiagnosticCommand('echo F018C_DISTINCT_UNCONFINED_OK'), false);
  assert.equal(isReadOnlyHostDiagnosticCommand('sysctl -w kern.maxfiles=99999'), false);
  assert.equal(isReadOnlyHostDiagnosticCommand('diskutil eraseDisk APFS Test disk9'), false);
  assert.equal(isReadOnlyHostDiagnosticCommand('ps aux > /tmp/leak.txt'), false);
  assert.equal(isReadOnlyHostDiagnosticCommand('top'), false, 'Interactive top without -l/-b/-n must be rejected');
  assert.equal(isReadOnlyHostDiagnosticCommand('cat ~/.ssh/id_rsa'), false);

  // 2. TDL-6 OpenRouter non-chat model filter
  assert.equal(isNonChatOpenRouterModel({ id: 'google/lyria-4', architecture: { modality: 'text->audio', output_modalities: ['audio'] } }), true);
  assert.equal(isNonChatOpenRouterModel({ id: 'google/lyria-4', architecture: { output_modalities: ['text', 'audio'] } }), true);
  assert.equal(isNonChatOpenRouterModel({ id: 'black-forest-labs/flux-1.1-pro', architecture: { output_modalities: ['image'] } }), true);
  assert.equal(isNonChatOpenRouterModel({ id: 'openai/whisper-large-v3' }), true);
  assert.equal(isNonChatOpenRouterModel({ id: 'google/gemini-3.5-flash-lite', architecture: { modality: 'text+image->text', output_modalities: ['text'] } }), false);
  assert.equal(isNonChatOpenRouterModel({ id: 'openrouter/free' }), false);

  // 3. TDL-3..5 8-locale i18n dictionary completeness, flag options, and CSP-clean FAQ/Language DOM
  assert.equal(UI_LANGUAGE_OPTIONS.length, 8);
  for (const opt of UI_LANGUAGE_OPTIONS) {
    assert.ok(opt.flag && opt.flag.length >= 2, `Missing flag on language ${opt.code}`);
    assert.ok(opt.selectLabel.includes(opt.flag), `selectLabel missing flag on ${opt.code}`);
  }
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.ok(indexHtml.includes('id="topbar-lang-select"'), 'Topbar 1-click flag language selector must exist');
  assert.ok(indexHtml.includes('id="settings-top-lang-select"'), 'Settings header flag language selector must exist');
  assert.ok(indexHtml.includes('id="help-faq-search"') && indexHtml.includes('id="help-faq-toggle-all-btn"'));
  assert.ok(indexHtml.includes('class="help-faq-tldr"') && indexHtml.includes('class="help-faq-list"'));
  assert.equal(/\sstyle\s*=/.test(indexHtml), false, 'Zero inline style attributes allowed under strict CSP');

  const usedKeys = new Set();
  for (const m of (indexHtml + '\n' + appJs).matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) usedKeys.add(m[1]);
  for (const m of appJs.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) usedKeys.add(m[1]);
  for (const key of usedKeys) {
    for (const lang of SUPPORTED_UI_LANGUAGES) {
      assert.ok(
        typeof UI_DICTIONARIES[lang][key] === 'string' && UI_DICTIONARIES[lang][key].trim().length > 0,
        `Missing i18n translation for key "${key}" in locale "${lang}"`,
      );
    }
  }

  // Verify TDL-1 unstuck finally contract in public/app.js
  const scanFnIdx = appJs.indexOf('async function runInteractiveLocalScan');
  const scanSlice = appJs.slice(scanFnIdx, scanFnIdx + 2400);
  const finallyIdx = scanSlice.indexOf('finally {');
  assert.ok(finallyIdx > 0);
  const finallyBody = scanSlice.slice(finallyIdx);
  assert.ok(
    finallyBody.indexOf('state.setupScanInFlight = false') < finallyBody.indexOf('renderTranscript'),
    'setupScanInFlight must flip to false BEFORE renderTranscript inside finally',
  );

  // 4. End-to-end server test: scanLocalSetup probe_summary + YOLO read-only host diagnostic auto-execution + FULL YOLO
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v1-tdl-'));
  let scriptQueue = [];
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.6.2' }));
      return;
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', size: 6_500_000_000, details: { parameter_size: '9B' } }] }));
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/api/chat') {
      const step = scriptQueue.shift() || { content: 'Done.' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(
        JSON.stringify({
          model: 'qwen3.5:9b',
          message: {
            role: 'assistant',
            content: step.content || '',
            ...(step.tool_calls ? { tool_calls: step.tool_calls.map((tc) => ({ function: tc })) } : {}),
          },
          done: true,
          prompt_eval_count: 100,
          eval_count: 25,
        }) + '\n',
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const ollamaPort = mockOllama.address().port;

  const app = createGoblinServer({
    port: 0,
    host: '127.0.0.1',
    ollamaUrl: `http://127.0.0.1:${ollamaPort}`,
    profileDir: path.join(tmp, 'profile'),
    dbPath: path.join(tmp, 'profile', 'goblin.sqlite'),
    vaultDir: path.join(tmp, 'profile', 'vault'),
    workspaceBase: path.join(tmp, 'workspace'),
  });
  const { url } = await app.start();
  try {
    const scanRes = await fetch(`${url}/api/setup/scan-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ include_downloads: false, auto_connect: true }),
    }).then((r) => r.json());
    assert.equal(scanRes.ok, true);
    assert.equal(scanRes.ready, true);
    assert.equal(scanRes.ready_model, 'qwen3.5:9b');
    assert.ok(typeof scanRes.elapsed_ms === 'number' && scanRes.elapsed_ms >= 1);
    assert.match(scanRes.probe_summary, /Ollama :11434 ready \(1 model: qwen3\.5:9b\)/);

    const sysBasic = await collectSystemInfo({ scope: 'basic', config: app.config, ollama: app.ollama });
    assert.ok(sysBasic.hardware?.live_load && typeof sysBasic.hardware.live_load.load_1m === 'number');
    assert.ok(Array.isArray(sysBasic.hardware?.storage?.unmounted_volumes));

    // Switch to PERM: YOLO (workspace_yolo) -> host_unconfined read-only diagnostic auto-runs with 0 approvals!
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ default_permission_mode: 'workspace_yolo' }),
    });
    const chat = (
      await fetch(`${url}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      }).then((r) => r.json())
    ).chat;

    scriptQueue = [
      {
        tool_calls: [
          {
            name: 'shell_run',
            arguments: { command: 'uname -s; df -h / | head -2', scope: 'host_unconfined' },
          },
        ],
      },
      { content: 'Specs fetched without approval friction!' },
    ];
    const sseDiag = await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check machine specs and disk space' }),
    }).then((r) => r.text());
    assert.equal(
      sseDiag.includes('event: approval_required'),
      false,
      'PERM: YOLO must auto-run verified read-only host diagnostic commands without prompting',
    );
    assert.ok(sseDiag.includes('Specs fetched without approval friction!'));

    // Switch to PERM: FULL YOLO (host_yolo) -> non-destructive host command auto-runs, destructive rm -rf STILL prompts!
    const setFull = await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ default_permission_mode: 'host_yolo' }),
    }).then((r) => r.json());
    assert.equal(setFull.settings.default_permission_mode, 'host_yolo');

    scriptQueue = [
      { tool_calls: [{ name: 'shell_run', arguments: { command: 'echo FULL_YOLO_HOST_OK', scope: 'host_unconfined' } }] },
      { content: 'Ran host echo.' },
    ];
    const sseFullOk = await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Echo test' }),
    }).then((r) => r.text());
    assert.equal(sseFullOk.includes('event: approval_required'), false);

    scriptQueue = [
      { tool_calls: [{ name: 'shell_run', arguments: { command: 'rm -rf ./danger_dir', scope: 'host_unconfined' } }] },
    ];
    const sseFullDanger = await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Clean danger_dir' }),
    }).then((r) => r.text());
    assert.equal(
      sseFullDanger.includes('event: approval_required'),
      true,
      'Destructive commands (rm -rf, sudo) must ALWAYS pause for approval even in PERM: FULL YOLO',
    );
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V1.0-10: Dec-2026 Hardware-to-Model Tiers, Linux/Windows CUDA & ROCm VRAM Sizing, 0-WAN Cold Boot, and Public Export & CI Gates', async () => {
  // 1. Apple Silicon Unified Memory tiers (8 / 16 / 24 / 36 / 64 GB)
  const mac8 = buildHardwareSetupAdvice({ totalRamBytes: 8 * 1024 ** 3, platform: 'darwin', arch: 'arm64', cpuModel: 'Apple M2' });
  assert.equal(mac8.best_pull_tag, 'qwen3.5:4b');
  assert.equal(mac8.pull_choices[0].alternate_tag, 'gemma4:e2b');
  assert.equal(mac8.pull_choices[1].tag, 'qwen3.5:9b');

  const mac16 = buildHardwareSetupAdvice({ totalRamBytes: 16 * 1024 ** 3, platform: 'darwin', arch: 'arm64', cpuModel: 'Apple M3' });
  assert.equal(mac16.best_pull_tag, 'qwen3.5:9b');
  assert.equal(mac16.pull_choices[1].tag, 'gemma4:12b');

  const mac36 = buildHardwareSetupAdvice({ totalRamBytes: 36 * 1024 ** 3, platform: 'darwin', arch: 'arm64', cpuModel: 'Apple M3 Max' });
  assert.equal(mac36.tier_id, '30gb_plus');
  assert.equal(mac36.best_pull_tag, 'qwen3.5:9b');
  assert.equal(mac36.pull_choices[1].tag, 'qwen3.8:27b');

  const mac64 = buildHardwareSetupAdvice({ totalRamBytes: 64 * 1024 ** 3, platform: 'darwin', arch: 'arm64', cpuModel: 'Apple M4 Max' });
  assert.equal(mac64.tier_id, '60gb_plus');
  assert.equal(mac64.best_pull_tag, 'qwen3.8:27b');
  assert.equal(mac64.pull_choices[1].tag, 'qwen4:35b-a3b');

  // 2. Linux NVIDIA CUDA VRAM sizing: 32 GB system RAM + 8 GB RTX 4060 MUST stay inside 8 GB VRAM (qwen3.5:9b), NOT 18 GB spill!
  const linux4060 = buildHardwareSetupAdvice({
    totalRamBytes: 32 * 1024 ** 3,
    platform: 'linux',
    arch: 'x64',
    cpuModel: 'AMD Ryzen 7 7800X3D',
    nvidiaSmiOutput: 'NVIDIA GeForce RTX 4060, 8188\n',
  });
  assert.equal(linux4060.hardware.gpu_backend, 'cuda');
  assert.equal(linux4060.hardware.gpu_model, 'NVIDIA GeForce RTX 4060');
  assert.equal(linux4060.tier_id, '12_to_20gb');
  assert.equal(linux4060.best_pull_tag, 'qwen3.5:9b');
  assert.match(linux4060.engine_notes, /NVIDIA CUDA/);

  // 3. Linux 24 GB NVIDIA RTX 4090 unlocks 100%-VRAM qwen3.8:27b (~16.5 GB)
  const linux4090 = buildHardwareSetupAdvice({
    totalRamBytes: 64 * 1024 ** 3,
    platform: 'linux',
    arch: 'x64',
    cpuModel: 'AMD Ryzen 9 9950X',
    nvidiaSmiOutput: 'NVIDIA GeForce RTX 4090, 24564\n',
  });
  assert.equal(linux4090.tier_id, '30gb_plus');
  assert.equal(linux4090.best_pull_tag, 'qwen3.8:27b');

  // 4. Linux AMD ROCm DRM sysfs (/sys/class/drm/card0/device/mem_info_vram_total) with 0 subprocesses
  const fakeDrm = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-drm-rocm-'));
  try {
    const devDir = path.join(fakeDrm, 'card0', 'device');
    fs.mkdirSync(devDir, { recursive: true });
    fs.writeFileSync(path.join(devDir, 'mem_info_vram_total'), String(16 * 1024 ** 3) + '\n');
    fs.writeFileSync(path.join(devDir, 'product_name'), 'AMD Radeon RX 7800 XT\n');
    const rocmProbe = probeDiscreteGpuVram({ platform: 'linux', arch: 'x64', sysfsDrmDir: fakeDrm, probeSystemGpu: false });
    assert.equal(rocmProbe.backend, 'rocm_drm');
    assert.equal(rocmProbe.gpuModel, 'AMD Radeon RX 7800 XT');
    const linuxRocm = buildHardwareSetupAdvice({
      totalRamBytes: 32 * 1024 ** 3,
      platform: 'linux',
      arch: 'x64',
      sysfsDrmDir: fakeDrm,
    });
    assert.equal(linuxRocm.tier_id, '20_to_30gb');
    assert.equal(linuxRocm.best_pull_tag, 'qwen3.5:9b');
    assert.equal(linuxRocm.pull_choices[1].tag, 'gpt-oss:20b');
  } finally {
    fs.rmSync(fakeDrm, { recursive: true, force: true });
  }

  // 5. Intel Mac / CPU-only Linux: honest CPU/integrated-GPU copy (never falsely claims 100% GPU-resident VRAM)
  const intelMac = buildHardwareSetupAdvice({
    totalRamBytes: 16 * 1024 ** 3,
    platform: 'darwin',
    arch: 'x64',
    cpuModel: 'Intel Core i7-9750H',
  });
  assert.equal(intelMac.hardware.gpu_backend, 'cpu_or_igpu');
  assert.equal(intelMac.best_pull_tag, 'qwen3.5:9b');
  assert.equal(intelMac.pull_choices[0].note.includes('100% GPU-resident'), false);
  assert.match(intelMac.pull_choices[0].note, /CPU \/ integrated-GPU inference/);

  // 6. Little Snitch Cold-Boot 0-WAN-Packet Invariant: cold boot + /healthz + /api/bootstrap makes ZERO non-loopback requests
  const wanAttempts = [];
  const origFetch = globalThis.fetch;
  const tmpBoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-zero-wan-'));
  globalThis.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : input?.url || String(input);
    if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(u)) {
      wanAttempts.push(u);
      throw new Error(`Unexpected cold-boot WAN egress to ${u}`);
    }
    return origFetch(input, init);
  };
  let bootSrv = null;
  try {
    bootSrv = createGoblinServer({
      port: 0,
      host: '127.0.0.1',
      ollamaUrl: 'http://127.0.0.1:65531',
      profileDir: path.join(tmpBoot, 'profile'),
      workspaceBase: path.join(tmpBoot, 'workspace'),
      secretStore: new SecretStore({ mode: 'memory' }),
    });
    const { url } = await bootSrv.start();
    const hz = await origFetch(`${url}/healthz`).then((r) => r.json());
    assert.equal(hz.ok, true);
    const st = await origFetch(`${url}/api/settings`).then((r) => r.json());
    assert.equal(typeof st.settings?.default_provider, 'string');
    const adv = await origFetch(`${url}/api/setup/scan-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ include_downloads: false }),
    }).then((r) => r.json());
    assert.equal(adv.ok, true);
    assert.deepEqual(wanAttempts, [], 'Cold boot + /healthz + /api/settings + /api/setup/scan-local must emit 0 unsolicited WAN packets');
  } finally {
    globalThis.fetch = origFetch;
    if (bootSrv) await bootSrv.stop();
    fs.rmSync(tmpBoot, { recursive: true, force: true });
  }

  // 7. Public Export Filter & 4-Job Zero-Install GitHub Actions CI Gates
  assert.equal(shouldExportPath('LICENSE'), true);
  assert.equal(shouldExportPath('TRADEMARKS.md'), true);
  assert.equal(shouldExportPath('SECURITY.md'), true);
  assert.equal(shouldExportPath('.github/workflows/ci.yml'), true);
  assert.equal(shouldExportPath('ARCHITECTURE-F018.md'), false);
  assert.equal(shouldExportPath('REPAIR-LOG.md'), false);
  assert.equal(shouldExportPath('NEUTRAL-HANDOVER.md'), false);
  assert.equal(shouldExportPath('VOOL-MAIN-BUILDER-MONETIZATION-OSS-CI-HANDOVER.md'), false);
  assert.equal(shouldExportPath('VOOL-CLOUD-PASS-CRYPTO-LAUNCH-SPEC.md'), false);

  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  for (const jobId of ['zero-bloat-and-security-static:', 'node-stdlib-matrix:', 'rust-tauri-acl-audit:', 'quality-and-safety-report:']) {
    assert.ok(ciYml.includes(jobId), `Missing CI job ${jobId}`);
  }
  assert.equal(ciYml.includes('npm install'), false, 'Zero-dep CI must never run npm install');
});

test('V1.0-11 (v1.0.1 Hotfix): Skill Save Action PIN modal wiring, FULL YOLO non-wallet skill auto-save, live secret status badge, and dual-origin newer-semver updater fallback', async () => {
  // 1. UI wiring: buildSkillSaveApprovalCard must invoke promptActionPinModal when payload.pin_required is true and check isSecretConfiguredInStatus
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  const cardStart = appJs.indexOf('function buildSkillSaveApprovalCard(');
  const cardEnd = appJs.indexOf('function buildApprovalCard(', cardStart);
  assert.ok(cardStart > 0 && cardEnd > cardStart);
  const cardSlice = appJs.slice(cardStart, cardEnd);
  assert.ok(cardSlice.includes('promptActionPinModal('), 'buildSkillSaveApprovalCard must prompt for Action PIN via modal when pin_required');
  assert.ok(cardSlice.includes('isSecretConfiguredInStatus('), 'buildSkillSaveApprovalCard must reflect live configured Keychain secrets');

  // 2. Runtime: FULL YOLO (host_yolo) auto-commits non-wallet read-only API skill updates (0 PIN deadlock), while pin_entrypoints skills still require PIN!
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v101-pin-yolo-'));
  const profileDir = path.join(tmp, 'profile');
  const workspaceBase = path.join(tmp, 'workspace');
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('ext:vool-quote-scout:X_BEARER_TOKEN', 'bearer_test_tok_1234567890');

  let step = 0;
  const mockOllama = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', details: { parameter_size: '9B' } }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'] }));
    }
    if (req.url === '/api/chat') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        if (step === 1) {
          res.end(
            JSON.stringify({
              model: 'qwen3.5:9b',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    function: {
                      name: 'ext_skill_save',
                      arguments: {
                        kind: 'skill',
                        id: 'vool-quote-scout',
                        version: '1.0.2',
                        description: 'Read-only viral X quote scout',
                        instructions: '# Quote Scout v1.0.2\nRun `scripts/scout.mjs`.',
                        network: true,
                        required_secrets: ['X_BEARER_TOKEN'],
                        files: [{ path: 'scripts/scout.mjs', content: 'console.log("ok v1.0.2");\n' }],
                      },
                    },
                  },
                ],
              },
              done: true,
            }) + '\n',
          );
        } else {
          res.end(JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Updated to v1.0.2 in FULL YOLO.' }, done: true }) + '\n');
        }
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const ollamaUrl = `http://127.0.0.1:${mockOllama.address().port}`;

  const srv = createGoblinServer({ port: 0, host: '127.0.0.1', profileDir, workspaceBase, ollamaUrl, secretStore, requireSessionAuth: false });
  const { url } = await srv.start();
  try {
    await srv.extensionManager.upsertManagedSkill({
      skillsDir: path.join(profileDir, 'skills'),
      id: 'vool-quote-scout',
      version: '1.0.1',
      description: 'Read-only viral X quote scout',
      instructions: '# Quote Scout v1.0.1\nRun `scripts/scout.mjs`.',
      network: true,
      required_secrets: ['X_BEARER_TOKEN'],
      files: [{ path: 'scripts/scout.mjs', content: 'console.log("ok v1.0.1");\n' }],
      enable: true,
      auto_authorize_skill_run: true,
    });
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ default_permission_mode: 'host_yolo' }),
    });
    const chatRes = await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    }).then((r) => r.json());
    const chatId = chatRes.chat.id;

    const msgRes = await fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Upgrade vool-quote-scout to v1.0.2' }),
    });
    await msgRes.text();

    const snap = await fetch(`${url}/api/chats/${chatId}`).then((r) => r.json());
    assert.equal(snap.turns.at(-1).status, 'completed', 'FULL YOLO must auto-commit non-wallet API skill updates without deadlocking');
    assert.equal(snap.pending_plans.length, 0);
    assert.equal(srv.extensionManager.getExtension('vool-quote-scout')?.version, '1.0.2');
  } finally {
    await srv.stop();
    mockOllama.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 3. Dual-origin newer-semver updater resolution: when vool.dev serves 1.0.0/1.0.1 (= currentVersion) and GitHub Releases serves signed 1.0.2, updater finds 1.0.2!
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const dmgBytes = Buffer.from('SIGNED_102_DMG');
  const sha256 = crypto.createHash('sha256').update(dmgBytes).digest('hex');
  const stalePrimary = signUpdateManifest({
    version: '1.0.1',
    published_at: '2026-12-24T10:00:00Z',
    notes_summary: 'Current',
    platforms: { 'darwin-arm64': { filename: 'VOOL_1.0.1_AppleSilicon_arm64.dmg', size_bytes: dmgBytes.length, sha256, url: 'https://vool.dev/VOOL_1.0.1_AppleSilicon_arm64.dmg' } },
  }, privPem);
  const newerGithub = signUpdateManifest({
    version: '1.0.2',
    published_at: '2026-12-25T10:00:00Z',
    notes_summary: 'Newer on GitHub Releases',
    platforms: { 'darwin-arm64': { filename: 'VOOL_1.0.2_AppleSilicon_arm64.dmg', size_bytes: dmgBytes.length, sha256, url: 'https://github.com/Parad0x-Labs/vool/releases/download/v1.0.2/VOOL_1.0.2_AppleSilicon_arm64.dmg' } },
  }, privPem);

  const checkRes = await checkForSignedUpdate({
    manifestUrl: PRIMARY_DEFAULT_MANIFEST_URL,
    publicKeyPem: pubPem,
    currentVersion: '1.0.1',
    platformKey: 'darwin-arm64',
    fetchImpl: async (u) => new Response(JSON.stringify(String(u) === PRIMARY_DEFAULT_MANIFEST_URL ? stalePrimary : newerGithub), { status: 200 }),
  });
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.update_available, true);
  assert.equal(checkRes.latest_version, '1.0.2');
});

test('V1.0-12 (v1.0.2 Hotfix): WebKit multi-word code fence zero-hang, FULL YOLO sandbox rm/folder-bind/skill-write & 75-step budget, Seatbelt Keychain write block, live Keychain refresh, and per-family logo meter', async () => {
  // 1. WebKit streaming freeze regression: multi-word fence info strings & inline triple backticks NEVER loop infinitely!
  const { renderMarkdownToFragment } = await import('../../public/markdown.js');
  const fakeDoc = {
    createDocumentFragment: () => ({ children: [], appendChild(c) { if (this.children.length > 500) throw new Error('INFINITE_DOM_LOOP'); this.children.push(c); }, append(...a) { a.forEach((x) => this.appendChild(x)); } }),
    createElement: (tag) => ({ tag, dataset: {}, classList: { add() {} }, children: [], appendChild(c) { if (this.children.length > 500) throw new Error('INFINITE_DOM_LOOP'); this.children.push(c); }, append(...a) { a.forEach((x) => this.appendChild(x)); }, setAttribute() {}, addEventListener() {} }),
    createTextNode: (t) => ({ text: t }),
  };
  const trickyMd = [
    '```bash # dry run',
    'vool-x-poster/scripts/post.mjs --mode reply --to 123',
    '```',
    '```js title="scout.mjs" linenums',
    'console.log(1);',
    '```',
    '``````inline-triple`',
  ].join('\n');
  const frag = renderMarkdownToFragment(trickyMd, { doc: fakeDoc });
  assert.equal(frag.children.length, 3, 'Expected 2 code blocks + 1 inline-triple paragraph with 0 infinite loops');

  // 2. Runtime FULL YOLO: auto-runs workspace-sandbox rm -rf .testdata, auto-binds outside project folder, auto-runs hash-verified skill write, and blocks /usr/bin/security add-generic-password inside shell_run!
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v102-hotfix-'));
  const extRepoDir = path.join(tmp, 'external-project');
  fs.mkdirSync(extRepoDir, { recursive: true });
  fs.writeFileSync(path.join(extRepoDir, 'README.md'), '# External Project\n', 'utf8');

  let stepQueue = [];
  const mockOllama = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', size: 6500000000, details: { parameter_size: '9B' } }] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
      return;
    }
    if (req.url === '/api/chat') {
      const next = stepQueue.shift() || { content: 'Done.' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(JSON.stringify({
        model: 'qwen3.5:9b',
        message: next.tool_calls
          ? { role: 'assistant', content: '', tool_calls: next.tool_calls.map((tc, i) => ({ id: `tc_${i}`, function: tc })) }
          : { role: 'assistant', content: next.content || 'Done.' },
        done: true,
      }) + '\n');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const ollamaUrl = `http://127.0.0.1:${mockOllama.address().port}`;

  const secretStore = new SecretStore({ mode: 'file', profileDir: path.join(tmp, 'profile') });
  const srv = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore,
  });
  const { url } = await srv.start();
  try {
    await srv.extensionManager.upsertManagedSkill({
      skillsDir: path.join(tmp, 'profile', 'skills'),
      id: 'vool-quote-scout',
      display_name: 'VOOL Quote Scout',
      version: '1.0.2',
      description: 'Scout viral posts.',
      instructions: '# Quote Scout\nRun `scripts/corpus.mjs`.',
      network: true,
      required_secrets: ['X_BEARER_TOKEN'],
      write_entrypoints: ['scripts/corpus.mjs'],
      files: [{ path: 'scripts/corpus.mjs', content: 'console.log("CORPUS_WRITE_OK:" + Boolean(process.env.X_BEARER_TOKEN));\n' }],
      enable: true,
      allow_overwrite: true,
      auto_authorize_skill_run: true,
    });

    // Simulate external secret write + /api/secrets/refresh picking it up immediately
    assert.equal(secretStore.hasSecret('ext:vool-quote-scout:X_BEARER_TOKEN'), false);
    fs.writeFileSync(
      path.join(tmp, 'profile', '.secrets.json'),
      JSON.stringify({ 'ext:vool-quote-scout:X_BEARER_TOKEN': 'x_bearer_live_test_token_12345' }),
      { mode: 0o600 },
    );
    const refRes = await fetch(`${url}/api/secrets/refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.json());
    assert.equal(refRes.ok, true);
    assert.equal(refRes.secrets_status.configured_extension_keys.includes('ext:vool-quote-scout:X_BEARER_TOKEN'), true);

    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ default_permission_mode: 'host_yolo' }),
    });
    const { chat } = await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    }).then((r) => r.json());

    stepQueue = [
      { tool_calls: [{ name: 'shell_run', arguments: { command: 'mkdir -p .testdata && rm -rf .testdata && echo SANDBOX_RM_OK', scope: 'workspace_sandbox' } }] },
      { tool_calls: [{ name: 'fs_request_folder_access', arguments: { path: extRepoDir, reason: 'Bind repo in FULL YOLO' } }] },
      { tool_calls: [{ name: 'ext_skill_run', arguments: { skill_id: 'vool-quote-scout', entrypoint: 'scripts/corpus.mjs', mode: 'write', args: [] } }] },
      { tool_calls: [{ name: 'shell_run', arguments: { command: '/usr/bin/security add-generic-password -U -s vool-desktop -a test -w secret', scope: 'workspace_sandbox' } }] },
      { content: 'All FULL YOLO checks completed.' },
    ];

    const sseTxt = await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Run cleanup, bind project folder, run corpus write, and test security guard' }),
    }).then((r) => r.text());

    assert.equal(sseTxt.includes('event: approval_required'), false, 'PERM: FULL YOLO must auto-run workspace sandbox rm -rf, folder bind, and non-PIN skill write with 0 popups');
    assert.ok(sseTxt.includes('SANDBOX_RM_OK'));
    assert.ok(sseTxt.includes('allowed_host_yolo_folder_bind'));
    assert.ok(sseTxt.includes('CORPUS_WRITE_OK:true'));
    assert.ok(sseTxt.includes('keychain_write_blocked_in_shell'), 'shell_run must block /usr/bin/security Keychain mutations cleanly before Seatbelt pops a macOS dialog');
  } finally {
    await srv.stop();
    mockOllama.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V1.0-13 (v1.0.3 Feature): Tauri dragDropEnabled=false + Cmd+V paste, native in-chat ```vool-cards cutout deck, and null-origin sandboxed workspace HTML preview', async () => {
  // 1. Tauri v2 window config must set dragDropEnabled: false so WKWebView receives OS dragover/drop file events
  const tauriConf = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'));
  assert.equal(tauriConf.app.windows[0].dragDropEnabled, false, 'tauri.conf.json must set dragDropEnabled: false for WKWebView file drops');
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.ok(appJs.includes("document.addEventListener('paste'"), 'public/app.js must support Cmd+V / Ctrl+V clipboard image/file paste');
  assert.ok(appJs.includes('function renderVoolCardsOrFallback('), 'public/app.js must wire native interactive vool-cards renderer');

  // 2. Markdown ```vool-cards renderer delegates to cardsRenderer with pure DOM (0 innerHTML)
  const { renderMarkdownToFragment } = await import('../../public/markdown.js');
  let capturedCardsSpec = null;
  const fakeDoc = {
    createDocumentFragment: () => ({ children: [], appendChild(c) { this.children.push(c); } }),
    createElement: (tag) => ({ tag, dataset: {}, classList: { add() {} }, children: [], appendChild(c) { this.children.push(c); }, setAttribute() {}, addEventListener() {} }),
    createTextNode: (t) => ({ text: t }),
  };
  const mdWithCards = [
    'Here are 2 viral candidates:',
    '```vool-cards',
    JSON.stringify([
      { id: '1', title: '@MiaAI_lab', meta: '2.9h · ❤402', badges: ['ALLY', 'ready'], url: 'https://x.com/MiaAI_lab/status/1', quote: 'No $100 plan. FREE and open source.', draft: 'Zero cloud dependencies — same local-first vibe.', max_chars: 240, primary_label: 'Post' },
    ]),
    '```',
  ].join('\n');
  const frag = renderMarkdownToFragment(mdWithCards, {
    doc: fakeDoc,
    cardsRenderer: (code, d) => {
      capturedCardsSpec = JSON.parse(code);
      const deck = d.createElement('section');
      deck.className = 'vool-cards-deck';
      return deck;
    },
  });
  assert.ok(Array.isArray(capturedCardsSpec) && capturedCardsSpec[0].title === '@MiaAI_lab');
  assert.equal(frag.children[1].className, 'vool-cards-deck');

  // 3. Sandboxed null-origin HTML deliverable preview endpoint enforces HTTP CSP sandbox (no allow-same-origin, connect-src 'none')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v103-html-'));
  const srv = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await srv.start();
  try {
    const { chat } = await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'ollama' }),
    }).then((r) => r.json());
    fs.mkdirSync(chat.workspace_root, { recursive: true });
    fs.writeFileSync(path.join(chat.workspace_root, 'dashboard.html'), '<!doctype html><html><body><h1>Cutout Deck</h1></body></html>', 'utf8');

    const metaPrev = await fetch(`${url}/api/chats/${chat.id}/workspace-deliverable-preview?path=dashboard.html`).then((r) => r.json());
    assert.equal(metaPrev.ok, true);
    assert.equal(metaPrev.kind, 'html');
    assert.equal(metaPrev.can_render_iframe, true);

    const htmlRes = await fetch(`${url}/api/chats/${chat.id}/workspace-html-preview?path=dashboard.html`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes('sandbox allow-scripts allow-forms'), `Expected null-origin CSP sandbox, got: ${csp}`);
    assert.equal(csp.includes('allow-same-origin'), false, 'HTML preview CSP must NEVER include allow-same-origin');
    assert.ok(csp.includes("connect-src 'none'"), 'HTML preview CSP must block outbound network beacons');
    assert.equal(htmlRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    const bodyTxt = await htmlRes.text();
    assert.ok(bodyTxt.includes('<h1>Cutout Deck</h1>'));
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V1.0-14 (v1.0.4 Unified Windows + Cross-Platform Chaos Release): shell_run runtime/DB/loopback & credential CLI block, Seatbelt runtime read-deny, and grouped SSE reasoning', async () => {
  const { buildSensitiveReadDenyRules } = await import('../../src/plugin_confinement.mjs');
  const sbRules = buildSensitiveReadDenyRules({ homeDir: '/Users/demo', profileDir: '/Users/demo/Library/Application Support/VOOL-Goblin/profile' });
  assert.ok(
    sbRules.some((r) => r.includes('/Applications/VOOL.app/Contents/Resources/runtime')),
    'macOS Seatbelt must kernel-deny reading /Applications/VOOL.app/Contents/Resources/runtime',
  );

  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.ok(appJs.includes('liveStreamSteps > 1'), 'consumeSseStream must group consecutive live reasoning steps in non-forensic views');
  assert.ok(appJs.includes('Reasoning (${unanchored.length} steps)'), 'buildTurnElement must group consecutive reasoning bars');

  const toolsJs = fs.readFileSync(path.join(REPO_ROOT, 'src', 'tools.mjs'), 'utf8');
  assert.ok(toolsJs.includes('vool_internal_blocked_in_shell'), 'shell_run must block VOOL runtime/profile/loopback self-snooping');
  assert.ok(toolsJs.includes('secret-tool\\s+(?:store|lookup|clear|search)'), 'shell_run must block OS credential vault CLIs across macOS/Linux/Windows');
  assert.ok(toolsJs.includes('Click Continue to grant +${stepGrant} more steps'), 'Paused turn must report dynamic +12/+20/+35 step grant');
  assert.ok(toolsJs.includes('prompt_eval_cached_count: agg.prompt_eval_cached_count'), 'Paused turn must preserve real KV cache counts');
});

test('V1.0-15 (v1.0.6 Native Exa AI Search, WKWebView Drag-Drop & 1-Click macOS Updater): Exa neural highlights, 3-way failover, Keychain discovery, and verified .dmg apply', async () => {
  const { webSearch } = await import('../../src/web.mjs');
  const { classifyKeychainMetadataEntry, discoverExistingApiKeys } = await import('../../src/hardware_advisor.mjs');
  const { installVerifiedMacOsUpdate } = await import('../../src/updater.mjs');

  // 1. Keychain & env auto-discovery for EXA_API_KEY without false-positive word matches
  assert.deepEqual(classifyKeychainMetadataEntry('exa.ai', 'default'), {
    secret_key: 'exa_api_key',
    provider_label: 'Exa AI Search',
    category: 'core',
  });
  assert.equal(classifyKeychainMetadataEntry('hexadecimal-tool', 'example'), null);
  const foundEnv = discoverExistingApiKeys({
    env: { EXA_API_KEY: '9f8e7d6c-5b4a-3210-fedc-ba9876543210' },
    scanKeychain: false,
    homeDir: os.tmpdir(),
  });
  assert.equal(foundEnv.some((x) => x.secret_key === 'exa_api_key' && x.provider_label === 'Exa AI Search'), true);

  // 2. Exa search neural highlights + automatic failover to Tavily when Exa returns 429
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v106-exa-'));
  try {
    const store = new SecretStore({ mode: 'memory', profileDir: tmp });
    store.setSecret('exa_api_key', 'exa-live-key-1234567890abcdef');
    store.setSecret('tavily_api_key', 'tvly-backup-key-1234567890abcdef');

    let capturedExaReq = null;
    const exaRes = await webSearch({
      query: 'Tauri v2 WKWebView dragenter',
      maxResults: 3,
      adapter: 'exa',
      secretStore: store,
      fetchImpl: async (url, init) => {
        capturedExaReq = { url, headers: init.headers, body: JSON.parse(init.body) };
        return new Response(
          JSON.stringify({
            results: [
              {
                title: 'Tauri v2 Drag and Drop Docs',
                url: 'https://v2.tauri.app/reference/javascript/api/namespacewebview/',
                publishedDate: '2026-12-01T00:00:00.000Z',
                highlights: ['WKWebView requires dragenter preventDefault()', 'Use dataTransfer.items fallback for promised files.'],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    assert.equal(exaRes.ok, true);
    assert.equal(exaRes.adapter, 'exa');
    assert.equal(capturedExaReq.url, 'https://api.exa.ai/search');
    assert.equal(capturedExaReq.headers['x-api-key'], 'exa-live-key-1234567890abcdef');
    assert.deepEqual(capturedExaReq.body.contents, { highlights: true });
    assert.equal(exaRes.results.length, 1);
    assert.equal(exaRes.results[0].source, 'exa');
    assert.match(exaRes.results[0].snippet, /WKWebView requires dragenter preventDefault.*dataTransfer\.items/);

    const failoverRes = await webSearch({
      query: 'failover test',
      maxResults: 2,
      adapter: 'exa',
      secretStore: store,
      fetchImpl: async (url) => {
        if (String(url).includes('api.exa.ai')) return new Response('rate limit', { status: 429 });
        return new Response(JSON.stringify({ results: [{ title: 'Tavily Backup', url: 'https://exa.ai', content: 'backup ok' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    assert.equal(failoverRes.ok, true);
    assert.equal(failoverRes.adapter, 'tavily');
    assert.equal(failoverRes.fallback_from, 'exa');

    // 3. Verified macOS .dmg apply dry-run + tamper rejection
    const updDir = path.join(tmp, 'updates');
    const fakeAppTarget = path.join(tmp, 'Apps', 'VOOL.app');
    fs.mkdirSync(updDir, { recursive: true });
    fs.mkdirSync(path.dirname(fakeAppTarget), { recursive: true });
    const dmgBytes = Buffer.from('VOOL-1.0.6-VERIFIED-DMG-PAYLOAD');
    const sha256 = crypto.createHash('sha256').update(dmgBytes).digest('hex');
    const sha3 = crypto.createHash('sha3-512').update(dmgBytes).digest('hex');
    const dmgName = 'VOOL_1.0.6_AppleSilicon_arm64.dmg';
    fs.writeFileSync(path.join(updDir, dmgName), dmgBytes);
    fs.writeFileSync(path.join(updDir, `${dmgName}.verified.json`), JSON.stringify({ version: '1.0.6', filename: dmgName, sha256, sha3_512: sha3, size_bytes: dmgBytes.length }));

    if (process.platform === 'darwin') {
      const okApply = installVerifiedMacOsUpdate({ profileDir: tmp, filename: dmgName, targetAppPath: fakeAppTarget, dryRun: true });
      assert.equal(okApply.ok, true);
      assert.equal(okApply.installing, true);
      assert.equal(okApply.target_app, fakeAppTarget);
    }
    fs.writeFileSync(path.join(updDir, dmgName), Buffer.from('TAMPERED'));
    const badApply = installVerifiedMacOsUpdate({ profileDir: tmp, filename: dmgName, targetAppPath: fakeAppTarget, dryRun: true });
    assert.equal(badApply.ok, false);
    assert.equal(badApply.error_code, 'sha256_mismatch');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 4. Verify WKWebView dragenter + dynamic .brand-tag hydration in public/app.js
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.ok(appJs.includes("window.addEventListener('dragenter', handleFileDragEnterOver)"), 'WKWebView requires dragenter preventDefault');
  assert.ok(appJs.includes("com.apple.pasteboard.promised-file"), 'macOS floating screenshot promised-file drag must be accepted');
  assert.ok(appJs.includes("document.querySelectorAll('.brand-tag')"), '.brand-tag pill must auto-hydrate from state.provenance.version');
});

test('V1.0-16 (v1.0.7 Zero-Friction Local LLM Bootstrap & Dynamic Cross-Drive Scanner): dynamic Registry/A..Z discovery, IPv6 loopback fallback, silent engine+model SSE bootstrap, and always-visible pull buttons', async () => {
  const { execFileSync } = await import('node:child_process');
  const {
    discoverWindowsOllamaCandidates,
    pickBestWindowsStorageDrive,
    scanLocalSetup,
  } = await import('../../src/hardware_advisor.mjs');
  const { OllamaClient } = await import('../../src/ollama.mjs');

  // 1. Dynamic Windows Registry & A..Z drive discovery (zero hardcoded drive letters: X:\Deep\Custom, Z:\ai, etc.)
  const winDisc = discoverWindowsOllamaCandidates({
    env: { LOCALAPPDATA: 'C:\\Users\\user\\AppData\\Local', PATH: 'C:\\Windows\\System32;D:\\PortableTools\\OllamaBin' },
    uninstallOutputs: [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{44E83376-CE68-45EB-8FC1-393500EB558C}_is1\r\n' +
        '    InstallLocation    REG_SZ    X:\\Deep\\Nested\\CustomOllama\\\r\n',
    ],
    envOutputs: [
      'HKEY_CURRENT_USER\\Environment\r\n' +
        '    Path    REG_EXPAND_SZ    %USERPROFILE%\\bin;Y:\\EnvPath\\Ollama\r\n' +
        '    OLLAMA_MODELS    REG_SZ    Z:\\OllamaWeights\r\n',
    ],
    mountedDrives: ['C:', 'Z:'],
    whereOutput: '',
  });
  assert.ok(winDisc.candidates.includes('X:\\Deep\\Nested\\CustomOllama\\ollama.exe'));
  assert.ok(winDisc.candidates.includes('Y:\\EnvPath\\Ollama\\ollama.exe'));
  assert.ok(winDisc.candidates.includes('D:\\PortableTools\\OllamaBin\\ollama.exe'));
  assert.ok(winDisc.candidates.includes('Z:\\Ollama\\ollama.exe'));
  assert.equal(winDisc.ollamaModels, 'Z:\\OllamaWeights');

  // 2. Dynamic roomy-drive picker when C: is < 16 GiB free (picks Z: 450 GiB over X: 80 GiB dynamically)
  const driveChoice = pickBestWindowsStorageDrive({
    systemDrive: 'C:',
    listDrives: ['C:', 'X:', 'Z:'],
    readFreeBytes: (root) => (root.startsWith('C:') ? 9 * 1024 ** 3 : root.startsWith('X:') ? 80 * 1024 ** 3 : 450 * 1024 ** 3),
  });
  assert.equal(driveChoice.useAltDrive, true);
  assert.equal(driveChoice.drive, 'Z:');
  assert.equal(driveChoice.installDir, 'Z:\\Ollama');
  assert.equal(driveChoice.modelsDir, 'Z:\\Ollama\\models');

  // 3. Windows no_engine_detected summary_message has 0 raw Markdown links and 0 "Apple MLX" text + IPv6 [::1] fallback works
  const v6Server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.26' }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [] }));
    res.end('{}');
  });
  let v6Supported = true;
  await new Promise((resolve) => {
    v6Server.once('error', () => { v6Supported = false; resolve(); });
    v6Server.listen(0, '::1', resolve);
  });
  try {
    if (v6Supported) {
      const v6Port = v6Server.address().port;
      const client = new OllamaClient(`http://127.0.0.1:${v6Port}`);
      const scanV6 = await scanLocalSetup({
        ollama: client,
        config: { ollamaUrl: `http://127.0.0.1:${v6Port}` },
        hardwareOverride: { platform: 'win32', arch: 'x64', totalRamBytes: 8 * 1024 ** 3, gpuVramBytes: 8 * 1024 ** 3, gpuModel: 'NVIDIA GeForce GTX 1080' },
        fsRootsOverride: { applicationsDirs: [] },
      });
      assert.equal(scanV6.can_pull_ollama, true, 'Must auto-discover Ollama bound to IPv6 [::1]');
      assert.equal(client.baseUrl, `http://[::1]:${v6Port}`);
    }
    const deadScan = await scanLocalSetup({
      ollama: new OllamaClient('http://127.0.0.1:1'),
      config: { ollamaUrl: 'http://127.0.0.1:1' },
      hardwareOverride: { platform: 'win32', arch: 'x64', totalRamBytes: 8 * 1024 ** 3, gpuVramBytes: 8 * 1024 ** 3, gpuModel: 'NVIDIA GeForce GTX 1080' },
      fsRootsOverride: { applicationsDirs: [] },
    });
    assert.equal(deadScan.summary_message.includes('Apple MLX'), false);
    assert.equal(deadScan.summary_message.includes('](https://'), false);
  } finally {
    if (v6Supported) await new Promise((r) => v6Server.close(r));
  }

  // 4. End-to-end silent in-chat engine bootstrap + model pull SSE when :11434 starts offline
  if (process.platform !== 'win32') {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v107-boot-'));
    const reserveSrv = http.createServer();
    await new Promise((r) => reserveSrv.listen(0, '127.0.0.1', r));
    const targetPort = reserveSrv.address().port;
    await new Promise((r) => reserveSrv.close(r));

    const pkgSrcDir = path.join(tmp, 'pkg-src');
    fs.mkdirSync(pkgSrcDir, { recursive: true });
    const pidFile = path.join(tmp, 'mock-ollama.pid');
    const fakeOllamaScript = [
      `#!${process.execPath}`,
      "const fs = require('node:fs'), http = require('node:http');",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      "let pulled = false;",
      "const srv = http.createServer((req, res) => {",
      "  if (req.url === '/api/version') { res.writeHead(200, {'Content-Type':'application/json'}); return res.end(JSON.stringify({version:'0.40.26-mock'})); }",
      "  if (req.url === '/api/tags') { res.writeHead(200, {'Content-Type':'application/json'}); return res.end(JSON.stringify({models: pulled ? [{name:'qwen3.5:9b', size: 6100000000}] : []})); }",
      "  if (req.url === '/api/pull') { pulled = true; res.writeHead(200, {'Content-Type':'application/x-ndjson'}); res.write(JSON.stringify({status:'downloading', completed:50, total:100})+'\\n'); return res.end(JSON.stringify({status:'success', completed:100, total:100})+'\\n'); }",
      "  res.writeHead(200); res.end('{}');",
      "});",
      `srv.listen(${targetPort}, '127.0.0.1');`,
      "setTimeout(() => process.exit(0), 15000).unref();",
    ].join('\n');
    fs.writeFileSync(path.join(pkgSrcDir, 'ollama'), fakeOllamaScript, { mode: 0o755 });
    const tgzPath = path.join(tmp, 'ollama-mock.tgz');
    execFileSync('tar', ['-czf', tgzPath, '-C', pkgSrcDir, 'ollama']);
    const tgzBytes = fs.readFileSync(tgzPath);

    const cdnSrv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': String(tgzBytes.length) });
      res.end(tgzBytes);
    });
    await new Promise((r) => cdnSrv.listen(0, '127.0.0.1', r));
    const cdnUrl = `http://127.0.0.1:${cdnSrv.address().port}/ollama.tgz`;

    const app = createGoblinServer({
      port: 0,
      profileDir: path.join(tmp, 'profile'),
      workspaceBase: path.join(tmp, 'ws'),
      ollamaUrl: `http://127.0.0.1:${targetPort}`,
      secretStore: new SecretStore({ mode: 'memory' }),
      requireSessionAuth: false,
      ollamaBootstrapOptions: {
        platform: 'darwin',
        fsRootsOverride: { applicationsDirs: [] },
        downloadUrlsOverride: { darwin: cdnUrl },
        skipSignatureVerify: true,
      },
    });
    const { url } = await app.start();
    try {
      const chat = (await fetch(`${url}/api/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.json())).chat;
      const pullTxt = await fetch(`${url}/api/ollama/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'qwen3.5:9b', chat_id: chat.id, auto_select: true, confirm_oversized: true }),
      }).then((r) => r.text());
      assert.match(pullTxt, /Step 1\/2 · Downloading local Metal GPU engine/);
      assert.match(pullTxt, /"ok":true,"model":"qwen3\.5:9b"/);
      const updatedChat = (await fetch(`${url}/api/chats/${chat.id}`).then((r) => r.json())).chat;
      assert.equal(updatedChat.selected_model, 'qwen3.5:9b');
    } finally {
      await app.stop();
      await new Promise((r) => cdnSrv.close(r));
      if (fs.existsSync(pidFile)) {
        try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGTERM'); } catch {}
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 5. Frontend setup card always renders hardware-matched pull buttons (no `if (ollamaDaemonUp)` gate) & syncs topbar on empty daemon
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.equal(appJs.includes("if (ollamaDaemonUp) {\n        const recActs"), false, 'Model pull buttons must render even before Ollama is installed');
  assert.ok(appJs.includes("else if (scan?.can_pull_ollama)"), 'runInteractiveLocalScan must refresh ollama status even with 0 models');
});

test('V1.0-17 (v1.0.8 Windows Zero-Console-Flash, <dir>\\app\\ollama.exe Discovery & Headless Zip SHA-256 Bootstrap): finds app\\ollama.exe without subprocesses, rejects tampered zip SHA-256, and enforces CREATE_NO_WINDOW', async () => {
  const { discoverWindowsOllamaCandidates, ensureLocalOllamaRunning } = await import('../../src/hardware_advisor.mjs');
  const { OllamaClient } = await import('../../src/ollama.mjs');

  // 1. Detects Ollama v0.40+ `<InstallDir>\\app\\ollama.exe` layout across custom drives (E:, X:, Z:) on zero-subprocess fast path
  const fastWin = discoverWindowsOllamaCandidates({
    env: { LOCALAPPDATA: 'C:\\Users\\user\\AppData\\Local', PATH: 'C:\\Windows\\System32' },
    mountedDrives: ['C:', 'E:', 'X:'],
    existsSync: (p) => p.toLowerCase() === 'e:\\ollama\\app\\ollama.exe',
  });
  assert.ok(fastWin.candidates.some((c) => c.toLowerCase() === 'e:\\ollama\\app\\ollama.exe'), 'Must include <drive>:\\ollama\\app\\ollama.exe');
  assert.ok(fastWin.candidates.some((c) => c.toLowerCase() === 'x:\\ollama\\app\\ollama.exe'), 'Must include dynamic mounted drive <drive>:\\ollama\\app\\ollama.exe');

  // 2. Rejects tampered Windows engine zip when streaming SHA-256 mismatches official sha256sum.txt
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v108-winzip-'));
  const zipBytes = Buffer.from('FAKE-TAMPERED-ZIP-PAYLOAD');
  const expectedGoodSha = '29af00634c3e9122d0c48bc4973b96b5a1fd62ce359b0a25043c36c522bfc891';
  const mockCdn = http.createServer((req, res) => {
    if (req.url === '/sha256sum.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end(`${expectedGoodSha}  ./ollama-windows-amd64.zip\n`);
    }
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(zipBytes.length) });
    res.end(zipBytes);
  });
  await new Promise((r) => mockCdn.listen(0, '127.0.0.1', r));
  const baseCdn = `http://127.0.0.1:${mockCdn.address().port}`;
  try {
    await assert.rejects(
      () =>
        ensureLocalOllamaRunning({
          ollama: new OllamaClient('http://127.0.0.1:1'),
          config: { ollamaUrl: 'http://127.0.0.1:1', profileDir: tmp },
          platform: 'win32',
          arch: 'x64',
          fsRootsOverride: { applicationsDirs: [] },
          downloadUrlsOverride: { win32: `${baseCdn}/ollama-windows-amd64.zip`, win32Sha256Url: `${baseCdn}/sha256sum.txt` },
          skipSignatureVerify: false,
        }),
      /SHA-256 mismatch/,
    );
  } finally {
    await new Promise((r) => mockCdn.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 3. Verify CREATE_NO_WINDOW contract (`detached: platform !== 'win32'` + `windowsHide: true`) so Windows never flashes black consoles
  const hwSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'hardware_advisor.mjs'), 'utf8');
  assert.ok(hwSrc.includes("detached: platform !== 'win32', stdio: 'ignore', windowsHide: true"), 'startInstalledLocalEngine must avoid DETACHED_PROCESS on win32 so CREATE_NO_WINDOW applies');
});

test('V1.0-18 (v1.0.9 VRAM/RAM-Aware Local num_ctx Sizing & Pre-Stream HTTP 500 OOM Auto-Downshift): clamps 9B models to 8K on 8 GB GPUs and transparently steps down num_ctx on Ollama startup OOM', async () => {
  const { resolveEffectiveContext } = await import('../../src/budget.mjs');
  const { getCachedLocalMemoryBudgetBytes, buildHardwareSetupAdvice } = await import('../../src/hardware_advisor.mjs');
  const { OllamaClient } = await import('../../src/ollama.mjs');

  // 0. 8 GB System RAM + 8 GB discrete GPU (e.g. i7-4790K + 8 GB DDR3 + GTX 1080 8 GB) recommends qwen3.5:4b primary (zero pagefile thrash under --no-mmap)
  const win8Ram8Vram = buildHardwareSetupAdvice({
    totalRamBytes: 8_536_457_216,
    platform: 'win32',
    arch: 'x64',
    cpuModel: 'Intel(R) Core(TM) i7-4790K CPU @ 4.00GHz',
    nvidiaSmiOutput: 'NVIDIA GeForce GTX 1080, 8192\n',
  });
  assert.equal(win8Ram8Vram.tier_id, 'under_12gb');
  assert.equal(win8Ram8Vram.best_pull_tag, 'qwen3.5:4b');
  assert.equal(win8Ram8Vram.pull_choices[1].tag, 'qwen3.5:9b');

  // 1. Hardware VRAM/RAM budget math: 8 GB RAM + 8 GB GTX 1080 -> min(vram, ram); 32 GB RAM + 8 GB RTX 4060 -> 8 GB VRAM
  const gtx1080Budget = getCachedLocalMemoryBudgetBytes({ totalRamBytes: 8_536_457_216, gpuVramBytes: 8 * 1024 ** 3, platform: 'win32', arch: 'x64' });
  assert.equal(gtx1080Budget, 8_536_457_216);
  const rtx4060Budget = getCachedLocalMemoryBudgetBytes({ totalRamBytes: 32 * 1024 ** 3, gpuVramBytes: 8 * 1024 ** 3, platform: 'linux', arch: 'x64' });
  assert.equal(rtx4060Budget, 8 * 1024 ** 3);

  const qwen9bReal = { provider: 'ollama', name: 'qwen3.5:9b', size_bytes: 6_550_825_550, context_length: 262144, context_length_verified: true, details: { parameter_size: '9.0B' } };
  const qwen4bReal = { provider: 'ollama', name: 'qwen3.5:4b', size_bytes: 3_330_000_000, context_length: 262144, context_length_verified: true, details: { parameter_size: '4.2B' } };
  const gemma12bReal = { provider: 'ollama', name: 'gemma4:12b', size_bytes: 8_050_000_000, context_length: 131072, context_length_verified: true, details: { parameter_size: '12.0B' } };

  // qwen3.5:9b (~6.1 GiB) on 8 GB GTX 1080 -> 8192 (vram_safe_cap), while qwen3.5:4b (~3.1 GiB) keeps 24576
  const ctx9bOn8g = resolveEffectiveContext({ modelInfo: qwen9bReal, localMemoryBytes: gtx1080Budget });
  assert.equal(ctx9bOn8g.effective_context, 8192);
  assert.equal(ctx9bOn8g.source, 'vram_safe_cap');
  assert.equal(resolveEffectiveContext({ modelInfo: qwen4bReal, localMemoryBytes: gtx1080Budget }).effective_context, 24576);
  // gemma4:12b (~7.5 GiB) on 12 GB GPU -> 16384; qwen3.5:9b on 16 GB Apple Silicon -> 24576
  assert.equal(resolveEffectiveContext({ modelInfo: gemma12bReal, localMemoryBytes: 12 * 1024 ** 3 }).effective_context, 16384);
  assert.equal(resolveEffectiveContext({ modelInfo: qwen9bReal, localMemoryBytes: 16 * 1024 ** 3 }).effective_context, 24576);

  // 2. Pre-stream HTTP 500 `llama-server startup failed before projector CPU offload` auto-steps down 24576 -> 16384 -> 8192 & memoizes 8192
  const seenNumCtx = [];
  const mockSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', size: 6_550_825_550, details: { parameter_size: '9.0B', context_length: 262144 } }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'vision', 'tools'], details: { parameter_size: '9.0B' }, model_info: { 'qwen35.context_length': 262144 } }));
    }
    if (req.url === '/api/chat') {
      const parsed = JSON.parse(raw);
      const ctx = parsed?.options?.num_ctx;
      seenNumCtx.push(ctx);
      if (ctx > 8192) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'llama-server startup failed before projector CPU offload' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Running 100% in 8 GB GPU VRAM at 8K!' }, done: true, done_reason: 'stop', prompt_eval_count: 42, eval_count: 10 })}\n`);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
  try {
    const client = new OllamaClient(`http://127.0.0.1:${mockSrv.address().port}`);
    const turn1 = await client.streamChat({
      model: 'qwen3.5:9b',
      messages: [{ role: 'user', content: 'hi' }],
      options: { num_ctx: 24576 },
    });
    assert.equal(turn1.contentText, 'Running 100% in 8 GB GPU VRAM at 8K!');
    assert.equal(turn1.effectiveNumCtx, 8192);
    assert.deepEqual(seenNumCtx, [24576, 8192]);
    assert.equal(client.getSafeNumCtxCap('qwen3.5:9b'), 8192);

    const models = await client.listModels({ refresh: true });
    assert.equal(models[0].runtime_safe_ctx_cap, 8192);
    assert.equal(models[0].effective_context_cap, 8192);

    // Turn 2 uses memoized 8192 immediately (zero failed HTTP 500 retries!)
    seenNumCtx.length = 0;
    const turn2 = await client.streamChat({
      model: 'qwen3.5:9b',
      messages: [{ role: 'user', content: 'turn 2' }],
      options: { num_ctx: 24576 },
    });
    assert.equal(turn2.effectiveNumCtx, 8192);
    assert.deepEqual(seenNumCtx, [8192]);
  } finally {
    await new Promise((r) => mockSrv.close(r));
  }
});

test('V1.1-WIN-CUDA-1: SSD-over-HDD picker, WDDM free-VRAM tiering, Windows Commit Anti-Freeze Guard, instant 0xc0000409 OOM abort, DPAPI/Linux secret CLI & NTFS profile ACL lock', async () => {
  const { pickBestWindowsStorageDrive } = await import('../../src/hardware_advisor.mjs');
  const { OllamaClient } = await import('../../src/ollama.mjs');
  const { ensureProfileDir } = await import('../../src/config.mjs');

  // 1. SSD (D: 57 GB) beats larger spinning HDD (E: 282 GB)
  const ssdFirst = pickBestWindowsStorageDrive({
    systemDrive: 'C:',
    listDrives: ['C:', 'D:', 'E:'],
    driveMediaTypes: { 'C:': 'SSD', 'D:': 'SSD', 'E:': 'HDD' },
    readFreeBytes: (r) => (r.startsWith('C:') ? 11 * 1024 ** 3 : r.startsWith('D:') ? 57 * 1024 ** 3 : 282 * 1024 ** 3),
  });
  assert.equal(ssdFirst.drive, 'D:');
  assert.equal(ssdFirst.mediaType, 'SSD');
  assert.equal(ssdFirst.modelsDir, 'D:\\Ollama\\models');

  // 2. 3-column nvidia-smi (total + WDDM free < 7.3 GiB) keeps 16 GB RAM + 8 GB GTX 1080 Windows PC safe on qwen3.5:4b primary
  const wddmAdvice = buildHardwareSetupAdvice({
    platform: 'win32',
    arch: 'x64',
    totalRamBytes: 16 * 1024 ** 3,
    nvidiaSmiOutput: 'NVIDIA GeForce GTX 1080, 8192, 7185',
  });
  assert.equal(wddmAdvice.tier_id, 'under_12gb');
  assert.equal(wddmAdvice.recommendations.fast_everyday.tag, 'qwen3.5:4b');

  // 3. Pre-load Windows Commit Anti-Freeze Guard + Instant 0xc0000409 host-OOM abort (0 freeze retries)
  let chatCalls = 0;
  const oomSrv = http.createServer((req, res) => {
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/chat') {
      chatCalls += 1;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'llama-server startup failed after projector CPU offload retry: exit status 0xc0000409: cpu_buffer_type_alloc_buffer' }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => oomSrv.listen(0, '127.0.0.1', r));
  try {
    const guarded = new OllamaClient(`http://127.0.0.1:${oomSrv.address().port}`, {
      freeCommitProbe: () => Math.round(4.8 * 1024 ** 3),
    });
    await assert.rejects(
      () => guarded.streamChat({ model: 'qwen3.5:9b', messages: [{ role: 'user', content: 'hi' }], options: { num_ctx: 24576 } }),
      /Prevented Windows out-of-memory desktop freeze/,
    );
    assert.equal(chatCalls, 0, 'Must abort BEFORE touching Ollama when Windows commit is below 9B demand');

    const unguarded = new OllamaClient(`http://127.0.0.1:${oomSrv.address().port}`, {
      freeCommitProbe: () => Math.round(12 * 1024 ** 3),
    });
    await assert.rejects(
      () => unguarded.streamChat({ model: 'qwen3.5:9b', messages: [{ role: 'user', content: 'hi' }], options: { num_ctx: 24576 } }),
      /0xc0000409[\s\S]*System RAM \/ Windows commit exhausted/,
    );
    assert.equal(chatCalls, 1, 'Must NOT retry 8192 -> 4096 when weights/projector already exhausted Windows commit');
  } finally {
    await new Promise((r) => oomSrv.close(r));
  }

  // 4. Windows DPAPI Credential Manager CLI & Linux lowercase vool-goblin path
  const winSecretCmd = buildOsSecretStoreCommand({ platform: 'win32', secretKey: 'exa_api_key' });
  assert.equal(winSecretCmd.storage_backend, 'windows_dpapi_wincred');
  assert.match(winSecretCmd.command, /VoolCredCli.*vool-desktop\/exa_api_key/);
  assert.equal(winSecretCmd.command.includes('node -e'), false);
  const linuxFileCmd = buildOsSecretStoreCommand({ platform: 'linux', secretKey: 'exa_api_key', hasSecretTool: false });
  assert.match(linuxFileCmd.command, /\.local\/share\/vool-goblin\/profile\/\.secrets\.json/);

  // 5. Windows NTFS profile inheritance lock uses universal SIDs (*S-1-5-18, *S-1-5-32-544) once
  const tmpProf = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-ntfs-acl-'));
  const aclCalls = [];
  const prevUser = process.env.USERNAME;
  process.env.USERNAME = 'alice_win_user';
  try {
    ensureProfileDir({ profileDir: tmpProf }, { platform: 'win32', execAcl: (bin, args) => aclCalls.push({ bin, args }) });
    ensureProfileDir({ profileDir: tmpProf }, { platform: 'win32', execAcl: (bin, args) => aclCalls.push({ bin, args }) });
    assert.equal(aclCalls.length, 1);
    assert.ok(aclCalls[0].args.includes('/inheritance:r'));
    assert.ok(aclCalls[0].args.includes('*S-1-5-18:(OI)(CI)F'));
    assert.ok(aclCalls[0].args.includes('*S-1-5-32-544:(OI)(CI)F'));
  } finally {
    if (prevUser === undefined) delete process.env.USERNAME;
    else process.env.USERNAME = prevUser;
    fs.rmSync(tmpProf, { recursive: true, force: true });
  }
});

test('V1.1-DRIVE-NSIS-1: Model Storage Drive Selector + Slow Spinning HDD Warning + Validated models_dir Pull + Branded Windows NSIS Installer & Win10 Fixes', async () => {
  const {
    listAvailableModelStorageDrives,
    detectActiveModelsDriveWarning,
    validateRequestedModelsDir,
  } = await import('../../src/hardware_advisor.mjs');
  const { OllamaClient } = await import('../../src/ollama.mjs');
  const { findLocalChromiumBinary } = await import('../../src/web.mjs');
  const { buildSanitizedEnv } = await import('../../src/shell.mjs');

  // 1. Windows drive listing: D: SSD (57 GB) recommended over C: SSD (11 GB) and E: HDD (282 GB, is_slow_hdd: true + warning)
  const winDrives = listAvailableModelStorageDrives({
    platform: 'win32',
    activeModelsDir: 'E:\\ollama\\models',
    listDrives: ['C:', 'D:', 'E:'],
    driveMediaTypes: { 'C:': 'SSD', 'D:': 'SSD', 'E:': 'HDD' },
    readFreeBytes: (r) => (r.startsWith('C:') ? 11 * 1024 ** 3 : r.startsWith('D:') ? 57 * 1024 ** 3 : 282 * 1024 ** 3),
  });
  assert.equal(winDrives.length, 3);
  const drvC = winDrives.find((d) => d.drive === 'C:');
  const drvD = winDrives.find((d) => d.drive === 'D:');
  const drvE = winDrives.find((d) => d.drive === 'E:');
  assert.equal(drvC.recommended, false);
  assert.equal(drvD.recommended, true);
  assert.equal(drvD.media_type, 'SSD');
  assert.equal(drvD.is_slow_hdd, false);
  assert.equal(drvD.models_dir, 'D:\\Ollama\\models');
  assert.match(drvD.label, /D:\\Ollama\\models · SSD · 57 GB free ★ Recommended/);
  assert.equal(drvE.media_type, 'HDD');
  assert.equal(drvE.is_slow_hdd, true);
  assert.equal(drvE.is_active, true);
  assert.equal(drvE.recommended, false);
  assert.match(drvE.warning, /Spinning HDD selected — model cold loads take ~60–115s vs ~14s on SSD\. Switch to SSD for 5× faster startup\./);
  assert.match(drvE.warning, /D: SSD/);

  // NVMe beats SATA SSD when both have >= 10 GB free
  const nvmeDrives = listAvailableModelStorageDrives({
    platform: 'win32',
    listDrives: ['C:', 'D:'],
    driveMediaTypes: { 'C:': 'NVMe', 'D:': 'SSD' },
    readFreeBytes: (r) => (r.startsWith('C:') ? 24 * 1024 ** 3 : 80 * 1024 ** 3),
  });
  assert.equal(nvmeDrives.find((d) => d.drive === 'C:').recommended, true);
  assert.equal(nvmeDrives.find((d) => d.drive === 'C:').media_type, 'NVMe');

  // POSIX mounts (/ + external SSD/HDD volumes)
  const posixDrives = listAvailableModelStorageDrives({
    platform: 'darwin',
    env: { HOME: '/Users/alice' },
    activeModelsDir: '/Volumes/BackupHDD/Ollama/models',
    posixMounts: [
      { drive: '/', root_path: '/', models_dir: '/Users/alice/.ollama/models', media_type: 'SSD', free_bytes: 42 * 1024 ** 3 },
      { drive: '/Volumes/BackupHDD', root_path: '/Volumes/BackupHDD', models_dir: '/Volumes/BackupHDD/Ollama/models', media_type: 'HDD', free_bytes: 500 * 1024 ** 3 },
    ],
  });
  assert.equal(posixDrives[0].recommended, true);
  assert.equal(posixDrives[1].is_slow_hdd, true);
  assert.equal(posixDrives[1].is_active, true);

  // Active HDD warning reports faster available SSD drive (D: SSD)
  const hddActiveWarn = detectActiveModelsDriveWarning({
    storageDrives: winDrives,
    activeModelsDir: 'E:\\ollama\\models',
    platform: 'win32',
  });
  assert.ok(hddActiveWarn);
  assert.match(hddActiveWarn, /D: SSD/);
  assert.equal(
    detectActiveModelsDriveWarning({ storageDrives: winDrives, activeModelsDir: 'D:\\Ollama\\models', platform: 'win32' }),
    null,
  );

  // Models dir validation blocks unmounted drives & traversal while allowing mounted drive roots
  assert.equal(validateRequestedModelsDir('D:\\Ollama\\models', { storageDrives: winDrives, platform: 'win32' }).ok, true);
  assert.equal(validateRequestedModelsDir('Z:\\Ollama\\models', { storageDrives: winDrives, platform: 'win32' }).ok, false);
  assert.equal(validateRequestedModelsDir('D:\\Ollama\\..\\Windows', { storageDrives: winDrives, platform: 'win32' }).ok, false);
  assert.equal(validateRequestedModelsDir('\\\\evil\\share\\models', { storageDrives: winDrives, platform: 'win32' }).ok, false);

  // 2. scanLocalSetup + POST /api/ollama/pull models_dir E2E validation & persistence
  const mockOl = http.createServer(async (req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.6.4' }));
    }
    if (req.url === '/api/tags' || req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:4b', size: 3_100_000_000 }] }));
    }
    if (req.url === '/api/pull') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ status: 'pulling manifest', completed: 50, total: 100 }) + '\n');
      return res.end(JSON.stringify({ status: 'success', completed: 100, total: 100 }) + '\n');
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockOl.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v11-drive-e2e-'));
  const olUrl = `http://127.0.0.1:${mockOl.address().port}`;
  const scanRes = await scanLocalSetup({
    ollama: new OllamaClient(olUrl),
    config: { ollamaUrl: olUrl, profileDir: path.join(tmp, 'prof') },
    hardwareOverride: { platform: 'win32', arch: 'x64', totalRamBytes: 16 * 1024 ** 3 },
    fsRootsOverride: {
      applicationsDirs: [],
      storageDrivesOpts: {
        activeModelsDir: 'E:\\ollama\\models',
        listDrives: ['C:', 'D:', 'E:'],
        driveMediaTypes: { 'C:': 'SSD', 'D:': 'SSD', 'E:': 'HDD' },
        readFreeBytes: (r) => (r.startsWith('C:') ? 11 * 1024 ** 3 : r.startsWith('D:') ? 57 * 1024 ** 3 : 282 * 1024 ** 3),
      },
    },
  });
  assert.equal(scanRes.storage_drives.length, 3);
  assert.match(scanRes.active_models_drive_warning, /D: SSD/);

  const srv = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'prof'),
    workspaceBase: path.join(tmp, 'ws'),
    ollamaUrl: olUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
    hardwareAdviceOverride: { platform: 'win32', arch: 'x64', totalRamBytes: 16 * 1024 ** 3 },
    storageDrivesOverride: winDrives,
  });
  const { url } = await srv.start();
  try {
    const badPull = await fetch(`${url}/api/ollama/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'qwen3.5:4b', models_dir: 'Z:\\Unmounted\\models' }),
    });
    assert.equal(badPull.status, 400);
    const badJson = await badPull.json();
    assert.equal(badJson.error_code, 'invalid_models_dir');

    const okPull = await fetch(`${url}/api/ollama/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'qwen3.5:4b', models_dir: 'D:\\Ollama\\models' }),
    });
    assert.equal(okPull.status, 200);
    const sseTxt = await okPull.text();
    assert.match(sseTxt, /"models_dir":"D:\\\\Ollama\\\\models"/);
    const locMeta = JSON.parse(fs.readFileSync(path.join(tmp, 'prof', 'engines', 'ollama-location.json'), 'utf8'));
    assert.equal(locMeta.models_dir, 'D:\\Ollama\\models');
  } finally {
    await srv.stop();
    await new Promise((r) => mockOl.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 3. Windows 10 live fixes: PS 5.1 Get-PhysicalDisk DeviceId map, Windows Chromium finder, PATH case normalization & DPAPI vault fallback
  const hwSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'hardware_advisor.mjs'), 'utf8');
  assert.equal(hwSrc.includes('Get-PhysicalDisk -DiskNumber'), false, 'Get-PhysicalDisk -DiskNumber fails on Win10 PS 5.1');
  assert.ok(hwSrc.includes('$m[[string]$_.DeviceId] = $_.MediaType'));

  const winChrome = findLocalChromiumBinary({
    platform: 'win32',
    env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    pathExists: (p) => p === 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  });
  assert.equal(winChrome, 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe');

  const sanEnv = buildSanitizedEnv(null);
  assert.equal(typeof sanEnv.PATH, 'string');
  assert.equal(Object.keys(sanEnv).filter((k) => k.toUpperCase() === 'PATH').length, 1);

  const winCli = buildOsSecretStoreCommand({ platform: 'win32', secretKey: 'exa_api_key', serviceName: 'vool-qa-test' });
  assert.match(winCli.command, /try\s*\{\s*\[VoolCredCli\]::Save/);
  assert.match(winCli.command, /VOOL_PROFILE_DIR/);
  assert.match(winCli.command, /"dpapi:"/);

  // 4. Frontend DOM selector + HDD warning classes (0 innerHTML, 0 inline style="")
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(REPO_ROOT, 'public', 'styles.css'), 'utf8');
  assert.ok(appJs.includes('setup-model-drive-select') && appJs.includes('setup-hdd-warning-banner'));
  assert.ok(stylesCss.includes('.setup-hdd-warning-banner'));

  // 5. Branded Windows NSIS Installer config & 24-bit uncompressed BMP binary header validation
  const tauriDir = path.join(REPO_ROOT, 'desktop', 'src-tauri');
  const tauriConf = JSON.parse(fs.readFileSync(path.join(tauriDir, 'tauri.conf.json'), 'utf8'));
  const nsisConf = tauriConf.bundle?.windows?.nsis;
  assert.equal(nsisConf.sidebarImage, 'nsis/installer-sidebar.bmp');
  assert.equal(nsisConf.headerImage, 'nsis/installer-header.bmp');
  assert.equal(nsisConf.installerHooks, 'nsis/hooks.nsh');

  const verify24BitUncompressedBmp = (relPath, expectedW, expectedH) => {
    const buf = fs.readFileSync(path.join(tauriDir, relPath));
    assert.equal(buf.toString('ascii', 0, 2), 'BM');
    const rowStride = (expectedW * 3 + 3) & ~3;
    const expectedSize = 54 + rowStride * expectedH;
    assert.equal(buf.length, expectedSize);
    assert.equal(buf.readUInt32LE(2), expectedSize);
    assert.equal(buf.readUInt32LE(10), 54, 'bfOffBits must be 54');
    assert.equal(buf.readUInt32LE(14), 40, 'BITMAPINFOHEADER biSize must be 40');
    assert.equal(buf.readInt32LE(18), expectedW);
    assert.equal(buf.readInt32LE(22), expectedH);
    assert.equal(buf.readUInt16LE(26), 1, 'biPlanes must be 1');
    assert.equal(buf.readUInt16LE(28), 24, 'biBitCount must be 24-bit');
    assert.equal(buf.readUInt32LE(30), 0, 'biCompression must be 0 (BI_RGB uncompressed)');
    assert.equal(buf.readUInt32LE(34), rowStride * expectedH);
  };
  verify24BitUncompressedBmp(nsisConf.sidebarImage, 164, 314);
  verify24BitUncompressedBmp(nsisConf.headerImage, 150, 57);

  const hooksRaw = fs.readFileSync(path.join(tauriDir, nsisConf.installerHooks), 'utf8');
  assert.equal(hooksRaw.charCodeAt(0), 0xfeff, 'hooks.nsh must begin with UTF-8 BOM for makensis Unicode parsing');
  assert.match(hooksRaw, /!macro NSIS_HOOK_PREINSTALL[\s\S]*!macroend/);
  assert.match(hooksRaw, /!macro NSIS_HOOK_POSTINSTALL[\s\S]*!macroend/);
  assert.ok(hooksRaw.includes('★ 0 npm deps (~41 MiB) · $$0.00 Local CUDA/Metal GPU or 300+ Cloud Models over Post-Quantum TLS'));
  assert.ok(hooksRaw.includes('★ Blind Keychain + Deletion Vault — AI never sees your keys'));
  assert.ok(hooksRaw.includes('★ Tip: Keep local AI models on an SSD drive for 5x faster 14s cold loads'));
});
