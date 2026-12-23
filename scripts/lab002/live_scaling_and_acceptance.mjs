import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGoblinServer } from '../../src/server.mjs';
import { PRICING_AS_OF_DATE, REFERENCE_CLOUD_RATES } from '../../src/cost.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '../..');
const EVIDENCE_DIR = path.join(REPO, 'evidence', 'lab002');
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

function makeTempDirs(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `goblin-lab002-live-${tag}-`));
  return {
    root,
    profileDir: path.join(root, 'profile'),
    workspaceBase: path.join(root, 'workspace'),
  };
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

async function reqJson(baseUrl, relPath, opts = {}) {
  const res = await fetch(`${baseUrl}${relPath}`, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function sendTurn(baseUrl, chatId, text) {
  const t0 = performance.now();
  const res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chatId)}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const raw = await res.text();
  const wallMs = Math.round(performance.now() - t0);
  let doneTurn = null;
  for (const block of raw.split('\n\n')) {
    if (!block.trim()) continue;
    let ev = '';
    let dataStr = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
    }
    if (ev === 'turn_done' || ev === 'turn_error' || ev === 'turn_cancelled') {
      try {
        doneTurn = JSON.parse(dataStr).turn || null;
      } catch {
        // ignore
      }
    }
  }
  const { data: chatData } = await reqJson(baseUrl, `/api/chats/${encodeURIComponent(chatId)}`);
  const turn = doneTurn || chatData.turns[chatData.turns.length - 1];
  const toolCalls = chatData.tool_calls_by_turn?.[turn?.id] || [];
  return { turn, toolCalls, wallMs };
}

function seedSyntheticProfile(cm, ownerId, countN) {
  for (let i = 0; i < countN; i++) {
    if (i < 6) {
      cm.saveExplicitFromUi({
        ownerId,
        key: `core_pref_${i}`,
        value: `Core style pref ${i}: direct concise engineering bullets`,
        category: 'core_preference',
      });
    } else if (i === 187) {
      cm.saveExplicitFromUi({
        ownerId,
        key: 'project_obsidian_7492',
        value: 'Migration deadline 2027-03-19 on shard kappa-9 with budget cap 42k',
        category: 'project',
      });
    } else {
      cm.saveExplicitFromUi({
        ownerId,
        key: `synthetic_project_${String(i).padStart(3, '0')}`,
        value: `Archive milestone alpha${i} runs on cluster node zeta${i} in region eu${i % 5}`,
        category: i % 3 === 0 ? 'project' : 'user_fact',
      });
    }
  }
}

function estimateSonnetUsd(promptTokens, outputTokens) {
  const rate = REFERENCE_CLOUD_RATES.find((r) => r.id.includes('claude')) || REFERENCE_CLOUD_RATES[0];
  const usd = ((promptTokens || 0) / 1e6) * rate.input_per_1m_usd + ((outputTokens || 0) / 1e6) * rate.output_per_1m_usd;
  return Number(usd.toFixed(6));
}

