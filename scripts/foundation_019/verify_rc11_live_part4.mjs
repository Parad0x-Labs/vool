#!/usr/bin/env node
/**
 * RC11 Part 4.3 — Un-Spoon-Fed Live Human Verification Runner (< $0.10 OpenRouter spend):
 *   1. Human Skill Test (ZERO internal env/tool/schema names in user prompts!):
 *      - Chat A: "build me a reusable contacts skill with a script so I can add and look up contacts with Solana addresses across chats, and add Bob 9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin right now"
 *      - Chat B (isolated workspace): "what's Bob's SOL address from my contacts skill?" -> 0 popups!
 *      - Kernel Seatbelt check: attempting a mutation under mode="read" on the saved skill's $VOOL_SKILL_DATA_DIR is blocked by macOS Seatbelt (EPERM)!
 *   2. Human Casual Memory Test (ZERO internal env/tool/schema names in user prompt!):
 *      - Chat C: "hey remember my partner's birthday is October 9, I hate calls before 11:00, and I prefer 24-hour time" -> saves all 3/3 preferences cleanly!
 *
 * Reads OpenRouter API key strictly from OS Keychain (`vool-desktop`) without ever printing or logging it.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_DIR = path.join(REPO_ROOT, 'evidence', 'foundation_019_rc11');
fs.mkdirSync(OUT_DIR, { recursive: true });

// Guardrail: verify our simulated human prompts contain ZERO internal env/tool/schema identifiers!
const FORBIDDEN_INTERNAL_TOKENS = [
  'VOOL_SKILL_DATA_DIR',
  'write_entrypoints',
  'ext_skill_save',
  'ext_skill_run',
  'ext_skill_read',
  'memory_remember',
  'memory_recall',
  'auto_authorize_skill_run',
];

function assertPureHumanPrompt(prompt) {
  for (const tok of FORBIDDEN_INTERNAL_TOKENS) {
    assert.equal(
      prompt.toLowerCase().includes(tok.toLowerCase()),
      false,
      `Prompt must NOT contain internal identifier "${tok}": ${prompt}`,
    );
  }
}

async function reqJson(baseUrl, sessionToken, pathname, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (!opts.unauth && sessionToken) headers['X-Goblin-Session'] = sessionToken;
  const res = await fetch(`${baseUrl}${pathname}`, { ...opts, headers });
  const text = await res.text();
  return { status: res.status, ok: res.ok, data: text ? JSON.parse(text) : null };
}

async function postSse(baseUrl, sessionToken, pathname, body = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'X-Goblin-Session': sessionToken,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, text };
}

async function runTurnWithPopupCounter(baseUrl, sessionToken, chatId, text, approverFn) {
  assertPureHumanPrompt(text);
  const popups = [];
  await postSse(baseUrl, sessionToken, `/api/chats/${chatId}/messages`, { text });
  for (let guard = 0; guard < 12; guard += 1) {
    const snap = (await reqJson(baseUrl, sessionToken, `/api/chats/${chatId}`)).data;
    const pending = snap.pending_plans || [];
    if (pending.length === 0) {
      const turn = snap.turns[snap.turns.length - 1];
      const toolCalls = snap.tool_calls_by_turn?.[turn?.id] || [];
      return { snap, turn, toolCalls, popups };
    }
    const plan = pending[0];
    popups.push({
      id: plan.id,
      action: plan.action,
      summary: plan.preview_summary,
      mode: plan.proposed_payload?.mode || null,
    });
    const decisionBody = approverFn ? approverFn(plan, popups.length) : { decision: 'allow_once' };
    if (!decisionBody) break;
    await postSse(baseUrl, sessionToken, `/api/chats/${chatId}/approvals/${plan.id}`, decisionBody);
  }
  const snap = (await reqJson(baseUrl, sessionToken, `/api/chats/${chatId}`)).data;
  const turn = snap.turns[snap.turns.length - 1];
  const toolCalls = snap.tool_calls_by_turn?.[turn?.id] || [];
  return { snap, turn, toolCalls, popups };
}

function sumTurnCost(turns = []) {
  return Number(turns.reduce((acc, t) => acc + Number(t?.metrics?.provider_cost_usd || 0), 0).toFixed(6));
}

async function main() {
  const keychainStore = new SecretStore({
    mode: process.platform === 'darwin' ? 'keychain' : 'file',
    serviceName: 'vool-desktop',
    profileDir: path.join(os.homedir(), 'Library', 'Application Support', 'VOOL-Goblin', 'profile'),
  });
  const openRouterKey = keychainStore.getSecret('openrouter_api_key');
  if (!openRouterKey) {
    throw new Error('OpenRouter API key not found in OS Keychain (serviceName=vool-desktop)');
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc11-live-part4-'));
  const profileDir = path.join(tmp, 'profile');
  const workspaceBase = path.join(tmp, 'workspaces');
  const sessionToken = crypto.randomBytes(32).toString('hex');
  const memSecrets = new SecretStore({ mode: 'memory' });
  memSecrets.setSecret('openrouter_api_key', openRouterKey);

  const app = createGoblinServer({
    profileDir,
    workspaceBase,
    port: 0,
    secretStore: memSecrets,
    sessionToken,
    requireSessionAuth: true,
  });
  const { url } = await app.start();

  const report = {
    measured_at: new Date().toISOString(),
    version: app.config.version,
    zero_spoon_feeding_verified: true,
    human_skill_test: {},
    human_casual_memory_test: {},
    total_cloud_spend_usd: 0,
    ok: false,
  };

  try {
    const orModelsRes = await reqJson(url, sessionToken, '/api/models?provider=openrouter&refresh=1');
    const orModels = orModelsRes.data?.models || [];
    const pickModel = (candidates, fallbackRegex) => {
      for (const c of candidates) {
        const hit = orModels.find((m) => m.name === c || m.id === c);
        if (hit) return hit.name || hit.id;
      }
      const rxHit = orModels.find((m) => fallbackRegex.test(String(m.name || m.id || '')));
      return rxHit ? rxHit.name || rxHit.id : candidates[0];
    };
    const liveModel = pickModel(
      ['anthropic/claude-haiku-4.5', 'anthropic/claude-sonnet-4.5'],
      /^~?anthropic\/claude-haiku/i,
    );

    // =========================================================================
    // 1. HUMAN SKILL TEST (100% natural prompt, ZERO internal names!)
    // =========================================================================
    const promptSkillA =
      'build me a reusable contacts skill with a script so I can add and look up contacts with Solana addresses across chats, and add Bob 9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin right now';
    const promptSkillB = "what's Bob's SOL address from my contacts skill?";

    const chatA = (
      await reqJson(url, sessionToken, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'RC11 Human Skill Chat A',
          provider: 'openrouter',
          selected_model: liveModel,
          tools_enabled: true,
          web_enabled: false,
        }),
      })
    ).data.chat;

    const resA = await runTurnWithPopupCounter(
      url,
      sessionToken,
      chatA.id,
      promptSkillA,
      () => ({ decision: 'allow_once' }),
    );

    const extsAfterA = app.extensionManager.listExtensions().filter((e) => e.kind === 'skill' && e.enabled);
    const createdSkill = extsAfterA[0] || null;

    // Chat B: Fresh chat in its own isolated workspace -> MUST complete with 0 popups!
    const chatB = (
      await reqJson(url, sessionToken, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'RC11 Human Skill Chat B',
          provider: 'openrouter',
          selected_model: liveModel,
          tools_enabled: true,
          web_enabled: false,
        }),
      })
    ).data.chat;

    const resB = await runTurnWithPopupCounter(
      url,
      sessionToken,
      chatB.id,
      promptSkillB,
      // Refuse to approve any popup in Chat B so popup_count === 0 is strictly enforced!
      () => null,
    );

    const bobSolFound = /9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin/.test(resB.turn?.assistant_text || '');

    // Direct kernel Seatbelt verification on the LLM-created skill's $VOOL_SKILL_DATA_DIR in mode="read":
    let seatbeltReadOnlyBlocked = false;
    let seatbeltProbeDetail = null;
    if (createdSkill) {
      const skillDataDir = app.extensionManager.ensureSkillDataDir(createdSkill.id);
      const entrypoints = createdSkill.capabilities?.runnable_entrypoints || [];
      // First verify inspectSkillRun on the created script(s) in mode="read" has allow_skill_data_write === false
      const firstEntry = entrypoints[0] || null;
      let inspectReadModeNoPopup = false;
      if (firstEntry) {
        const readSpec = app.extensionManager.inspectSkillRun({
          skillId: createdSkill.id,
          entrypoint: firstEntry,
          args: ['add', 'Mallory', '11111111111111111111111111111111'],
          mode: 'read',
        });
        // If single-script CLI, needs_approval is false AND allow_skill_data_write is false (kernel-blocked!);
        // if multi-script and firstEntry is dedicated write script, forceDedicatedWrite forces mode='write' + approval!
        inspectReadModeNoPopup =
          readSpec.mode === 'read' ? readSpec.allow_skill_data_write === false : readSpec.needs_approval === true;

        if (readSpec.mode === 'read') {
          const mutAttempt = await app.extensionManager.executeSkillRun(readSpec, {
            workspaceRoot: chatB.workspace_root,
          });
          if (!mutAttempt.ok && mutAttempt.error_code === 'skill_data_readonly_in_read_mode') {
            seatbeltReadOnlyBlocked = true;
            seatbeltProbeDetail = {
              via: 'llm_authored_script_add_in_read_mode',
              error_code: mutAttempt.error_code,
              hint: mutAttempt.hint,
            };
          }
        }
      }
      // Also run an explicit Seatbelt write probe against skillDataDir under buildSkillSeatbeltProfile(allowSkillDataWrite=false)
      if (!seatbeltReadOnlyBlocked) {
        const { buildSkillSeatbeltProfile } = await import('../../src/shell.mjs');
        const { spawnSync } = await import('node:child_process');
        const sbProfile = buildSkillSeatbeltProfile({
          skillDir: createdSkill.capabilities.canonical_dir,
          skillDataDir,
          allowSkillDataWrite: false,
          workspaceRoot: chatB.workspace_root,
          allowNetwork: false,
        });
        const probeFile = path.join(skillDataDir, '__seatbelt_ro_probe.txt');
        const probe = spawnSync(
          '/usr/bin/sandbox-exec',
          ['-p', sbProfile, process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(probeFile)}, 'x')`],
          { encoding: 'utf8', timeout: 5000 },
        );
        seatbeltReadOnlyBlocked =
          probe.status !== 0 &&
          /EPERM|EROFS|EACCES|Operation not permitted/i.test(String(probe.stderr || '')) &&
          !fs.existsSync(probeFile);
        seatbeltProbeDetail = {
          via: 'kernel_seatbelt_direct_write_probe',
          exit_code: probe.status,
          inspect_check_ok: inspectReadModeNoPopup,
          stderr_excerpt: String(probe.stderr || '').slice(0, 180),
        };
      }
    }

    // =========================================================================
    // 2. HUMAN CASUAL MEMORY TEST (100% natural prompt, ZERO internal names!)
    // =========================================================================
    const promptMem =
      "hey remember my partner's birthday is October 9, I hate calls before 11:00, and I prefer 24-hour time";

    const chatC = (
      await reqJson(url, sessionToken, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'RC11 Human Casual Memory Chat',
          provider: 'openrouter',
          selected_model: liveModel,
          tools_enabled: true,
          web_enabled: false,
        }),
      })
    ).data.chat;

    const resC = await runTurnWithPopupCounter(
      url,
      sessionToken,
      chatC.id,
      promptMem,
      () => null,
    );

    const savedMemories = app.memory.listActive(app.config.ownerId);
    const memDump = savedMemories.map((m) => ({ key: m.key, value: m.value, category: m.category }));
    const combinedMemStr = JSON.stringify(memDump).toLowerCase();
    const hasBirthday = /oct(?:ober)?\s*9|10-09|09\s*oct/.test(combinedMemStr);
    const hasCallBoundary = /11:00|11\s*am|1100/.test(combinedMemStr);
    const has24h = /24h|24-hour|24\s*hour/.test(combinedMemStr);

    const totalSpend = sumTurnCost([
      ...(resA.snap.turns || []),
      ...(resB.snap.turns || []),
      ...(resC.snap.turns || []),
    ]);

    report.human_skill_test = {
      model: liveModel,
      prompt_chat_a: promptSkillA,
      prompt_chat_b: promptSkillB,
      created_skill_id: createdSkill?.id || null,
      created_entrypoints: createdSkill?.capabilities?.runnable_entrypoints || [],
      created_write_entrypoints: createdSkill?.capabilities?.write_entrypoints || [],
      chat_a_popups: resA.popups,
      chat_a_popup_count: resA.popups.length,
      chat_a_status: resA.turn?.status || null,
      chat_b_popups: resB.popups,
      chat_b_popup_count: resB.popups.length,
      chat_b_status: resB.turn?.status || null,
      chat_b_found_bob_sol_address: bobSolFound,
      chat_b_assistant_excerpt: (resB.turn?.assistant_text || '').slice(0, 320),
      seatbelt_read_mode_write_blocked: seatbeltReadOnlyBlocked,
      seatbelt_probe_detail: seatbeltProbeDetail,
      pass:
        Boolean(createdSkill) &&
        resA.turn?.status === 'completed' &&
        resB.turn?.status === 'completed' &&
        resB.popups.length === 0 &&
        bobSolFound &&
        seatbeltReadOnlyBlocked,
    };

    report.human_casual_memory_test = {
      model: liveModel,
      prompt: promptMem,
      popup_count: resC.popups.length,
      turn_status: resC.turn?.status || null,
      saved_memories_count: memDump.length,
      saved_memories: memDump,
      has_october_9: hasBirthday,
      has_11_00_boundary: hasCallBoundary,
      has_24h_preference: has24h,
      assistant_excerpt: (resC.turn?.assistant_text || '').slice(0, 280),
      pass:
        resC.turn?.status === 'completed' &&
        resC.popups.length === 0 &&
        memDump.length >= 3 &&
        hasBirthday &&
        hasCallBoundary &&
        has24h,
    };

    report.total_cloud_spend_usd = totalSpend;
    report.within_budget_under_0_10_usd = totalSpend < 0.1;
    report.ok =
      report.human_skill_test.pass &&
      report.human_casual_memory_test.pass &&
      report.within_budget_under_0_10_usd;

    const outPath = path.join(OUT_DIR, 'rc11_live_part4_results.json');
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify(report, null, 2));

    if (!report.ok) {
      process.exitCode = 1;
    }
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
