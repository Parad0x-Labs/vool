#!/usr/bin/env node
/**
 * RC9 Live 5-Item Verification Checklist Runner
 * Strictly measures EXACT user approval popup counts (approval_required SSE events)
 * across all 5 checklist scenarios using a real live model via OpenRouter (with local Ollama fallback)
 * against an isolated temp profile/workspace (zero mutation to user's real profile DB).
 * Never prints or logs API keys.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createGoblinServer } from '../../src/server.mjs';
import { GoblinDB } from '../../src/db.mjs';
import { SecretStore } from '../../src/secrets.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const OUT_DIR = path.join(REPO_ROOT, 'evidence', 'foundation_019_rc9');
fs.mkdirSync(OUT_DIR, { recursive: true });

async function reqJson(baseUrl, p, opts = {}) {
  const res = await fetch(`${baseUrl}${p}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const txt = await res.text();
  return { status: res.status, ok: res.ok, data: txt ? JSON.parse(txt) : null };
}

function parseSse(rawText) {
  const events = [];
  for (const blk of String(rawText || '').split('\n\n')) {
    let ev = 'message';
    let dataStr = '';
    for (const ln of blk.split('\n')) {
      if (ln.startsWith('event:')) ev = ln.slice(6).trim();
      else if (ln.startsWith('data:')) dataStr += ln.slice(5).trim();
    }
    if (!dataStr) continue;
    try {
      events.push({ event: ev, data: JSON.parse(dataStr) });
    } catch {
      events.push({ event: ev, data: dataStr });
    }
  }
  return events;
}

async function postSse(baseUrl, p, body) {
  const res = await fetch(`${baseUrl}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, events: parseSse(text) };
}

/**
 * Runs a turn and counts EVERY approval_required popup honestly.
 * Only approves plans permitted by `approvePolicy(plan)` — denies unexpected popups and logs every single one!
 */
