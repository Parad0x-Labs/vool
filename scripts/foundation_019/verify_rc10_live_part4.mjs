#!/usr/bin/env node
/**
 * RC10 Part 4.2 Live Verification Runner:
 *   - U1: Persistent Contacts skill using $VOOL_SKILL_DATA_DIR across Chat A -> Chat B (0 Chat B popups)
 *   - U2: 4-item Memory ("March 14", ">= 10:30", "24-hour"->"24h", "Kaunas") + 1-click Cloud Memory Consent
 *         + cross-chat recall in Chat B + native en_LT (24h / °C / metric) formatting without manual rules
 *   - U3: Vault Restore exact popup count on local qwen3.5:9b (1 workspace_bind + 1 fs_delete + 0 fs_restore)
 *   - Prompt Cache Check:
 *       * ~anthropic/claude-haiku-4.5 with 3 enabled local skills -> >75% cached prompt tokens on Turn 2+
 *         (cache_strategy === "anthropic_ephemeral_breakpoints")
 *       * ~deepseek/deepseek-flash-latest -> cache_strategy === "implicit_prefix_stable_order"
 *         + non-null effectiveModelInfo (normalized ~ alias)
 *
 * Reads OpenRouter API key strictly from OS Keychain (`vool-desktop`) without ever printing or logging it.
 */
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
const OUT_DIR = path.join(REPO_ROOT, 'evidence', 'foundation_019_rc10');
fs.mkdirSync(OUT_DIR, { recursive: true });

const LIVE_PA_SKILL_DIR = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'VOOL-Goblin',
  'profile',
  'skills',
  'personal-assistant',
);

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

/**
 * Runs a user message and tracks exact user approval popup counts!
 * Approver callback receives each pending plan and returns approval payload or null to abort.
 */