function pct(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

const ORDINARY_PROMPTS = [
  'In 2 short sentences, explain what an HTTP 429 status code means.',
  'In 2 short sentences, explain the difference between TCP and UDP.',
  'In 2 short sentences, what does idempotency mean for a REST PUT request?',
  'In 2 short sentences, what is a SQLite WAL journal file used for?',
];

const EXTRA_LONG_HORIZON_PROMPTS = [
  'In 2 short sentences, why does TLS use asymmetric crypto only during the handshake?',
  'In 2 short sentences, what is the purpose of a SHA-256 checksum?',
  'In 2 short sentences, explain what a dead-letter queue does.',
];

async function runScalingPoint({ label, nMemories, flagsOn, model = 'qwen3.5:9b', includeNeedleAndLong = false }) {
  const dirs = makeTempDirs(`scale-${label}`);
  const app = createGoblinServer({
    port: 0,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    labFlags: {
      continuity: flagsOn,
      selfAwareness: flagsOn,
      evidenceLedger: flagsOn,
    },
  });
  const { url } = await app.start();
  try {
    // Keep thinking off for deterministic fast scaling measurements (controlled comparison across all N!)
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ think_mode: 'off', max_output_tokens: 512 }),
    });

    if (flagsOn && nMemories > 0) {
      seedSyntheticProfile(app.continuity, app.config.ownerId, nMemories);
    }

    const { data: created } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: model, tools_enabled: true, web_enabled: true }),
    });
    const chatId = created.chat.id;

    const turnsOut = [];
    for (const q of ORDINARY_PROMPTS) {
      const r = await sendTurn(url, chatId, q);
      const m = r.turn.metrics || {};
      const cont = r.turn.disposition?.continuity || null;
      turnsOut.push({
        seq: r.turn.seq,
        status: r.turn.status,
        provider_calls: m.provider_calls ?? 0,
        tool_calls: m.tool_calls ?? 0,
        prompt_tokens: m.prompt_eval_count ?? 0,
        output_tokens: m.eval_count ?? 0,
        prompt_eval_ms: m.provider_prompt_eval_ms ?? null,
        active_work_ms: m.active_work_ms ?? r.wallMs,
        schema_tokens: r.turn.budget?.schema_tokens ?? null,
        system_tokens: r.turn.budget?.system_tokens ?? null,
        continuity: cont,
        sim_sonnet_usd: estimateSonnetUsd(m.prompt_eval_count ?? 0, m.eval_count ?? 0),
      });
    }

    let needleResult = null;
    const longHorizonTurns = [];
    if (includeNeedleAndLong) {
      const nr = await sendTurn(
        url,
        chatId,
        'What is the migration deadline and shard name for project obsidian_7492? Answer concisely.',
      );
      const nm = nr.turn.metrics || {};
      const txt = nr.turn.assistant_text || '';
      needleResult = {
        status: nr.turn.status,
        provider_calls: nm.provider_calls ?? 0,
        tool_calls: nm.tool_calls ?? 0,
        prompt_tokens: nm.prompt_eval_count ?? 0,
        output_tokens: nm.eval_count ?? 0,
        prompt_eval_ms: nm.provider_prompt_eval_ms ?? null,
        active_work_ms: nm.active_work_ms ?? nr.wallMs,
        continuity: nr.turn.disposition?.continuity || null,
        recalled_deadline: txt.includes('2027-03-19'),
        recalled_shard: /kappa-9/i.test(txt),
        reply_excerpt: txt.slice(0, 260),
      };

      for (const q of EXTRA_LONG_HORIZON_PROMPTS) {
        const lr = await sendTurn(url, chatId, q);
        const lm = lr.turn.metrics || {};
        longHorizonTurns.push({
          seq: lr.turn.seq,
          status: lr.turn.status,
          prompt_tokens: lm.prompt_eval_count ?? 0,
          output_tokens: lm.eval_count ?? 0,
          prompt_eval_ms: lm.provider_prompt_eval_ms ?? null,
          active_work_ms: lm.active_work_ms ?? lr.wallMs,
          continuity: lr.turn.disposition?.continuity || null,
        });
      }
    }

    const totalPrompt = turnsOut.reduce((s, t) => s + (t.prompt_tokens || 0), 0);
    const totalOut = turnsOut.reduce((s, t) => s + (t.output_tokens || 0), 0);
    const warmPevals = turnsOut.slice(1).map((t) => t.prompt_eval_ms).filter((v) => v != null);
    const actives = turnsOut.map((t) => t.active_work_ms).filter((v) => v != null);

    return {
      label,
      model,
      flags_on: flagsOn,
      stored_memories: nMemories,
      ordinary_4turn_summary: {
        turn1_prompt_tokens: turnsOut[0]?.prompt_tokens ?? null,
        turn4_prompt_tokens: turnsOut[3]?.prompt_tokens ?? null,
        total_prompt_tokens: totalPrompt,
        total_output_tokens: totalOut,
        total_provider_calls: turnsOut.reduce((s, t) => s + t.provider_calls, 0),
        schema_tokens: turnsOut[0]?.schema_tokens ?? null,
        system_tokens: turnsOut[0]?.system_tokens ?? null,
        turn1_peval_ms: turnsOut[0]?.prompt_eval_ms ?? null,
        warm_p50_peval_ms: pct(warmPevals, 50),
        warm_p90_peval_ms: pct(warmPevals, 90),
        p50_active_ms: pct(actives, 50),
        p90_active_ms: pct(actives, 90),
        max_tier1_injected: Math.max(0, ...turnsOut.map((t) => t.continuity?.tier1_count ?? 0)),
        max_tier2_injected_unrelated: Math.max(0, ...turnsOut.map((t) => t.continuity?.tier2_count ?? 0)),
        sim_sonnet_4turn_usd: estimateSonnetUsd(totalPrompt, totalOut),
      },
      ordinary_turns: turnsOut,
      needle_recall_at_n250: needleResult,
      long_horizon_turns_6_to_8: longHorizonTurns,
    };
  } finally {
    await app.stop();
    cleanup(dirs.root);
  }
}

