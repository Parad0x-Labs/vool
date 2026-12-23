#!/usr/bin/env node
/**
 * RC15 Part 5.2 — Un-Spoon-Fed Live OpenRouter Verification (< $0.05 spend):
 *   1. Multi-script skill creation + single-script partial update (ZERO internal tool/env/schema names in user prompts!):
 *      - Chat A Turn 1: Build a reusable 2-script portfolio tracker skill (one script to view coin balances,
 *        one script to add/update coin balances) and save 2.5 SOL right now.
 *      - Chat A Turn 2: Update JUST the balance-checking script so it prints a "PORTFOLIO SUMMARY" header line,
 *        without rewriting the second script -> proves untouched sibling script survives on disk!
 *      - Chat B (fresh isolated workspace): Ask for saved coin balances -> completes with 0 approval popups!
 *   2. Typo-tolerant casual human memory save (ZERO internal tool/schema names in user prompt!):
 *      - Chat C: "hey rememeber alwyas for workouts I prefer no weights jsut exercises and I have super irrgular eating"
 *        -> saves preferences cleanly under default explicit_consent cloud policy with 0 popups!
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
const OUT_DIR = path.join(REPO_ROOT, 'evidence', 'foundation_019_rc15');
fs.mkdirSync(OUT_DIR, { recursive: true });

const FORBIDDEN_INTERNAL_TOKENS = [
  'VOOL_SKILL_DATA_DIR',
  'write_entrypoints',
  'pin_entrypoints',
  'delete_files',
  'ext_skill_save',
  'ext_skill_run',
  'ext_skill_read',
  'memory_remember',
  'memory_recall',
  'grant_chat_skill_writes',
  'source_quote',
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
  for (let guard = 0; guard < 14; guard += 1) {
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

function listFilesWithSha256(dir, relPrefix = '') {
  const out = {};
  if (!dir || !fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      Object.assign(out, listFilesWithSha256(full, rel));
    } else if (entry.isFile()) {
      out[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  }
  return out;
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

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc15-live-or-'));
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

  try {
    const orModelsRes = await reqJson(url, sessionToken, '/api/models?provider=openrouter&refresh=1');
    const orModels = orModelsRes.data?.models || [];
    const pickModel = (candidates, fallbackRegex) => {
      for (const c of candidates) {
        const hit = orModels.find((m) => (m.name === c || m.id === c) && m.supports_tools !== false);
        if (hit) return hit.name || hit.id;
      }
      const rxHit = orModels.find((m) => m.supports_tools !== false && fallbackRegex.test(String(m.name || m.id || '')));
      return rxHit ? rxHit.name || rxHit.id : candidates[0];
    };
    const liveModel = pickModel(
      ['anthropic/claude-haiku-5.5', 'openai/gpt-5-mini', 'openai/gpt-4.1-mini', 'google/gemini-3-flash-preview'],
      /^anthropic\/claude-haiku-5\.5$|^openai\/gpt-(5|4\.1)-mini$/i,
    );

    // 1. Chat A Turn 1: Create 2-script skill + save 2.5 SOL
    const promptCreate =
      'build me a reusable portfolio tracker skill with two separate node scripts — one script just for checking saved coin balances and a second script for adding or updating coin balances — and save 2.5 SOL right now';
    const chatA = (
      await reqJson(url, sessionToken, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'RC15 Live Skill Lifecycle Chat A',
          provider: 'openrouter',
          selected_model: liveModel,
          tools_enabled: true,
          web_enabled: false,
        }),
      })
    ).data.chat;

    const resA1 = await runTurnWithPopupCounter(url, sessionToken, chatA.id, promptCreate, (plan) =>
      plan.action === 'ext_skill_run' ? { decision: 'allow_once', grant_chat_skill_writes: true } : { decision: 'allow_once' },
    );

    const extsAfterA1 = app.extensionManager.listExtensions().filter((e) => e.kind === 'skill' && e.enabled);
    const createdSkill = extsAfterA1[0] || null;
    assert.ok(createdSkill, 'Expected LLM to create an enabled portfolio tracker skill');
    const skillDir = app.extensionManager.resolveSkillPath(createdSkill.source_config?.path);
    const hashesBeforeUpdate = listFilesWithSha256(skillDir);
    const scriptFilesBefore = Object.keys(hashesBeforeUpdate).filter((f) => f !== 'SKILL.md');

    // 2. Chat A Turn 2: Update JUST the balance-checking script -> untouched sibling script MUST survive!
    const promptUpdate =
      'modify the balance-checking script code in my portfolio tracker skill so its printed stdout includes the exact tag [PORTFOLIO-V2], without touching the other script';
    const resA2 = await runTurnWithPopupCounter(url, sessionToken, chatA.id, promptUpdate, () => ({
      decision: 'allow_once',
    }));

    const hashesAfterUpdate = listFilesWithSha256(skillDir);
    const scriptFilesAfter = Object.keys(hashesAfterUpdate).filter((f) => f !== 'SKILL.md');
    const preservedSiblings = scriptFilesBefore.filter(
      (f) => hashesAfterUpdate[f] && hashesAfterUpdate[f] === hashesBeforeUpdate[f],
    );
    const updatedScripts = scriptFilesBefore.filter(
      (f) => hashesAfterUpdate[f] && hashesAfterUpdate[f] !== hashesBeforeUpdate[f],
    );

    // 3. Chat B (fresh isolated workspace): Cross-chat 0-popup read!
    const promptReadB = 'check my saved coin balances from my portfolio tracker skill';
    const chatB = (
      await reqJson(url, sessionToken, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'RC15 Live Isolated Read Chat B',
          provider: 'openrouter',
          selected_model: liveModel,
          tools_enabled: true,
          web_enabled: false,
        }),
      })
    ).data.chat;

    const resB = await runTurnWithPopupCounter(url, sessionToken, chatB.id, promptReadB, () => null);
    const textB = String(resB.turn?.assistant_text || '');
    const foundSolBalance = /2\.5/.test(textB) && /SOL/i.test(textB);

    // 4. Chat C: Typo-heavy casual human memory save ("rememeber", "alwyas", "jsut", "irrgular") -> 0 popups!
    const promptTypos =
      'hey rememeber alwyas for workouts I prefer no weights jsut exercises and I have super irrgular eating';
    const chatC = (
      await reqJson(url, sessionToken, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'RC15 Live Typo Memory Chat C',
          provider: 'openrouter',
          selected_model: liveModel,
          tools_enabled: true,
          web_enabled: false,
        }),
      })
    ).data.chat;

    const resC = await runTurnWithPopupCounter(url, sessionToken, chatC.id, promptTypos, () => null);
    const savedMemories = app.memory.listActive(app.config.ownerId).map((m) => ({
      key: m.key,
      value: m.value,
      category: m.category,
    }));
    const memJson = JSON.stringify(savedMemories).toLowerCase();
    const hasWorkoutPref = /weight|exercise|bodyweight|workout/.test(memJson);
    const hasEatingPref = /irregular|eating|meal/.test(memJson);

    const totalSpend = sumTurnCost([
      ...(resA2.snap.turns || []),
      ...(resB.snap.turns || []),
      ...(resC.snap.turns || []),
    ]);

    const updatedExt = app.extensionManager.getExtension(createdSkill.id);
    const report = {
      ok:
        Boolean(createdSkill) &&
        scriptFilesBefore.length >= 2 &&
        scriptFilesAfter.length >= 2 &&
        preservedSiblings.length >= 1 &&
        updatedScripts.length >= 1 &&
        resB.turn?.status === 'completed' &&
        resB.popups.length === 0 &&
        foundSolBalance &&
        resC.turn?.status === 'completed' &&
        resC.popups.length === 0 &&
        savedMemories.length >= 1 &&
        hasWorkoutPref &&
        hasEatingPref &&
        totalSpend < 0.05,
      measured_at: new Date().toISOString(),
      foundation: 'FOUNDATION-019-DESKTOP-RC15',
      version: app.config.version,
      model: liveModel,
      zero_spoon_feeding_verified: true,
      multi_script_skill_lifecycle: {
        skill_id: createdSkill.id,
        write_entrypoints: updatedExt?.capabilities?.write_entrypoints || [],
        scripts_before_update: scriptFilesBefore,
        scripts_after_update: scriptFilesAfter,
        preserved_untouched_siblings: preservedSiblings,
        updated_scripts: updatedScripts,
        chat_a_turn1_status: resA1.turn?.status || null,
        chat_a_turn2_status: resA2.turn?.status || null,
        chat_b_popup_count: resB.popups.length,
        chat_b_popups: resB.popups,
        chat_b_status: resB.turn?.status || null,
        chat_b_found_2_5_sol: foundSolBalance,
        chat_b_assistant_excerpt: textB.slice(0, 300),
      },
      typo_memory_check: {
        prompt: promptTypos,
        popup_count: resC.popups.length,
        turn_status: resC.turn?.status || null,
        saved_memories_count: savedMemories.length,
        saved_memories: savedMemories,
        tool_calls: (resC.toolCalls || []).map((tc) => ({ tool: tc.tool_name, ok: tc.ok, args: tc.args, obs: tc.observation })),
        has_workout_preference: hasWorkoutPref,
        has_irregular_eating: hasEatingPref,
      },
      total_cloud_spend_usd: totalSpend,
      within_budget_under_0_05_usd: totalSpend < 0.05,
    };

    const outPath = path.join(OUT_DIR, 'live_openrouter_rc15_verification.json');
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