async function runMeasuredTurn(baseUrl, chatId, text, { approvePolicy = () => null, maxApprovals = 6 } = {}) {
  const popups = [];
  let res = await postSse(baseUrl, `/api/chats/${chatId}/messages`, { text });
  let safety = 0;

  while (safety < maxApprovals) {
    const approvalEv = res.events.find((e) => e.event === 'approval_required');
    if (!approvalEv) break;
    safety += 1;
    const plan = approvalEv.data?.plan;
    const policyDecision = approvePolicy(plan, popups.length + 1);
    const entry = {
      index: popups.length + 1,
      plan_id: plan?.id,
      action: plan?.action,
      scope: plan?.proposed_payload?.execution_scope || null,
      target: plan?.operands?.[0]?.relative_path || plan?.proposed_payload?.target_dir || plan?.proposed_payload?.path || null,
      will_create_directory: Boolean(plan?.proposed_payload?.will_create_directory),
      decision_sent: policyDecision || { decision: 'deny' },
      expected: Boolean(policyDecision),
    };
    popups.push(entry);
    res = await postSse(baseUrl, `/api/chats/${chatId}/approvals/${plan.id}`, entry.decision_sent);
  }

  const chatSnap = (await reqJson(baseUrl, `/api/chats/${chatId}`)).data;
  const latestTurn = chatSnap.turns[chatSnap.turns.length - 1];
  const toolCalls = chatSnap.tool_calls_by_turn[latestTurn?.id] || [];
  return {
    popups,
    popup_count: popups.length,
    unconfined_popup_count: popups.filter((p) => p.scope === 'host_unconfined').length,
    turn: latestTurn,
    tool_calls: toolCalls,
    chat: chatSnap.chat,
  };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc9-checklist-'));
  const desktopTestDir = path.join(os.homedir(), 'Desktop', 'vool-rc9-tg-bot-check');
  fs.rmSync(desktopTestDir, { recursive: true, force: true });

  // Read OpenRouter key securely from OS Keychain (never log or print!)
  const realKeychain = new SecretStore();
  const orKey = realKeychain.getSecret('openrouter_api_key');
  const memStore = new SecretStore({ mode: 'memory' });
  if (orKey) memStore.setSecret('openrouter_api_key', orKey);

  // Copy repaired fast-web & personal-assistant skills into temp profile so Checklist #4 tests real RC9 skills too!
  const profDir = path.join(tmp, 'profile');
  const wsBase = path.join(tmp, 'workspace');
  fs.mkdirSync(path.join(profDir, 'skills'), { recursive: true });
  fs.mkdirSync(wsBase, { recursive: true });
  const userSkillsDir = path.join(os.homedir(), 'Library', 'Application Support', 'VOOL-Goblin', 'profile', 'skills');
  for (const sk of ['fast-web', 'personal-assistant']) {
    const src = path.join(userSkillsDir, sk);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(profDir, 'skills', sk), { recursive: true });
    }
  }

  // Pre-seed legacy max_tool_steps=12 BEFORE booting RC9 server to verify Checklist #5 DB migration!
  const dbPath = path.join(profDir, 'goblin.sqlite');
  const preDb = new GoblinDB(dbPath);
  preDb.db.prepare('DELETE FROM settings WHERE key = ?').run('_migration_rc9_bump_legacy_step_budget');
  preDb.db
    .prepare('INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)')
    .run('max_tool_steps', '12', new Date().toISOString());
  const legacyStepBefore = JSON.parse(
    preDb.db.prepare("SELECT value_json FROM settings WHERE key = 'max_tool_steps'").get().value_json,
  );
  preDb.close();

  const app = createGoblinServer({
    port: 0,
    profileDir: profDir,
    workspaceBase: wsBase,
    secretStore: memStore,
  });
  const { url } = await app.start();

  // Select fast, capable cloud model if OpenRouter key is present; otherwise local qwen3.5:9b
  let provider = 'ollama';
  let model = 'qwen3.5:9b';
  if (orKey) {
    provider = 'openrouter';
    model = process.env.RC9_CHECKLIST_MODEL || 'deepseek/deepseek-v4.1-flash-1214';
    // Verify model exists in OpenRouter catalog, fallback to anthropic/claude-haiku-4.5 or openai/gpt-4o-mini if unavailable
    try {
      const mRes = await reqJson(url, '/api/models?provider=openrouter&refresh=1');
      const ids = new Set((mRes.data?.models || []).map((m) => m.name || m.id));
      if (!ids.has(model)) {
        for (const cand of [
          'deepseek/deepseek-v3.2',
          'deepseek/deepseek-chat-v3-0324',
          'anthropic/claude-haiku-4.5',
          'openai/gpt-4.1-mini',
          'qwen/qwen3-coder',
        ]) {
          if (ids.has(cand)) {
            model = cand;
            break;
          }
        }
      }
    } catch {
      // keep default
    }
  }

  const report = {
    version: '0.36.0-goblin.036',
    provider,
    model,
    started_at: new Date().toISOString(),
    total_cost_usd: 0,
    checklist: {},
  };

  const addCost = (turn) => {
    const c = Number(turn?.metrics?.estimated_cost_usd || turn?.metrics?.provider_cost_usd || 0);
    if (Number.isFinite(c) && c > 0) report.total_cost_usd += c;
  };

  try {
    // Enable repaired fast-web skill for realistic everyday profile state
    await reqJson(url, '/api/extensions/discover', { method: 'POST', body: '{}' });
    const extsInit = (await reqJson(url, '/api/extensions')).data?.extensions || [];
    for (const e of extsInit) {
      if (e.id === 'fast-web') {
        await reqJson(url, `/api/extensions/${e.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: true }) });
      }
    }

    // =========================================================================
    // CHECKLIST #5: Legacy DB Migration (12 -> 18) + Greeting Title Re-Derivation
    // =========================================================================
    const settingsAfterBoot = (await reqJson(url, '/api/settings')).data.settings;
    const chat5 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider, selected_model: model, tools_enabled: true, web_enabled: false }),
      })
    ).data.chat;
    const t5a = await runMeasuredTurn(url, chat5.id, 'hi');
    addCost(t5a.turn);
    const titleAfterGreeting = t5a.chat.title;
    const t5b = await runMeasuredTurn(
      url,
      chat5.id,
      'build a tg bot that summarizes group messages — just reply with a 3-bullet architecture plan, no files yet.',
    );
    addCost(t5b.turn);
    const titleAfterSubstantive = t5b.chat.title;
    report.checklist.item_5_migration_and_greeting_title = {
      pass:
        legacyStepBefore === 12 &&
        settingsAfterBoot.max_tool_steps === 18 &&
        titleAfterGreeting.toLowerCase() === 'hi' &&
        titleAfterSubstantive.toLowerCase().startsWith('build a tg bot'),
      legacy_max_tool_steps_before: legacyStepBefore,
      migrated_max_tool_steps_after: settingsAfterBoot.max_tool_steps,
      title_after_turn_1: titleAfterGreeting,
      title_after_turn_2: titleAfterSubstantive,
      approval_popups: t5a.popup_count + t5b.popup_count,
    };
    console.log('[Checklist #5]', JSON.stringify(report.checklist.item_5_migration_and_greeting_title));

    // =========================================================================
    // CHECKLIST #1: Zero-Click Scratchpad Build Test (0 approval popups!)
    // =========================================================================
    const chat1 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider, selected_model: model, tools_enabled: true, web_enabled: false }),
      })
    ).data.chat;
    const t1 = await runMeasuredTurn(
      url,
      chat1.id,
      'Build and test a small Python CLI markdown linter (`mdlint.py`) with `unittest` unit tests (`test_mdlint.py`) right here in this chat workspace. Run the unit tests to verify they pass and show me the exact folder path and command.',
      { approvePolicy: () => null }, // Strictly refuse any approval popup!
    );
    addCost(t1.turn);
    const ws1Files = fs.existsSync(chat1.workspace_root) ? fs.readdirSync(chat1.workspace_root) : [];
    const shellRanOk1 = t1.tool_calls.some((tc) => tc.tool_name === 'shell_run' && tc.status === 'ok');
    const createdPyFiles1 = ws1Files.filter((f) => f.endsWith('.py'));
    report.checklist.item_1_zero_click_scratchpad_build = {
      pass: t1.popup_count === 0 && t1.turn?.status === 'completed' && createdPyFiles1.length >= 2 && shellRanOk1,
      approval_popups: t1.popup_count,
      popups: t1.popups,
      turn_status: t1.turn?.status,
      tool_calls_count: t1.tool_calls.length,
      shell_tests_ran_ok: shellRanOk1,
      workspace_files: ws1Files,
      assistant_preview: String(t1.turn?.assistant_text || '').slice(0, 320),
    };
    console.log('[Checklist #1]', JSON.stringify(report.checklist.item_1_zero_click_scratchpad_build));

    // =========================================================================
    // CHECKLIST #2: 1-Click Desktop Project Build Test (exact 1 popup!)
    // =========================================================================
    const chat2 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider, selected_model: model, tools_enabled: true, web_enabled: false }),
      })
    ).data.chat;
    const t2 = await runMeasuredTurn(
      url,
      chat2.id,
      `Create a working Telegram group-message summarizer bot project on my Desktop in the new folder \`${desktopTestDir}\`. Use only Python stdlib + a clean modular \`bot.py\` (polling/summary logic + SQLite message store) and \`test_bot.py\` unit tests, create a local \`.venv\` (stdlib venv, no pip network needed), run the unit tests inside the sandbox to verify they pass, and give me copy-paste commands to run it.`,
      {
        approvePolicy: (plan) => {
          if (plan?.action === 'workspace_bind') {
            return { decision: 'allow_once', grant_workspace_edits: true };
          }
          return null;
        },
      },
    );
    addCost(t2.turn);
    const deskExists = fs.existsSync(desktopTestDir);
    const deskFiles = deskExists ? fs.readdirSync(desktopTestDir) : [];
    const deskTestsRanOk = t2.tool_calls.some((tc) => tc.tool_name === 'shell_run' && tc.status === 'ok');
    // Independently run unittest from the Desktop folder to verify it works out of the box!
    let independentRunOk = false;
    if (deskExists && deskFiles.some((f) => f.endsWith('.py'))) {
      try {
        const pyBin = fs.existsSync(path.join(desktopTestDir, '.venv', 'bin', 'python3'))
          ? path.join(desktopTestDir, '.venv', 'bin', 'python3')
          : 'python3';
        execFileSync(pyBin, ['-m', 'unittest', 'discover', '-s', desktopTestDir], {
          cwd: desktopTestDir,
          encoding: 'utf8',
          timeout: 10_000,
        });
        independentRunOk = true;
      } catch {
        independentRunOk = false;
      }
    }
    report.checklist.item_2_one_click_desktop_project_build = {
      pass:
        t2.popup_count === 1 &&
        t2.popups[0]?.action === 'workspace_bind' &&
        t2.turn?.status === 'completed' &&
        deskExists &&
        deskFiles.some((f) => f.endsWith('.py')) &&
        deskTestsRanOk &&
        independentRunOk,
      approval_popups: t2.popup_count,
      popups: t2.popups,
      turn_status: t2.turn?.status,
      desktop_dir_created: deskExists,
      desktop_files: deskFiles,
      shell_tests_ran_ok: deskTestsRanOk,
      independent_unittest_pass: independentRunOk,
      assistant_preview: String(t2.turn?.assistant_text || '').slice(0, 320),
    };
    console.log('[Checklist #2]', JSON.stringify(report.checklist.item_2_one_click_desktop_project_build));

    // =========================================================================
    // CHECKLIST #3: 1-Click Skill Create + Follow-up ("now improve it") + 0-Click Skill Use!
    // =========================================================================
    const chat3 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider, selected_model: model, tools_enabled: true, web_enabled: true }),
      })
    ).data.chat;
    const t3a = await runMeasuredTurn(
      url,
      chat3.id,
      'Create a reusable X/Twitter research & posting skill (`x-research-rc9`) saved via `ext_skill_save` that includes a self-contained bundled Python helper script `x_helper.py` (stdlib only, supports `--mode research --query "<q>"` printing a dry-run research checklist so it can be tested offline without API keys). Enable it.',
      {
        approvePolicy: (plan) => (plan?.action === 'skill_save' ? { decision: 'allow_once' } : null),
      },
    );
    addCost(t3a.turn);

    // Turn 2: Deliberately omit the word "skill" -> verify ext_skill_save is STILL offered & updates in 1 click!
    const t3b = await runMeasuredTurn(
      url,
      chat3.id,
      'now improve it by adding a `--json` flag to `x_helper.py` and saving the updated version.',
      {
        approvePolicy: (plan) => (plan?.action === 'skill_save' ? { decision: 'allow_once' } : null),
      },
    );
    addCost(t3b.turn);

    // Turn 3: Execute helper via ext_skill_run -> MUST require 0 approval popups (and 0 allow_unconfined_once)!
    const t3c = await runMeasuredTurn(
      url,
      chat3.id,
      'Run `x_helper.py` in read mode using `ext_skill_run` with `--mode research --query "local ai" --json` and show the output.',
      { approvePolicy: () => null },
    );
    addCost(t3c.turn);
    const usedSkillRunOk = t3c.tool_calls.some((tc) => tc.tool_name === 'ext_skill_run' && tc.status === 'ok');
    const t3bPrefixHit = t3b.turn?.metrics?.provider_call_breakdown?.[0]?.cached_prompt_tokens || 0;
    report.checklist.item_3_skill_create_improve_and_zero_click_run = {
      pass:
        t3a.popup_count === 1 &&
        t3a.popups[0]?.action === 'skill_save' &&
        t3b.popup_count === 1 &&
        t3b.popups[0]?.action === 'skill_save' &&
        t3c.popup_count === 0 &&
        t3c.unconfined_popup_count === 0 &&
        usedSkillRunOk,
      turn1_create_popups: t3a.popup_count,
      turn1_popups: t3a.popups,
      turn2_improve_without_word_skill_popups: t3b.popup_count,
      turn2_popups: t3b.popups,
      turn2_cached_prompt_tokens: t3bPrefixHit,
      turn3_skill_run_popups: t3c.popup_count,
      turn3_unconfined_popups: t3c.unconfined_popup_count,
      turn3_used_ext_skill_run_ok: usedSkillRunOk,
      turn3_assistant_preview: String(t3c.turn?.assistant_text || '').slice(0, 320),
    };
    console.log('[Checklist #3]', JSON.stringify(report.checklist.item_3_skill_create_improve_and_zero_click_run));

    // =========================================================================
    // CHECKLIST #4: JS-Rendered Web Test (0 host_unconfined popups!)
    // =========================================================================
    const chat4 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider, selected_model: model, tools_enabled: true, web_enabled: true }),
      })
    ).data.chat;
    const t4 = await runMeasuredTurn(
      url,
      chat4.id,
      'Give me 3 budget/cheap hotel options in Krakow for this weekend, Berlin weather tomorrow, and the current GBP to EUR exchange rate. Use web_search and web_fetch (with render_js if needed) and include sources.',
      { approvePolicy: () => null }, // Strictly 0 popups allowed!
    );
    addCost(t4.turn);
    const webCalls4 = t4.tool_calls.filter((tc) => tc.tool_name === 'web_search' || tc.tool_name === 'web_fetch');
    const headlessUsed4 = t4.tool_calls.some((tc) => tc.observation?.rendered_via_headless_browser === true);
    const ans4 = String(t4.turn?.assistant_text || '');
    const hasKrakow = /krak[oó]w/i.test(ans4);
    const hasBerlin = /berlin/i.test(ans4);
    const hasGbpEur = /gbp|eur/i.test(ans4);
    report.checklist.item_4_js_rendered_web_zero_shell_popups = {
      pass:
        t4.popup_count === 0 &&
        t4.unconfined_popup_count === 0 &&
        t4.turn?.status === 'completed' &&
        webCalls4.length >= 2 &&
        hasKrakow &&
        hasBerlin &&
        hasGbpEur,
      approval_popups: t4.popup_count,
      host_unconfined_popups: t4.unconfined_popup_count,
      turn_status: t4.turn?.status,
      web_calls_count: webCalls4.length,
      headless_browser_used: headlessUsed4,
      shell_calls_attempted: t4.tool_calls.filter((tc) => tc.tool_name === 'shell_run').length,
      covers_all_3_topics: hasKrakow && hasBerlin && hasGbpEur,
      assistant_preview: ans4.slice(0, 420),
    };
    console.log('[Checklist #4]', JSON.stringify(report.checklist.item_4_js_rendered_web_zero_shell_popups));

    report.finished_at = new Date().toISOString();
    report.total_cost_usd = Number(report.total_cost_usd.toFixed(6));
    report.all_passed = Object.values(report.checklist).every((c) => c.pass === true);
    const outPath = path.join(OUT_DIR, 'rc9_live_verification_checklist.json');
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log('\n=== SUMMARY ===');
    console.log(JSON.stringify({ all_passed: report.all_passed, provider, model, total_cost_usd: report.total_cost_usd, outPath }, null, 2));
    if (!report.all_passed) process.exitCode = 1;
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(desktopTestDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