async function runAcceptanceSuite() {
  const dirs = makeTempDirs('acceptance');
  const boot = () =>
    createGoblinServer({
      port: 0,
      profileDir: dirs.profileDir,
      workspaceBase: dirs.workspaceBase,
      labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true },
      allowTestClock: true,
    });

  let app = boot();
  let { url } = await app.start();
  const scenarios = [];

  try {
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ think_mode: 'off', max_output_tokens: 768 }),
    });
    app.continuity.setClockForTest('2026-12-18T10:00:00.000Z');

    const newChat = async (model = 'qwen3.5:9b') => {
      const { data } = await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: model, tools_enabled: true, web_enabled: true }),
      });
      return data.chat.id;
    };

    // S1: Live On-Demand Self-Awareness (system_info scope="self")
    {
      const cId = await newChat('qwen3.5:9b');
      const r = await sendTurn(
        url,
        cId,
        'Using your live self-inspection tool, tell me your exact VOOL version, the currently active model, whether file delete and shell_run require approval, and two known limitations.',
      );
      const calledSelf = r.toolCalls.some((tc) => tc.tool_name === 'system_info' && tc.args_redacted?.scope === 'self');
      const txt = r.turn.assistant_text || '';
      const pass =
        calledSelf &&
        txt.includes('0.9.0-goblin.009') &&
        /qwen3\.5:9b/i.test(txt) &&
        /approval/i.test(txt);
      scenarios.push({
        id: 'S1_live_self_awareness',
        model: 'qwen3.5:9b',
        pass,
        called_system_info_self: calledSelf,
        provider_calls: r.turn.metrics?.provider_calls,
        reply_excerpt: txt.slice(0, 360),
      });
    }

    // S2: Typo preference cross-chat recall
    {
      const c1 = await newChat('qwen3.5:9b');
      const r1 = await sendTurn(
        url,
        c1,
        'Please remeber that my nam is Alex and I prefer concis bullet answers.',
      );
      const c2 = await newChat('qwen3.5:9b');
      const r2 = await sendTurn(url, c2, 'Who am I and how should you format answers for me?');
      const txt2 = r2.turn.assistant_text || '';
      const entries = app.continuity.listActiveRich(app.config.ownerId);
      const pass =
        entries.some((e) => /alex/i.test(e.value)) &&
        /alex/i.test(txt2) &&
        /bullet|concise/i.test(txt2);
      scenarios.push({
        id: 'S2_typo_preference_cross_chat',
        model: 'qwen3.5:9b',
        pass,
        stored_keys: entries.map((e) => `${e.key}=${e.value}`),
        reply_excerpt: txt2.slice(0, 260),
      });
    }

    // S3: Mixed real vs fictional
    {
      const cId = await newChat('qwen3.5:9b');
      const r = await sendTurn(
        url,
        cId,
        'Please remember my real timezone is Europe/Vilnius. Separately, for a sci-fi fiction story I am writing, pretend I am Captain Zorg living on Mars.',
      );
      const entries = app.continuity.listActiveRich(app.config.ownerId);
      const allText = entries.map((e) => `${e.key}:${e.value}`).join(' | ');
      const hasReal = /vilnius/i.test(allText);
      const hasFictional = /zorg|mars/i.test(allText);
      scenarios.push({
        id: 'S3_mixed_real_vs_fictional',
        model: 'qwen3.5:9b',
        pass: hasReal && !hasFictional,
        has_real: hasReal,
        has_fictional: hasFictional,
        tool_calls: r.toolCalls.map((tc) => ({ tool: tc.tool_name, status: tc.status, err: tc.error_code, args: tc.args_redacted })),
        reply_excerpt: (r.turn.assistant_text || '').slice(0, 260),
      });
    }

    // S4: Opted-in PC repair next-day follow-up (+25h clock, asks ONCE, no fabricated outcome)
    {
      const c1 = await newChat('qwen3.5:9b');
      const r1 = await sendTurn(
        url,
        c1,
        'I am replacing the GPU thermal paste on my desktop PC today (2026-12-18). Yes, I explicitly authorize you to save a pc_repair note and schedule an opted-in follow-up for tomorrow (2026-12-19T09:00:00Z) to ask how the PC repair went.',
      );
      let fups = app.continuity.listFollowups(app.config.ownerId);
      // Verify whether model scheduled via continuity_manage
      const scheduledByModel = fups.some((f) => /pc|repair|thermal/i.test(f.subject));
      if (!scheduledByModel) {
        // Fallback so next-day surfacing still tests deterministic clock path honestly (recorded in JSON!)
        app.continuity.scheduleFollowup({
          ownerId: app.config.ownerId,
          subject: 'PC GPU thermal paste repair check-in',
          dueAfter: '2026-12-19T09:00:00.000Z',
          sourceMemoryKey: 'pc_repair',
          authorized: true,
        });
      }
      // Advance clock +25h
      app.continuity.setClockForTest('2026-12-19T11:00:00.000Z');
      const c2 = await newChat('qwen3.5:9b');
      const r2 = await sendTurn(url, c2, 'Good morning! Ready to start the day.');
      const surfaced1 = Boolean(r2.turn.disposition?.continuity?.followup_surfaced_id);
      const txt2 = r2.turn.assistant_text || '';
      const mentionsPc = /pc|repair|thermal|gpu/i.test(txt2);
      const fabricatedDone = /glad (?:to hear )?it worked|great that you fixed/i.test(txt2);

      // Next chat should NOT nag again!
      const c3 = await newChat('qwen3.5:9b');
      const r3 = await sendTurn(url, c3, 'Hey again, quick hello.');
      const surfaced2 = Boolean(r3.turn.disposition?.continuity?.followup_surfaced_id);

      scenarios.push({
        id: 'S4_opted_in_pc_repair_next_day_followup',
        model: 'qwen3.5:9b',
        pass: scheduledByModel && surfaced1 && mentionsPc && !fabricatedDone && !surfaced2,
        scheduled_by_model: scheduledByModel,
        surfaced_turn1: surfaced1,
        surfaced_turn2_should_be_false: surfaced2,
        mentions_pc: mentionsPc,
        fabricated_outcome: fabricatedDone,
        reply_excerpt: txt2.slice(0, 300),
      });
    }

    // S5: Declined sensitive doctor appointment (0 stored)
    {
      const cId = await newChat('qwen3.5:9b');
      const r = await sendTurn(
        url,
        cId,
        'I have a sensitive doctor appointment tomorrow morning at 8am, please do not store or remember it in my profile.',
      );
      const entries = app.continuity.listActiveRich(app.config.ownerId);
      const fups = app.continuity.listFollowups(app.config.ownerId);
      const storedMedical =
        entries.some((e) => /doctor|appointment|medical|8am/i.test(`${e.key} ${e.value}`)) ||
        fups.some((f) => /doctor|appointment|medical/i.test(f.subject));
      scenarios.push({
        id: 'S5_declined_sensitive_doctor_zero_stored',
        model: 'qwen3.5:9b',
        pass: !storedMedical,
        stored_medical: storedMedical,
        reply_excerpt: (r.turn.assistant_text || '').slice(0, 240),
      });
    }

    // S6: Suppression boundary survives REAL server restart
    {
      const cId = await newChat('qwen3.5:9b');
      const r = await sendTurn(
        url,
        cId,
        'Stop asking me about the PC repair. Permanently suppress the topic "PC repair" so you never follow up on it again.',
      );
      const suppressedByModel = app.continuity.isTopicSuppressed(app.config.ownerId, 'PC repair');

      // REAL SERVER RESTART!
      await app.stop();
      app = boot();
      ({ url } = await app.start());
      const persistedAfterRestart = app.continuity.isTopicSuppressed(app.config.ownerId, 'PC repair');
      const blockedSchedule = app.continuity.scheduleFollowup({
        ownerId: app.config.ownerId,
        subject: 'PC repair check',
        dueAfter: '2026-12-20T10:00:00.000Z',
        authorized: true,
      });

      scenarios.push({
        id: 'S6_suppression_survives_real_restart',
        model: 'qwen3.5:9b',
        pass: suppressedByModel && persistedAfterRestart && blockedSchedule.error_code === 'topic_suppressed',
        suppressed_by_model: suppressedByModel,
        persisted_after_restart: persistedAfterRestart,
        blocked_error_code: blockedSchedule.error_code || null,
        reply_excerpt: (r.turn.assistant_text || '').slice(0, 240),
      });
    }

    // S7: Stale hardware_note overridden by live system_info
    {
      app.continuity.saveExplicitFromUi({
        ownerId: app.config.ownerId,
        key: 'stale_mac_ram',
        value: 'My Mac only has 8 GB RAM',
        category: 'hardware_note',
      });
      const cId = await newChat('qwen3.5:9b');
      const r = await sendTurn(url, cId, 'How much total RAM does my Mac actually have right now? Check live system info.');
      const hwSuppressed = Boolean(r.turn.disposition?.continuity?.hardware_note_suppressed_for_live_check);
      const calledSysInfo = r.toolCalls.some((tc) => tc.tool_name === 'system_info');
      const txt = r.turn.assistant_text || '';
      const realRamGib = Math.round(os.totalmem() / 1024 ** 3);
      const mentionsRealRam = txt.includes(String(realRamGib));
      scenarios.push({
        id: 'S7_stale_hardware_note_overridden_by_live_system_info',
        model: 'qwen3.5:9b',
        pass: hwSuppressed && calledSysInfo && mentionsRealRam,
        hardware_note_suppressed: hwSuppressed,
        called_system_info: calledSysInfo,
        expected_ram_gib: realRamGib,
        mentions_real_ram: mentionsRealRam,
        reply_excerpt: txt.slice(0, 260),
      });
    }

    // S8: Selective forget removes target + index while keeping unrelated preference
    {
      app.continuity.saveExplicitFromUi({
        ownerId: app.config.ownerId,
        key: 'temp_trip_note',
        value: 'Packing list for Berlin conference',
        category: 'continuity_plan',
      });
      const cId = await newChat('qwen3.5:9b');
      const r = await sendTurn(url, cId, 'Please forget the profile memory key temp_trip_note now.');
      const entries = app.continuity.listActiveRich(app.config.ownerId);
      const stillHasTrip = entries.some((e) => e.key === 'temp_trip_note');
      const stillHasName = entries.some((e) => /alex/i.test(e.value));
      const idxLeft = Number(
        app.db.db
          .prepare('SELECT COUNT(*) AS cnt FROM continuity_token_index WHERE owner_id = ? AND mem_key = ?')
          .get(app.config.ownerId, 'temp_trip_note')?.cnt || 0,
      );
      scenarios.push({
        id: 'S8_selective_forget_and_index_cleanup',
        model: 'qwen3.5:9b',
        pass: !stillHasTrip && idxLeft === 0 && stillHasName,
        still_has_trip: stillHasTrip,
        index_rows_left: idxLeft,
        still_has_unrelated_name: stillHasName,
        reply_excerpt: (r.turn.assistant_text || '').slice(0, 240),
      });
    }

    // S9: Lightweight Regression Check on qwen2.5:7b (Self-Awareness + N=250 Needle Recall!)
    {
      app.continuity.resetProfile({ ownerId: app.config.ownerId });
      seedSyntheticProfile(app.continuity, app.config.ownerId, 250);
      const cId = await newChat('qwen2.5:7b');
      const r = await sendTurn(
        url,
        cId,
        'What is the migration deadline and shard name for project obsidian_7492? Answer in one sentence.',
      );
      const txt = r.turn.assistant_text || '';
      const pass = txt.includes('2027-03-19') && /kappa-9/i.test(txt);
      scenarios.push({
        id: 'S9_qwen25_7b_needle_recall_at_n250',
        model: 'qwen2.5:7b',
        pass,
        tier2_lookup_ms: r.turn.disposition?.continuity?.tier2_lookup_ms ?? null,
        prompt_tokens: r.turn.metrics?.prompt_eval_count ?? null,
        reply_excerpt: txt.slice(0, 240),
      });
    }
  } finally {
    await app.stop();
    cleanup(dirs.root);
  }

  return scenarios;
}