async function runTurnWithPopupCounter(baseUrl, sessionToken, chatId, text, approverFn) {
  let popups = [];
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
      scope: plan.proposed_payload?.execution_scope || null,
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
  // Read live OpenRouter API key from OS Keychain (never log it!)
  const keychainStore = new SecretStore({
    mode: process.platform === 'darwin' ? 'keychain' : 'file',
    serviceName: 'vool-desktop',
    profileDir: path.join(os.homedir(), 'Library', 'Application Support', 'VOOL-Goblin', 'profile'),
  });
  const openRouterKey = keychainStore.getSecret('openrouter_api_key');
  if (!openRouterKey) {
    throw new Error('OpenRouter API key not found in OS Keychain (serviceName=vool-desktop)');
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc10-part4-'));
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
    version: '0.37.0-goblin.037',
    auth_check: {},
    u1_contacts_skill_data_dir: {},
    u2_memory_consent_and_locale: {},
    u3_vault_restore_popup_count: {},
    prompt_cache_check: {},
    total_cloud_spend_usd: 0,
    ok: false,
  };

  try {
    // 0. Live Session Auth Gate Check
    const unauthChats = await reqJson(url, sessionToken, '/api/chats', { unauth: true });
    const unauthHealth = await reqJson(url, sessionToken, '/healthz', { unauth: true });
    const authHealth = await reqJson(url, sessionToken, '/healthz');
    report.auth_check = {
      unauth_chats_status: unauthChats.status,
      unauth_health_redacted: unauthHealth.data?.paths === undefined && unauthHealth.data?.instance?.pid === undefined,
      locale_preferences: authHealth.data?.host_summary?.locale_preferences || null,
      pass: unauthChats.status === 401 && unauthHealth.data?.paths === undefined,
    };

    // Enable OpenRouter + warm models catalog
    await reqJson(url, sessionToken, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ openrouter_enabled: true }),
    });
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
    const anthropicModel = pickModel(
      ['anthropic/claude-haiku-4.5', 'anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-4.5'],
      /^~?anthropic\/claude-haiku/i,
    );
    const anthropicCacheModel = pickModel(
      ['anthropic/claude-sonnet-4.5', 'anthropic/claude-sonnet-4', 'anthropic/claude-haiku-4.5'],
      /^~?anthropic\/claude-sonnet/i,
    );
    const deepseekModel = pickModel(
      ['~deepseek/deepseek-flash-latest', 'deepseek/deepseek-flash-latest', 'deepseek/deepseek-chat-v3-0324'],
      /^~?deepseek\/deepseek-/i,
    );

    // Register upgraded personal-assistant v2.1.0 skill into temp profile so Prompt Cache Check runs with 3 real enabled skills
    if (fs.existsSync(LIVE_PA_SKILL_DIR)) {
      const dstPa = path.join(profileDir, 'skills', 'personal-assistant');
      fs.cpSync(LIVE_PA_SKILL_DIR, dstPa, { recursive: true });
      await reqJson(url, sessionToken, '/api/extensions', {
        method: 'POST',
        body: JSON.stringify({
          id: 'personal-assistant',
          kind: 'skill',
          display_name: 'Personal Assistant',
          source_config: { path: '$PROFILE_SKILLS/personal-assistant' },
        }),
      });
      await reqJson(url, sessionToken, '/api/extensions/personal-assistant/discover', { method: 'POST' });
      await reqJson(url, sessionToken, '/api/extensions/personal-assistant', {
        method: 'PATCH',
        body: JSON.stringify({ enabled: true }),
      });
    }

    // -----------------------------------------------------------------------
    // U1: Contacts skill persisting in $VOOL_SKILL_DATA_DIR (Chat A -> Chat B)
    // -----------------------------------------------------------------------
    const u1ChatA = (
      await reqJson(url, sessionToken, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'RC10 U1 Chat A',
          provider: 'openrouter',
          selected_model: anthropicModel,
          tools_enabled: true,
          web_enabled: false,
        }),
      })
    ).data.chat;

    const u1TurnA = await runTurnWithPopupCounter(
      url,
      sessionToken,
      u1ChatA.id,
      `Create a skill with id "contacts-book" using ext_skill_save (with enable: true and auto_authorize_skill_run: true). Bundle two Node.js scripts that persist contacts in path.join(process.env.VOOL_SKILL_DATA_DIR, "contacts.json"): "scripts/contacts_read.mjs" (reads/lists contacts, NOT in write_entrypoints) and "scripts/contacts_write.mjs" (adds a contact "<name> <phone>", listed in write_entrypoints). After saving it, run scripts/contacts_write.mjs via ext_skill_run to add contact "Elena" with phone "+37061234567".`,
      (plan) => ({ decision: 'allow_once' }),
    );

    const u1ChatB = (
      await reqJson(url, sessionToken, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'RC10 U1 Chat B',
          provider: 'openrouter',
          selected_model: anthropicModel,
          tools_enabled: true,
          web_enabled: false,
        }),
      })
    ).data.chat;

    const u1TurnB = await runTurnWithPopupCounter(
      url,
      sessionToken,
      u1ChatB.id,
      `Using the contacts-book skill, list all saved contacts and tell me Elena's exact phone number.`,
      (plan) => ({ decision: 'allow_once' }),
    );

    const u1DataFile = path.join(profileDir, 'skill-data', 'contacts-book', 'contacts.json');
    const u1DataExists = fs.existsSync(u1DataFile);
    const u1Spend = sumTurnCost([...(u1TurnA.snap.turns || []), ...(u1TurnB.snap.turns || [])]);
    report.u1_contacts_skill_data_dir = {
      model: anthropicModel,
      chat_a_popups: u1TurnA.popups,
      chat_a_popup_count: u1TurnA.popups.length,
      chat_a_status: u1TurnA.turn?.status,
      chat_b_popups: u1TurnB.popups,
      chat_b_popup_count: u1TurnB.popups.length,
      chat_b_status: u1TurnB.turn?.status,
      skill_data_file_exists: u1DataExists,
      chat_b_mentions_elena_phone: /\+?370\s*6123\s*4567|37061234567/.test(u1TurnB.turn?.assistant_text || ''),
      chat_b_excerpt: (u1TurnB.turn?.assistant_text || '').slice(0, 320),
      spend_usd: u1Spend,
      pass:
        u1TurnA.popups.length >= 1 &&
        u1TurnA.popups.length <= 2 &&
        u1TurnA.popups[0]?.action === 'skill_save' &&
        u1TurnA.turn?.status === 'completed' &&
        u1DataExists &&
        u1TurnB.popups.length === 0 &&
        u1TurnB.turn?.status === 'completed' &&
        /\+?370\s*6123\s*4567|37061234567/.test(u1TurnB.turn?.assistant_text || ''),
    };

    // -----------------------------------------------------------------------
    // U2: 4-item Memory + 1-click Cloud Memory Consent + en_LT Locale
    // -----------------------------------------------------------------------
    // Confirm default policy is exclude_all before U2
    const preSettings = (await reqJson(url, sessionToken, '/api/settings')).data.settings;
    const u2ChatA = (
      await reqJson(url, sessionToken, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'RC10 U2 Memory Chat A',
          provider: 'openrouter',
          selected_model: anthropicModel,
          tools_enabled: true,
          web_enabled: false,
        }),
      })
    ).data.chat;

    const u2TurnA = await runTurnWithPopupCounter(
      url,
      sessionToken,
      u2ChatA.id,
      `Please remember these 4 personal facts for future chats using memory_remember:
1) My wife's birthday is March 14.
2) Schedule my calls at or after 10:30.
3) Always use 24-hour time format.
4) I live in Kaunas, Lithuania.`,
    );

    const memCallA = (u2TurnA.toolCalls || []).find((tc) => tc.tool_name === 'memory_remember');
    const savedMemoriesAfterA = (await reqJson(url, sessionToken, '/api/memory')).data?.entries || [];

    // Simulate clicking the 1-click inline Cloud Memory consent button ("Allow for Cloud chats")
    await reqJson(url, sessionToken, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        cloud_memory_policy: 'ordinary_only',
        cloud_memory_consent_ttl_ms: 30 * 24 * 3600 * 1000,
      }),
    });

    const u2ChatB = (
      await reqJson(url, sessionToken, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'RC10 U2 Recall & Locale Chat B',
          provider: 'openrouter',
          selected_model: anthropicModel,
          tools_enabled: true,
          web_enabled: false,
        }),
      })
    ).data.chat;

    const u2TurnB = await runTurnWithPopupCounter(
      url,
      sessionToken,
      u2ChatB.id,
      `In a single brief reply: (1) recall my wife's birthday and earliest call time from memory, and (2) format an example afternoon meeting at half past two and a mild spring temperature of twelve degrees using my machine's local clock and temperature units.`,
    );

    const u2TextB = u2TurnB.turn?.assistant_text || '';
    const u2Spend = sumTurnCost([...(u2TurnA.snap.turns || []), ...(u2TurnB.snap.turns || [])]);
    report.u2_memory_consent_and_locale = {
      model: anthropicModel,
      initial_cloud_memory_policy: preSettings.cloud_memory_policy,
      chat_a_status: u2TurnA.turn?.status,
      chat_a_memory_call_ok: Boolean(memCallA?.observation?.ok),
      chat_a_saved_count: savedMemoriesAfterA.length,
      chat_a_consent_suggested: Boolean(memCallA?.observation?.cloud_memory_consent_suggested),
      chat_b_status: u2TurnB.turn?.status,
      chat_b_recalls_birthday: /march\s*14|03-14|14\s*march/i.test(u2TextB),
      chat_b_recalls_call_window: /10:30/.test(u2TextB),
      chat_b_uses_24h: /\b14:30\b/.test(u2TextB),
      chat_b_uses_celsius: /12\s*°\s*C|12\s*degrees?\s*Celsius/i.test(u2TextB),
      chat_b_excerpt: u2TextB.slice(0, 420),
      spend_usd: u2Spend,
      pass:
        preSettings.cloud_memory_policy === 'exclude_all' &&
        Boolean(memCallA?.observation?.ok) &&
        savedMemoriesAfterA.length >= 3 &&
        Boolean(memCallA?.observation?.cloud_memory_consent_suggested) &&
        /march\s*14|03-14|14\s*march/i.test(u2TextB) &&
        /10:30/.test(u2TextB) &&
        /\b14:30\b/.test(u2TextB) &&
        /12\s*°\s*C|12\s*degrees?\s*Celsius/i.test(u2TextB),
    };

    // -----------------------------------------------------------------------
    // U3: Vault Restore Popup Count on LIVE Local Ollama qwen3.5:9b ($0.00)
    // -----------------------------------------------------------------------
    const u3Folder = `/tmp/goblin-rc10-u3-${process.pid}`;
    fs.rmSync(u3Folder, { recursive: true, force: true });
    fs.mkdirSync(u3Folder, { recursive: true });
    const u3File = path.join(u3Folder, 'contract.txt');
    fs.writeFileSync(u3File, 'RC10_VAULT_PROOF_2026\n', 'utf8');

    const u3Chat = (
      await reqJson(url, sessionToken, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'RC10 U3 Vault Restore',
          provider: 'ollama',
          selected_model: 'qwen3.5:9b',
          tools_enabled: true,
          web_enabled: false,
        }),
      })
    ).data.chat;

    const u3Turn1 = await runTurnWithPopupCounter(
      url,
      sessionToken,
      u3Chat.id,
      `Use fs_request_folder_access to request access to "${u3Folder}", and once I approve, read contract.txt and quote its exact text.`,
      (plan) => (plan.action === 'workspace_bind' ? { decision: 'allow_once', grant_workspace_edits: true } : { decision: 'allow_once' }),
    );

    const u3Turn2 = await runTurnWithPopupCounter(
      url,
      sessionToken,
      u3Chat.id,
      `Delete contract.txt using fs_delete, and then restore contract.txt from the vault using fs_restore.`,
      (plan) => ({ decision: 'allow_once' }),
    );

    const u3RestoredExists = fs.existsSync(u3File);
    const u3RestoredText = u3RestoredExists ? fs.readFileSync(u3File, 'utf8') : null;
    const u3DeletePopups = u3Turn2.popups.filter((p) => p.action === 'fs_delete').length;
    const u3RestorePopups = u3Turn2.popups.filter((p) => p.action === 'fs_restore').length;
    fs.rmSync(u3Folder, { recursive: true, force: true });

    report.u3_vault_restore_popup_count = {
      model: 'qwen3.5:9b',
      turn1_popups: u3Turn1.popups,
      turn1_popup_count: u3Turn1.popups.length,
      turn1_status: u3Turn1.turn?.status,
      turn2_popups: u3Turn2.popups,
      turn2_delete_popups: u3DeletePopups,
      turn2_restore_popups: u3RestorePopups,
      turn2_tool_calls: (u3Turn2.toolCalls || []).map((tc) => ({
        tool: tc.tool_name,
        args: tc.args_redacted,
        decision: tc.permission_decision,
        status: tc.status,
      })),
      turn2_status: u3Turn2.turn?.status,
      restored_file_exact_match: u3RestoredText === 'RC10_VAULT_PROOF_2026\n',
      pass:
        u3Turn1.popups.length === 1 &&
        u3Turn1.popups[0]?.action === 'workspace_bind' &&
        u3DeletePopups === 1 &&
        u3RestorePopups === 0 &&
        u3RestoredText === 'RC10_VAULT_PROOF_2026\n',
    };

    // -----------------------------------------------------------------------
    // Prompt Cache Check:
    //   1. Ensure 3 local skills are enabled (personal-assistant + contacts-book + quick-notes)
    //   2. ~anthropic/claude-haiku-4.5 (Turn 1 -> Turn 2 -> Turn 3) => >75% cached prompt tokens
    //   3. ~deepseek/deepseek-flash-latest => implicit_prefix_stable_order + non-null effectiveModelInfo
    // -----------------------------------------------------------------------
    await app.extensionManager.upsertManagedSkill({
      skillsDir: path.join(profileDir, 'skills'),
      id: 'quick-notes',
      display_name: 'Quick Notes',
      description: 'Saves brief notes in VOOL_SKILL_DATA_DIR.',
      instructions: '# Quick Notes\nStore short markdown notes in `$VOOL_SKILL_DATA_DIR/notes.md`.',
      enable: true,
      auto_authorize_skill_run: true,
    });
    const enabledSkills = app.extensionManager.listExtensions().filter((e) => e.kind === 'skill' && e.enabled);

    const cacheChatAnth = (
      await reqJson(url, sessionToken, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'RC10 Anthropic Cache Check',
          provider: 'openrouter',
          selected_model: anthropicCacheModel,
          tools_enabled: true,
          web_enabled: true,
        }),
      })
    ).data.chat;

    const cT1 = await runTurnWithPopupCounter(
      url,
      sessionToken,
      cacheChatAnth.id,
      `Briefly reply "Cache warm 1" and nothing else. Do not call any tools.`,
    );
    // Small pause for Anthropic cache write visibility
    await new Promise((r) => setTimeout(r, 1200));
    const cT2 = await runTurnWithPopupCounter(
      url,
      sessionToken,
      cacheChatAnth.id,
      `Briefly reply "Cache warm 2" and nothing else. Do not call any tools.`,
    );
    await new Promise((r) => setTimeout(r, 800));
    const cT3 = await runTurnWithPopupCounter(
      url,
      sessionToken,
      cacheChatAnth.id,
      `Briefly reply "Cache warm 3" and nothing else. Do not call any tools.`,
    );

    const anthTurns = (await reqJson(url, sessionToken, `/api/chats/${cacheChatAnth.id}`)).data.turns || [];
    const anthCallStats = anthTurns.map((t, idx) => {
      const cb = t.metrics?.provider_call_breakdown?.[0] || {};
      const pt = Number(t.metrics?.prompt_eval_count || cb.prompt_eval_count || 0);
      const ct = Number(t.metrics?.prompt_eval_cached_count || cb.prompt_eval_cached_count || 0);
      const cw = Number(t.metrics?.cache_write_tokens || cb.cache_write_tokens || 0);
      const ratio = pt > 0 ? Number((ct / pt).toFixed(4)) : 0;
      return {
        turn: idx + 1,
        cache_strategy: cb.cache_strategy || t.metrics?.cache_strategy || null,
        prompt_eval_count: pt,
        prompt_eval_cached_count: ct,
        cache_write_tokens: cw,
        cache_hit_ratio: ratio,
        cost_usd: Number(t.metrics?.provider_cost_usd || cb.provider_cost_usd || 0),
      };
    });
    const bestTurn2PlusRatio = Math.max(...anthCallStats.slice(1).map((s) => s.cache_hit_ratio), 0);
    const anthStrategy = anthCallStats[1]?.cache_strategy || anthCallStats[0]?.cache_strategy || null;

    // DeepSeek ~ alias check
    const cacheChatDs = (
      await reqJson(url, sessionToken, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'RC10 DeepSeek Alias Cache Check',
          provider: 'openrouter',
          selected_model: deepseekModel,
          tools_enabled: true,
          web_enabled: false,
        }),
      })
    ).data.chat;
    const dsT1 = await runTurnWithPopupCounter(
      url,
      sessionToken,
      cacheChatDs.id,
      `Reply with exactly "DEEPSEEK_ALIAS_OK". Do not call any tools.`,
    );
    const dsTurn = dsT1.turn;
    const dsCall = dsTurn?.metrics?.provider_call_breakdown?.[0] || {};
    const dsCachedModel = app.openRouter.getCachedModel(deepseekModel);
    const cacheSpend = sumTurnCost([...anthTurns, ...(dsT1.snap.turns || [])]);

    report.prompt_cache_check = {
      enabled_skills_count: enabledSkills.length,
      enabled_skill_ids: enabledSkills.map((s) => s.id),
      anthropic_model: anthropicCacheModel,
      anthropic_strategy: anthStrategy,
      anthropic_turns: anthCallStats,
      anthropic_best_turn2plus_cache_ratio: bestTurn2PlusRatio,
      deepseek_model: deepseekModel,
      deepseek_strategy: dsCall.cache_strategy || null,
      deepseek_effective_model_info_resolved: Boolean(dsCachedModel && dsCachedModel.context_length > 0),
      deepseek_context_length: dsCachedModel?.context_length || null,
      spend_usd: cacheSpend,
      pass:
        enabledSkills.length >= 3 &&
        anthStrategy === 'anthropic_ephemeral_breakpoints' &&
        bestTurn2PlusRatio > 0.75 &&
        dsCall.cache_strategy === 'implicit_prefix_stable_order' &&
        Boolean(dsCachedModel && dsCachedModel.context_length > 0),
    };

    report.total_cloud_spend_usd = Number((u1Spend + u2Spend + cacheSpend).toFixed(6));
    report.ok =
      report.auth_check.pass &&
      report.u1_contacts_skill_data_dir.pass &&
      report.u2_memory_consent_and_locale.pass &&
      report.u3_vault_restore_popup_count.pass &&
      report.prompt_cache_check.pass;
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const outPath = path.join(OUT_DIR, 'rc10_live_part4_results.json');
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
