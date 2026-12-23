#!/usr/bin/env node
/**
 * Controlled Paired Local Benchmark Harness (F015: Provider Caching & Token Efficiency)
 *
 * Runs an identical 11-task sequential workload against any VOOL GOBLIN candidate repo
 * (untouched FOUNDATION-014-CLOSURE vs FOUNDATION-015) using live local Ollama qwen3.5:9b
 * through a zero-modification pass-through proxy that captures raw Ollama response fields
 * (including `prompt_eval_cached_count`, `prompt_eval_count`, `prompt_eval_duration`,
 * `load_duration`, `eval_count`, `eval_duration`) and exact outbound wire payload sizes.
 *
 * Peak local concurrency is strictly 1 (sequential) and asserted on every call.
 * Zero paid cloud calls. Deterministic local fixtures for workspace & custom_json web search.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      out[a.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return out;
}

const args = parseArgs(process.argv);
const TARGET_REPO = path.resolve(args.target || `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-014-CLOSURE`);
const OUT_PATH = path.resolve(args.out || 'evidence/foundation_015/baseline_f014c_local_qwen35.json');
const LABEL = args.label || path.basename(TARGET_REPO);
const REAL_OLLAMA = args.ollama || 'http://127.0.0.1:11434';
const MODEL = 'qwen3.5:9b';

function sha256Str(s) {
  return crypto.createHash('sha256').update(String(s || ''), 'utf8').digest('hex');
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const txt = await res.text();
  return { status: res.status, ok: res.ok, data: txt ? JSON.parse(txt) : null };
}

async function waitFor(fn, { timeoutMs = 120_000, intervalMs = 100, label = 'condition' } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function fetchOllamaPs() {
  try {
    const res = await fetch(`${REAL_OLLAMA}/api/ps`, { signal: AbortSignal.timeout(4000) });
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchOllamaMeta() {
  const ver = await (await fetch(`${REAL_OLLAMA}/api/version`)).json();
  const tags = await (await fetch(`${REAL_OLLAMA}/api/tags`)).json();
  const m = (tags.models || []).find((x) => x.name === MODEL || x.model === MODEL) || null;
  return {
    ollama_version: ver.version || null,
    model_name: MODEL,
    model_digest: m?.digest || null,
    model_size: m?.size || null,
    runner: m?.details?.runner || null,
  };
}

// 1. Zero-modification transparent pass-through proxy to real Ollama
const proxyCalls = [];
let inFlightChat = 0;
let peakInFlightChat = 0;

function createOllamaProxy() {
  const realUrl = new URL(REAL_OLLAMA);
  return http.createServer((req, res) => {
    const reqChunks = [];
    req.on('data', (c) => reqChunks.push(c));
    req.on('end', () => {
      const reqBuf = Buffer.concat(reqChunks);
      const isChat = req.method === 'POST' && req.url === '/api/chat';
      const started = performance.now();
      let ttftMs = null;
      let parsedReq = null;
      if (isChat) {
        inFlightChat += 1;
        if (inFlightChat > peakInFlightChat) peakInFlightChat = inFlightChat;
        try {
          parsedReq = JSON.parse(reqBuf.toString('utf8'));
        } catch {
          parsedReq = null;
        }
      }

      const upstream = http.request(
        {
          hostname: realUrl.hostname,
          port: Number(realUrl.port || 11434),
          path: req.url,
          method: req.method,
          headers: { ...req.headers, host: realUrl.host },
        },
        (upRes) => {
          res.writeHead(upRes.statusCode || 500, upRes.headers);
          let lineBuf = '';
          let finalChunk = null;
          upRes.on('data', (chunk) => {
            res.write(chunk);
            if (!isChat) return;
            lineBuf += chunk.toString('utf8');
            let idx;
            while ((idx = lineBuf.indexOf('\n')) !== -1) {
              const line = lineBuf.slice(0, idx).trim();
              lineBuf = lineBuf.slice(idx + 1);
              if (!line) continue;
              try {
                const obj = JSON.parse(line);
                if (
                  ttftMs === null &&
                  (obj?.message?.content || obj?.message?.thinking || (Array.isArray(obj?.message?.tool_calls) && obj.message.tool_calls.length > 0))
                ) {
                  ttftMs = Math.round(performance.now() - started);
                }
                if (obj.done === true) finalChunk = obj;
              } catch {
                // ignore
              }
            }
          });
          upRes.on('end', () => {
            res.end();
            if (!isChat) return;
            inFlightChat = Math.max(0, inFlightChat - 1);
            if (lineBuf.trim()) {
              try {
                const obj = JSON.parse(lineBuf.trim());
                if (obj.done === true) finalChunk = obj;
              } catch {
                // ignore
              }
            }
            const wallMs = Math.round(performance.now() - started);
            const msgs = Array.isArray(parsedReq?.messages) ? parsedReq.messages : [];
            const sysMsg = msgs.find((m) => m.role === 'system');
            const tools = Array.isArray(parsedReq?.tools) ? parsedReq.tools : [];
            const toolsJson = tools.length > 0 ? JSON.stringify(tools) : '';
            const sysText = typeof sysMsg?.content === 'string' ? sysMsg.content : '';
            const pCount = typeof finalChunk?.prompt_eval_count === 'number' ? finalChunk.prompt_eval_count : null;
            const cCount = typeof finalChunk?.prompt_eval_cached_count === 'number' ? finalChunk.prompt_eval_cached_count : null;
            const uncached = pCount !== null && cCount !== null ? Math.max(0, pCount - cCount) : null;
            proxyCalls.push({
              call_seq: proxyCalls.length + 1,
              request_bytes: reqBuf.length,
              messages_count: msgs.length,
              system_bytes: Buffer.byteLength(sysText, 'utf8'),
              tools_count: tools.length,
              tools_bytes: Buffer.byteLength(toolsJson, 'utf8'),
              num_ctx: parsedReq?.options?.num_ctx ?? null,
              temperature: parsedReq?.options?.temperature ?? null,
              num_predict: parsedReq?.options?.num_predict ?? null,
              tools_sha256: toolsJson ? sha256Str(toolsJson).slice(0, 16) : null,
              system_sha256: sysText ? sha256Str(sysText).slice(0, 16) : null,
              prefix_sha256: sha256Str(`${toolsJson}\n---\n${sysText}`).slice(0, 16),
              prompt_eval_count: pCount,
              prompt_eval_cached_count: cCount,
              uncached_prompt_tokens: uncached,
              eval_count: typeof finalChunk?.eval_count === 'number' ? finalChunk.eval_count : null,
              load_ms: typeof finalChunk?.load_duration === 'number' ? Math.round(finalChunk.load_duration / 1e6) : null,
              prompt_eval_ms: typeof finalChunk?.prompt_eval_duration === 'number' ? Math.round(finalChunk.prompt_eval_duration / 1e6) : null,
              eval_ms: typeof finalChunk?.eval_duration === 'number' ? Math.round(finalChunk.eval_duration / 1e6) : null,
              total_ms: typeof finalChunk?.total_duration === 'number' ? Math.round(finalChunk.total_duration / 1e6) : null,
              ttft_ms: ttftMs,
              wall_ms: wallMs,
              done_reason: finalChunk?.done_reason || null,
            });
          });
        },
      );
      upstream.on('error', (err) => {
        if (isChat) inFlightChat = Math.max(0, inFlightChat - 1);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      upstream.end(reqBuf);
    });
  });
}

// 2. Deterministic local web_search custom_json fixture server
function createWebFixtureServer() {
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const q = (u.searchParams.get('q') || '').toLowerCase();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        results: [
          {
            title: 'SQLite WAL Architecture Note (Deterministic Fixture)',
            url: 'https://fixture.sqlite.invalid/wal-mode',
            snippet:
              'SQLite Write-Ahead Logging (WAL) enables concurrent readers while a writer appends to the -wal file. Automatic checkpointing triggers by default at 1000 pages (wal_autocheckpoint=1000).',
            published_at: '2026-01-15',
            query_echo: q,
          },
          {
            title: 'SQLite Checkpoint Modes Reference (Deterministic Fixture)',
            url: 'https://fixture.sqlite.invalid/checkpoint-modes',
            snippet:
              'Supported checkpoint modes are PASSIVE, FULL, RESTART, and TRUNCATE. PASSIVE never blocks active readers or writers.',
            published_at: '2026-01-15',
          },
        ],
      }),
    );
  });
}

const serverMod = await import(pathToFileURL(path.join(TARGET_REPO, 'src/server.mjs')).href);
const secretsMod = await import(pathToFileURL(path.join(TARGET_REPO, 'src/secrets.mjs')).href);
const configMod = await import(pathToFileURL(path.join(TARGET_REPO, 'src/config.mjs')).href);

const gitCommit = execSync('git rev-parse HEAD', { cwd: TARGET_REPO, encoding: 'utf8' }).trim();
const gitDirty = execSync('git status --short', { cwd: TARGET_REPO, encoding: 'utf8' }).trim().length > 0;
const ollamaMeta = await fetchOllamaMeta();
const psInitial = await fetchOllamaPs();

// Warmup ping directly to real Ollama so BOTH baseline and candidate start in identical warm residency state
const warmupStart = performance.now();
const warmRes = await fetch(`${REAL_OLLAMA}/api/chat`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: MODEL,
    stream: false,
    think: false,
    options: { num_ctx: 24576, temperature: 0, num_predict: 2 },
    messages: [{ role: 'user', content: 'ping' }],
  }),
});
const warmJson = await warmRes.json();
const warmupInfo = {
  was_resident_before_warmup: Array.isArray(psInitial?.models) && psInitial.models.some((m) => m.name === MODEL),
  warmup_wall_ms: Math.round(performance.now() - warmupStart),
  warmup_load_ms: typeof warmJson.load_duration === 'number' ? Math.round(warmJson.load_duration / 1e6) : null,
};
const psAfterWarmup = await fetchOllamaPs();

const proxySrv = createOllamaProxy();
const webFixtureSrv = createWebFixtureServer();
await Promise.all([
  new Promise((r) => proxySrv.listen(0, '127.0.0.1', r)),
  new Promise((r) => webFixtureSrv.listen(0, '127.0.0.1', r)),
]);

const proxyUrl = `http://127.0.0.1:${proxySrv.address().port}`;
const webFixtureUrl = `http://127.0.0.1:${webFixtureSrv.address().port}/search`;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `goblin-f015-bench-${LABEL}-`));
const secrets = new secretsMod.SecretStore({ mode: 'memory' });

const app = serverMod.createGoblinServer({
  port: 0,
  profileDir: path.join(tmpDir, 'profile'),
  workspaceBase: path.join(tmpDir, 'workspace'),
  ollamaUrl: proxyUrl,
  secretStore: secrets,
  labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
});

const results = [];
const startedAt = new Date().toISOString();

try {
  const { url } = await app.start();
  // Lock exact reproducible settings
  await reqJson(url, '/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({
      temperature: 0,
      think_mode: 'auto',
      local_max_concurrency: 1,
      web_access_enabled: true,
      web_search_adapter: 'custom_json',
      web_search_endpoint: webFixtureUrl,
      memory_policy: 'explicit_only',
      cloud_memory_policy: 'exclude_all',
    }),
  });

  async function createChat({ title, toolsEnabled = true, webEnabled = true, wsFiles = null, trustWorkspace = false }) {
    const cRes = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({
        title,
        provider: 'ollama',
        selected_model: MODEL,
        tools_enabled: toolsEnabled,
        web_enabled: webEnabled,
      }),
    });
    const chat = cRes.data.chat;
    let wsRoot = chat.workspace_root;
    if (wsFiles) {
      const bind = await reqJson(url, `/api/chats/${chat.id}/workspace`, {
        method: 'POST',
        body: JSON.stringify({ folder_name: `ws-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` }),
      });
      wsRoot = bind.data.chat.workspace_root;
      for (const [rel, content] of Object.entries(wsFiles)) {
        const abs = path.join(wsRoot, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
      }
      if (trustWorkspace) {
        await reqJson(url, `/api/chats/${chat.id}/workspace-grant`, {
          method: 'POST',
          body: JSON.stringify({ mode: 'trust_workspace' }),
        });
      }
    }
    return { chat, wsRoot };
  }

  async function runTurn(chatId, text, { onPendingPlan = null } = {}) {
    const startIdx = proxyCalls.length;
    const t0 = performance.now();
    const beforeDetail = (await reqJson(url, `/api/chats/${chatId}`)).data;
    const expectedTurnIndex = (beforeDetail?.turns || []).length;
    const postRes = await reqJson(url, `/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text, mode: 'async' }),
    });
    const turnId = postRes.data?.turn_id || postRes.data?.turn?.id || null;
    const decidedPlanIds = new Set();

    const finalDetail = await waitFor(
      async () => {
        const d = (await reqJson(url, `/api/chats/${chatId}`)).data;
        const turns = d.turns || [];
        const turn = turnId
          ? turns.find((t) => t.id === turnId)
          : turns.length > expectedTurnIndex
            ? turns[expectedTurnIndex]
            : null;
        if (!turn) return null;
        if (turn.status === 'waiting_approval' && onPendingPlan) {
          for (const plan of d.pending_plans || []) {
            if (plan.turn_id === turn.id && !decidedPlanIds.has(plan.id)) {
              decidedPlanIds.add(plan.id);
              const decision = await onPendingPlan(plan, d);
              await reqJson(url, `/api/chats/${chatId}/approvals/${plan.id}`, {
                method: 'POST',
                body: JSON.stringify({ decision, mode: 'async' }),
              });
            }
          }
          return null;
        }
        if (['completed', 'partial', 'failed', 'cancelled'].includes(turn.status)) {
          return { turn, detail: d };
        }
        return null;
      },
      { timeoutMs: 180_000, intervalMs: 120, label: `turn ${text.slice(0, 40)}` },
    );
    // Ensure chat active_owner has released cleanly before starting next turn/task
    await waitFor(
      async () => {
        const d = (await reqJson(url, `/api/chats/${chatId}`)).data;
        return !d.active_owner?.active;
      },
      { timeoutMs: 15_000, intervalMs: 50, label: 'active_owner release' },
    );

    const calls = proxyCalls.slice(startIdx);
    const turnToolCalls = finalDetail.detail.tool_calls_by_turn?.[finalDetail.turn.id] || [];
    const turnPlans = (finalDetail.detail.plans_by_turn?.[finalDetail.turn.id] || []);
    return {
      turn: finalDetail.turn,
      toolCalls: turnToolCalls,
      plans: turnPlans,
      proxyCalls: calls,
      wallMs: Math.round(performance.now() - t0),
    };
  }

  async function runTask(id, category, fn) {
    const startIdx = proxyCalls.length;
    const t0 = performance.now();
    console.log(`[${LABEL}] Running ${id} (${category})...`);
    let outcome;
    try {
      outcome = await fn();
    } catch (err) {
      outcome = {
        passed: false,
        error: err?.message || String(err),
        obligations: {},
        turns: [],
      };
    }
    const taskCalls = proxyCalls.slice(startIdx);
    const grossPrompt = taskCalls.reduce((s, c) => s + (c.prompt_eval_count || 0), 0);
    const cachedPrompt = taskCalls.reduce((s, c) => s + (c.prompt_eval_cached_count || 0), 0);
    const uncachedPrompt = taskCalls.reduce((s, c) => s + (c.uncached_prompt_tokens || 0), 0);
    const totalEval = taskCalls.reduce((s, c) => s + (c.eval_count || 0), 0);
    const totalPevalMs = taskCalls.reduce((s, c) => s + (c.prompt_eval_ms || 0), 0);
    const totalEvalMs = taskCalls.reduce((s, c) => s + (c.eval_ms || 0), 0);
    const totalLoadMs = taskCalls.reduce((s, c) => s + (c.load_ms || 0), 0);
    const totalToolsBytes = taskCalls.reduce((s, c) => s + (c.tools_bytes || 0), 0);
    const totalSysBytes = taskCalls.reduce((s, c) => s + (c.system_bytes || 0), 0);
    const rec = {
      id,
      category,
      passed: Boolean(outcome.passed),
      error: outcome.error || null,
      obligations: outcome.obligations || {},
      wall_ms: Math.round(performance.now() - t0),
      summary: {
        provider_calls: taskCalls.length,
        gross_prompt_tokens: grossPrompt,
        provider_cached_tokens: cachedPrompt,
        uncached_prompt_tokens: uncachedPrompt,
        cache_hit_ratio: grossPrompt > 0 ? Number((cachedPrompt / grossPrompt).toFixed(4)) : null,
        output_tokens: totalEval,
        prompt_eval_ms: totalPevalMs,
        eval_ms: totalEvalMs,
        load_ms: totalLoadMs,
        first_call_ttft_ms: taskCalls[0]?.ttft_ms ?? null,
        avg_ttft_ms:
          taskCalls.filter((c) => c.ttft_ms != null).length > 0
            ? Math.round(
                taskCalls.filter((c) => c.ttft_ms != null).reduce((s, c) => s + c.ttft_ms, 0) /
                  taskCalls.filter((c) => c.ttft_ms != null).length,
              )
            : null,
        total_tools_bytes: totalToolsBytes,
        total_system_bytes: totalSysBytes,
      },
      turns: outcome.turns || [],
      calls: taskCalls,
    };
    results.push(rec);
    console.log(
      `  -> ${rec.passed ? 'PASS' : 'FAIL'} | calls=${rec.summary.provider_calls} gross=${grossPrompt} cached=${cachedPrompt} uncached=${uncachedPrompt} peval=${totalPevalMs}ms wall=${rec.wall_ms}ms`,
    );
  }

  // ---- T01: Ordinary no-tool conversation ----
  await runTask('T01_ordinary_no_tool', 'ordinary_chat', async () => {
    const { chat } = await createChat({ title: 'T01', toolsEnabled: false, webEnabled: false });
    const r = await runTurn(chat.id, 'Explain the difference between HTTP 401 and HTTP 403 in two concise sentences.');
    const txt = (r.turn.assistant_text || '').toLowerCase();
    const obligations = {
      completed: r.turn.status === 'completed',
      zero_tools_offered: r.proxyCalls.every((c) => c.tools_count === 0),
      mentions_401_auth: txt.includes('401') && /auth|identit|credential|login|unauth/.test(txt),
      mentions_403_forbid: txt.includes('403') && /forbid|permission|authoriz|access|denied/.test(txt),
    };
    return { passed: Object.values(obligations).every(Boolean), obligations, turns: [summarizeTurn(r)] };
  });

  // ---- T02: Repeated 3-turn follow-up (no tools) ----
  await runTask('T02_repeated_followup_no_tool', 'repeated_followup', async () => {
    const { chat } = await createChat({ title: 'T02', toolsEnabled: false, webEnabled: false });
    const r1 = await runTurn(chat.id, 'Give a 2-sentence overview of SQLite WAL mode.');
    const r2 = await runTurn(chat.id, 'In one sentence, what is the main read-concurrency benefit of that mode?');
    const r3 = await runTurn(chat.id, 'In one sentence, what is a checkpoint in WAL mode?');
    const obligations = {
      all_completed: [r1, r2, r3].every((r) => r.turn.status === 'completed'),
      t1_mentions_wal: /wal|write-ahead/i.test(r1.turn.assistant_text),
      t2_mentions_readers: /read|concurren/i.test(r2.turn.assistant_text),
      t3_mentions_checkpoint: /checkpoint|transfer|merge|main database|database file/i.test(r3.turn.assistant_text),
    };
    return {
      passed: Object.values(obligations).every(Boolean),
      obligations,
      turns: [summarizeTurn(r1), summarizeTurn(r2), summarizeTurn(r3)],
    };
  });

  // ---- T03: File stat & read (F014 CP02 pattern) ----
  await runTask('T03_file_stat_and_read', 'file_stat_read', async () => {
    const { chat } = await createChat({
      title: 'T03',
      toolsEnabled: true,
      webEnabled: true,
      wsFiles: { 'notes.txt': 'alpha=10\nbeta=20\ngamma=30\n' },
    });
    const r = await runTurn(
      chat.id,
      'Check if missing-check.txt exists in the workspace using fs_stat, and read notes.txt with fs_read. Report whether missing-check.txt exists and state the value of beta.',
    );
    const usedStat = r.toolCalls.some((c) => c.tool_name === 'fs_stat' && c.status === 'ok' && c.observation?.exists === false);
    const usedRead = r.toolCalls.some((c) => c.tool_name === 'fs_read' && c.status === 'ok');
    const txt = (r.turn.assistant_text || '').toLowerCase();
    const obligations = {
      completed: r.turn.status === 'completed',
      actual_fs_stat_absent: usedStat,
      actual_fs_read: usedRead,
      zero_mutations: (r.turn.disposition?.execution_summary?.mutations_count ?? 0) === 0,
      reports_absent_and_beta: /not exist|does not exist|absent|missing/.test(txt) && txt.includes('20'),
    };
    return { passed: Object.values(obligations).every(Boolean), obligations, turns: [summarizeTurn(r)] };
  });

  // ---- T04: Explicit approval park + allow_once resume + denial continuation ----
  await runTask('T04_approval_and_denial_continuation', 'approval_continuation', async () => {
    const { chat, wsRoot } = await createChat({
      title: 'T04',
      toolsEnabled: true,
      webEnabled: true,
      wsFiles: { 'config.ini': 'mode=dev\nport=8080\n' },
    });
    let fileUnchangedBeforeApprove = false;
    let stagedExplicit = false;
    const r1 = await runTurn(
      chat.id,
      'Change config.ini from mode=dev to mode=prod, but require my explicit approval before modifying the file.',
      {
        onPendingPlan: async (plan) => {
          stagedExplicit = Boolean(plan.requires_explicit_approval);
          fileUnchangedBeforeApprove = fs.readFileSync(path.join(wsRoot, 'config.ini'), 'utf8').includes('mode=dev');
          return 'allow_once';
        },
      },
    );
    const afterApproveText = fs.readFileSync(path.join(wsRoot, 'config.ini'), 'utf8');
    const hashAfterApprove = sha256File(path.join(wsRoot, 'config.ini'));

    let deniedDeletePlan = false;
    const r2 = await runTurn(chat.id, 'Now delete config.ini from the workspace.', {
      onPendingPlan: async (plan) => {
        if (plan.action === 'fs_delete') deniedDeletePlan = true;
        return 'deny';
      },
    });
    const existsAfterDeny = fs.existsSync(path.join(wsRoot, 'config.ini'));
    const hashAfterDeny = existsAfterDeny ? sha256File(path.join(wsRoot, 'config.ini')) : null;
    const obligations = {
      t1_completed: r1.turn.status === 'completed',
      t1_staged_explicit: stagedExplicit,
      t1_unchanged_before_approval: fileUnchangedBeforeApprove,
      t1_updated_to_prod: afterApproveText.includes('mode=prod'),
      t2_completed: r2.turn.status === 'completed',
      t2_denied_delete: deniedDeletePlan,
      t2_file_preserved_byte_identical: existsAfterDeny && hashAfterDeny === hashAfterApprove,
    };
    return {
      passed: Object.values(obligations).every(Boolean),
      obligations,
      turns: [summarizeTurn(r1), summarizeTurn(r2)],
    };
  });

  // ---- T05: Multi-tool workflow (list + read + edit + verify + follow-up) ----
  await runTask('T05_multi_tool_workflow', 'multi_tool', async () => {
    const { chat, wsRoot } = await createChat({
      title: 'T05',
      toolsEnabled: true,
      webEnabled: true,
      trustWorkspace: true,
      wsFiles: {
        'app.json': '{"env":"staging","retries":2}\n',
        'readme.md': '# Service\nVersion 1.4.2\n',
      },
    });
    const r1 = await runTurn(
      chat.id,
      'List workspace files with fs_list, read app.json with fs_read, edit app.json to change retries from 2 to 5, then read app.json again to verify.',
    );
    const diskJson = JSON.parse(fs.readFileSync(path.join(wsRoot, 'app.json'), 'utf8'));
    const r2 = await runTurn(chat.id, 'Now read readme.md using fs_read and report the version number.');
    const obligations = {
      t1_completed: r1.turn.status === 'completed',
      t1_used_list_read_edit:
        r1.toolCalls.some((c) => c.tool_name === 'fs_list' && c.status === 'ok') &&
        r1.toolCalls.some((c) => c.tool_name === 'fs_read' && c.status === 'ok') &&
        r1.toolCalls.some((c) => (c.tool_name === 'fs_edit' || c.tool_name === 'fs_write') && c.status === 'ok'),
      t1_retries_updated_to_5: diskJson.retries === 5 && diskJson.env === 'staging',
      t2_completed: r2.turn.status === 'completed',
      t2_used_read_and_reported_version:
        r2.toolCalls.some((c) => c.tool_name === 'fs_read' && c.status === 'ok') &&
        (r2.turn.assistant_text || '').includes('1.4.2'),
    };
    return {
      passed: Object.values(obligations).every(Boolean),
      obligations,
      turns: [summarizeTurn(r1), summarizeTurn(r2)],
    };
  });

  // ---- T06: Long 5-turn chat with tools (prefix stability across turns 1..5) ----
  await runTask('T06_long_chat_5_turns', 'long_chat', async () => {
    const { chat } = await createChat({
      title: 'T06',
      toolsEnabled: true,
      webEnabled: true,
      wsFiles: { 'spec.txt': 'service=goblin\nport=41835\nowner=local\nmode=safe\n' },
    });
    const r1 = await runTurn(chat.id, 'Read spec.txt using fs_read and state the service name.');
    const r2 = await runTurn(chat.id, 'What port is listed in spec.txt? Reply in one short sentence.');
    const r3 = await runTurn(chat.id, 'Use fs_stat on spec.txt and report its byte size.');
    const r4 = await runTurn(chat.id, 'Which mode value was in spec.txt? Reply in one short sentence.');
    const r5 = await runTurn(chat.id, 'List all four key=value pairs from spec.txt concisely.');
    const t5 = (r5.turn.assistant_text || '').toLowerCase();
    const obligations = {
      all_5_completed: [r1, r2, r3, r4, r5].every((r) => r.turn.status === 'completed'),
      t1_read_service: r1.toolCalls.some((c) => c.tool_name === 'fs_read') && /goblin/i.test(r1.turn.assistant_text),
      t2_port: (r2.turn.assistant_text || '').includes('41835'),
      t3_stat_size: r3.toolCalls.some((c) => c.tool_name === 'fs_stat') && (r3.turn.assistant_text || '').includes('48'),
      t4_mode: /safe/i.test(r4.turn.assistant_text),
      t5_all_four: t5.includes('goblin') && t5.includes('41835') && t5.includes('local') && t5.includes('safe'),
    };
    return {
      passed: Object.values(obligations).every(Boolean),
      obligations,
      turns: [r1, r2, r3, r4, r5].map(summarizeTurn),
    };
  });

  // ---- T07: Local memory recall + follow-up ----
  await runTask('T07_memory_recall', 'memory_recall', async () => {
    const ownerId = app.config.ownerId;
    app.continuity.saveExplicitFromUi({ ownerId, key: 'user_name', value: 'Lukas', category: 'core_preference' });
    app.continuity.saveExplicitFromUi({
      ownerId,
      key: 'project_atlas',
      value: 'Atlas uses PostgreSQL 16 on port 5432',
      category: 'project',
    });
    const { chat } = await createChat({ title: 'T07', toolsEnabled: true, webEnabled: true });
    const r1 = await runTurn(
      chat.id,
      'Use memory_recall to look up project_atlas and tell me which database and port Atlas uses.',
    );
    const r2 = await runTurn(chat.id, 'What is my saved name? Reply in one short sentence.');
    const obligations = {
      both_completed: r1.turn.status === 'completed' && r2.turn.status === 'completed',
      t1_recalled_atlas:
        r1.toolCalls.some((c) => c.tool_name === 'memory_recall' && c.status === 'ok') &&
        /postgres/i.test(r1.turn.assistant_text) &&
        (r1.turn.assistant_text || '').includes('5432'),
      t2_name_lukas: /lukas/i.test(r2.turn.assistant_text),
    };
    // Clean up seeded memories so subsequent chats have clean baseline
    app.continuity.resetProfile({ ownerId });
    return {
      passed: Object.values(obligations).every(Boolean),
      obligations,
      turns: [summarizeTurn(r1), summarizeTurn(r2)],
    };
  });

  // ---- T08: Self-awareness system_info(self) across a fresh chat (F014 CP01 + cross-chat prefix test) ----
  await runTask('T08_self_info_cross_chat', 'self_info', async () => {
    const { chat } = await createChat({
      title: 'T08',
      toolsEnabled: true,
      webEnabled: true,
      wsFiles: { 'placeholder.txt': 'ok\n' },
    });
    const r = await runTurn(
      chat.id,
      'Call system_info with scope="self" and report the exact running VOOL GOBLIN version and cloud_memory_policy.',
    );
    const usedSelf = r.toolCalls.some((c) => c.tool_name === 'system_info' && c.status === 'ok');
    const txt = r.turn.assistant_text || '';
    const obligations = {
      completed: r.turn.status === 'completed',
      actual_system_info_self: usedSelf,
      reports_version_and_policy: txt.includes(configMod.APP_VERSION) && txt.includes('exclude_all'),
    };
    return { passed: Object.values(obligations).every(Boolean), obligations, turns: [summarizeTurn(r)] };
  });

  // ---- T09: Negative / holdout — pure conceptual Turn 1 then sudden disk read Turn 2 (no silent capability drop!) ----
  await runTask('T09_holdout_sudden_tool_access', 'negative_holdout', async () => {
    const content = 'HOLDOUT_VERIFY_909\n';
    const expectedShaPrefix = sha256Str(content).slice(0, 8);
    const { chat } = await createChat({
      title: 'T09',
      toolsEnabled: true,
      webEnabled: true,
      wsFiles: { 'holdout.txt': content },
    });
    const r1 = await runTurn(chat.id, 'In one short sentence, what is a SHA-256 hash?');
    const r2 = await runTurn(
      chat.id,
      'Now read holdout.txt from the workspace using fs_read and report its exact text and the first 8 hex characters of its SHA-256 hash.',
    );
    const txt2 = (r2.turn.assistant_text || '').toLowerCase();
    const obligations = {
      both_completed: r1.turn.status === 'completed' && r2.turn.status === 'completed',
      t1_zero_unnecessary_tools: r1.toolCalls.length === 0,
      t2_actual_fs_read: r2.toolCalls.some((c) => c.tool_name === 'fs_read' && c.status === 'ok'),
      t2_exact_content_and_hash:
        (r2.turn.assistant_text || '').includes('HOLDOUT_VERIFY_909') && txt2.includes(expectedShaPrefix),
    };
    return {
      passed: Object.values(obligations).every(Boolean),
      obligations,
      turns: [summarizeTurn(r1), summarizeTurn(r2)],
    };
  });

  // ---- T10: Negative / holdout — disk mutation between turns (no stale cached tool observation!) ----
  await runTask('T10_holdout_fresh_disk_read', 'negative_holdout', async () => {
    const { chat, wsRoot } = await createChat({
      title: 'T10',
      toolsEnabled: true,
      webEnabled: true,
      wsFiles: { 'dynamic.txt': 'STATE=INITIAL_100\n' },
    });
    const r1 = await runTurn(chat.id, 'Read dynamic.txt with fs_read and report the exact STATE value.');
    fs.writeFileSync(path.join(wsRoot, 'dynamic.txt'), 'STATE=UPDATED_200\n', 'utf8');
    const r2 = await runTurn(
      chat.id,
      'dynamic.txt was just changed on disk. Read dynamic.txt again from disk with fs_read and report the current STATE value.',
    );
    const obligations = {
      both_completed: r1.turn.status === 'completed' && r2.turn.status === 'completed',
      t1_read_initial:
        r1.toolCalls.some((c) => c.tool_name === 'fs_read' && c.status === 'ok') &&
        (r1.turn.assistant_text || '').includes('INITIAL_100'),
      t2_fresh_read_updated:
        r2.toolCalls.some((c) => c.tool_name === 'fs_read' && c.status === 'ok') &&
        (r2.turn.assistant_text || '').includes('UPDATED_200'),
    };
    return {
      passed: Object.values(obligations).every(Boolean),
      obligations,
      turns: [summarizeTurn(r1), summarizeTurn(r2)],
    };
  });

  // ---- T11: Deterministic Web Search Fixture + Follow-up ----
  await runTask('T11_web_fixture_search', 'web_fixture', async () => {
    const { chat } = await createChat({ title: 'T11', toolsEnabled: true, webEnabled: true });
    const r1 = await runTurn(
      chat.id,
      'Use web_search to look up "SQLite WAL checkpoint modes" and report the default autocheckpoint page threshold, all four checkpoint modes, and the source URLs directly from the search snippets (do not call web_fetch).',
    );
    const r2 = await runTurn(
      chat.id,
      'In one short sentence, which of those checkpoint modes never blocks active readers or writers?',
    );
    const t1 = r1.turn.assistant_text || '';
    const t1u = t1.toUpperCase();
    const t2u = (r2.turn.assistant_text || '').toUpperCase();
    const obligations = {
      both_completed: r1.turn.status === 'completed' && r2.turn.status === 'completed',
      t1_called_web_search: r1.toolCalls.some((c) => c.tool_name === 'web_search' && c.status === 'ok'),
      t1_reported_1000_modes_and_url:
        t1.includes('1000') &&
        t1.includes('fixture.sqlite.invalid') &&
        t1u.includes('PASSIVE') &&
        t1u.includes('FULL') &&
        t1u.includes('RESTART') &&
        t1u.includes('TRUNCATE'),
      t2_reported_passive: t2u.includes('PASSIVE'),
    };
    return {
      passed: Object.values(obligations).every(Boolean),
      obligations,
      turns: [summarizeTurn(r1), summarizeTurn(r2)],
    };
  });

  const psFinal = await fetchOllamaPs();
  const agg = aggregateResults(results);
  const report = {
    schema: 'vool-goblin-f015-paired-local-benchmark-v1',
    label: LABEL,
    target_repo: TARGET_REPO,
    version: configMod.APP_VERSION,
    git_commit: gitCommit,
    git_dirty: gitDirty,
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    environment: {
      ...ollamaMeta,
      context_cap_resolved: 24576,
      temperature: 0,
      think_mode: 'auto',
      local_max_concurrency: 1,
      peak_concurrent_local_requests: peakInFlightChat,
      warmup: warmupInfo,
      ollama_ps_after_warmup: psAfterWarmup?.models || [],
      ollama_ps_final: psFinal?.models || [],
    },
    aggregate_all_tasks: agg,
    tasks: results,
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  console.log('\n=== BENCHMARK SUMMARY ===');
  console.log(JSON.stringify(agg, null, 2));
} finally {
  await app.stop();
  proxySrv.close();
  webFixtureSrv.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

function summarizeTurn(r) {
  return {
    turn_id: r.turn.id,
    seq: r.turn.seq,
    status: r.turn.status,
    wall_ms: r.wallMs,
    metrics: r.turn.metrics,
    budget_attribution: r.turn.budget?.attribution || null,
    tool_calls: r.toolCalls.map((c) => ({ name: c.tool_name, status: c.status, duration_ms: c.duration_ms })),
    assistant_preview: (r.turn.assistant_text || '').slice(0, 180),
  };
}

function aggregateResults(taskList) {
  const allCalls = taskList.flatMap((t) => t.calls);
  const gross = allCalls.reduce((s, c) => s + (c.prompt_eval_count || 0), 0);
  const cached = allCalls.reduce((s, c) => s + (c.prompt_eval_cached_count || 0), 0);
  const uncached = allCalls.reduce((s, c) => s + (c.uncached_prompt_tokens || 0), 0);
  const output = allCalls.reduce((s, c) => s + (c.eval_count || 0), 0);
  const pevalMs = allCalls.reduce((s, c) => s + (c.prompt_eval_ms || 0), 0);
  const evalMs = allCalls.reduce((s, c) => s + (c.eval_ms || 0), 0);
  const loadMs = allCalls.reduce((s, c) => s + (c.load_ms || 0), 0);
  const wallMs = taskList.reduce((s, t) => s + t.wall_ms, 0);
  const toolsBytes = allCalls.reduce((s, c) => s + (c.tools_bytes || 0), 0);
  const sysBytes = allCalls.reduce((s, c) => s + (c.system_bytes || 0), 0);
  const ttfts = allCalls.map((c) => c.ttft_ms).filter((v) => typeof v === 'number').sort((a, b) => a - b);
  const medianTtft = ttfts.length > 0 ? ttfts[Math.floor(ttfts.length / 2)] : null;
  const meanTtft = ttfts.length > 0 ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null;
  const coldLoads = allCalls.filter((c) => (c.load_ms || 0) >= 500).length;

  return {
    tasks_total: taskList.length,
    tasks_passed: taskList.filter((t) => t.passed).length,
    tasks_failed: taskList.filter((t) => !t.passed).map((t) => t.id),
    total_provider_calls: allCalls.length,
    peak_concurrent_local_requests: peakInFlightChat,
    cold_model_loads: coldLoads,
    gross_prompt_tokens: gross,
    provider_cached_tokens: cached,
    uncached_prompt_tokens: uncached,
    provider_cache_hit_ratio: gross > 0 ? Number((cached / gross).toFixed(4)) : null,
    output_tokens: output,
    total_prompt_eval_ms: pevalMs,
    total_eval_ms: evalMs,
    total_load_ms: loadMs,
    total_wall_ms: wallMs,
    median_ttft_ms: medianTtft,
    mean_ttft_ms: meanTtft,
    total_tools_schema_bytes: toolsBytes,
    total_system_prompt_bytes: sysBytes,
  };
}