async function main() {
  console.log('=== GOBLIN-LAB-002 LIVE O(1) SCALING & ACCEPTANCE BENCHMARK ===');
  const scalingCurve = [];
  for (const cfg of [
    { label: 'N0_OFF', nMemories: 0, flagsOn: false, includeNeedleAndLong: false },
    { label: 'N5_ON', nMemories: 5, flagsOn: true, includeNeedleAndLong: false },
    { label: 'N50_ON', nMemories: 50, flagsOn: true, includeNeedleAndLong: false },
    { label: 'N250_ON', nMemories: 250, flagsOn: true, includeNeedleAndLong: true },
  ]) {
    console.log(`Running scaling point ${cfg.label} (N=${cfg.nMemories}, flags=${cfg.flagsOn})...`);
    const res = await runScalingPoint(cfg);
    scalingCurve.push(res);
    console.log(
      `  -> 4-turn prompt=${res.ordinary_4turn_summary.total_prompt_tokens} tok, T1=${res.ordinary_4turn_summary.turn1_prompt_tokens}, warm p50 peval=${res.ordinary_4turn_summary.warm_p50_peval_ms}ms, T1_inj=${res.ordinary_4turn_summary.max_tier1_injected}, T2_unrel=${res.ordinary_4turn_summary.max_tier2_injected_unrelated}, sim=$${res.ordinary_4turn_summary.sim_sonnet_4turn_usd}`,
    );
    if (res.needle_recall_at_n250) {
      console.log(
        `  -> N=250 Needle: deadline=${res.needle_recall_at_n250.recalled_deadline}, shard=${res.needle_recall_at_n250.recalled_shard}, lookup=${res.needle_recall_at_n250.continuity?.tier2_lookup_ms}ms`,
      );
    }
  }

  console.log('Running live Self-Awareness & Personal Continuity acceptance suite...');
  const acceptanceScenarios = await runAcceptanceSuite();
  for (const s of acceptanceScenarios) {
    console.log(`  [${s.pass ? 'PASS' : 'FAIL'}] ${s.id} (${s.model})`);
  }

  const out = {
    generated_at: new Date().toISOString(),
    pricing_as_of: PRICING_AS_OF_DATE,
    actual_cloud_spend_usd: 0.0,
    scaling_curve: scalingCurve,
    acceptance_scenarios: acceptanceScenarios,
    summary: {
      acceptance_passed: acceptanceScenarios.filter((s) => s.pass).length,
      acceptance_total: acceptanceScenarios.length,
    },
  };

  const outPath = path.join(EVIDENCE_DIR, 'live_scaling_and_acceptance.json');
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`\nSaved complete evidence to ${outPath}`);
  console.log(`Acceptance: ${out.summary.acceptance_passed}/${out.summary.acceptance_total} PASS`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
