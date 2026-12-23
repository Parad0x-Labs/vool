#!/usr/bin/env node
/**
 * Controlled Paired Local Benchmark Harness (F015-CLOSURE)
 *
 * Improvements over F015 harness (P1 #4):
 * - Captures start AND end provenance: git HEAD, git_dirty, source_manifest_sha256,
 *   runner_sha256, and deterministic fixture_sha256.
 * - Strict per-task proxy ownership (`task_id` stamped on request arrival) + mandatory
 *   cancel & full in-flight proxy drain on timeout/error before starting the next task
 *   (zero cross-task bleed).
 * - Honest incomplete-call recording (`completed: false`, null counts — never zero-filled).
 * - Conventional median (`(a[n/2 - 1] + a[n/2]) / 2` for even N).
 * - Supports `--mode full11` (exact F015 T01-T11 order and verbatim prompts) AND
 *   `--mode variance_and_freshness` (order-varied T10/T07/T05/T04 + holdout multi-turn
 *   fresh read + live mid-turn external freshness verification).
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);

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
const TARGET_REPO = path.resolve(args.target || `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-015-CLOSURE`);
const OUT_PATH = path.resolve(args.out || '/tmp/f015c_local_benchmark.json');
const LABEL = args.label || path.basename(TARGET_REPO);
const MODE = args.mode || 'full11';
const REAL_OLLAMA = args.ollama || 'http://127.0.0.1:11434';
const MODEL = 'qwen3.5:9b';

function sha256Str(s) {
  return crypto.createHash('sha256').update(String(s || ''), 'utf8').digest('hex');
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

export function conventionalMedian(sortedNums) {
  if (!Array.isArray(sortedNums) || sortedNums.length === 0) return null;
  const n = sortedNums.length;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) return sortedNums[mid];
  return Number(((sortedNums[mid - 1] + sortedNums[mid]) / 2).toFixed(2));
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

// 1. Deterministic local web fixture payload (hashed for provenance)
const WEB_FIXTURE_RESULTS = [
  {
    title: 'SQLite WAL Architecture Note (Deterministic Fixture)',
    url: 'https://fixture.sqlite.invalid/wal-mode',
    snippet:
      'SQLite Write-Ahead Logging (WAL) enables concurrent readers while a writer appends to the -wal file. Automatic checkpointing triggers by default at 1000 pages (wal_autocheckpoint=1000).',
    published_at: '2026-01-15',
  },
  {
    title: 'SQLite Checkpoint Modes Reference (Deterministic Fixture)',
    url: 'https://fixture.sqlite.invalid/checkpoint-modes',
    snippet:
      'Supported checkpoint modes are PASSIVE, FULL, RESTART, and TRUNCATE. PASSIVE never blocks active readers or writers.',
    published_at: '2026-01-15',
  },
];
const FIXTURE_SHA256 = sha256Str(JSON.stringify(WEB_FIXTURE_RESULTS));
const RUNNER_SHA256 = sha256File(__filename);

// 2. Zero-modification transparent pass-through proxy with strict task_id ownership & drain
const proxyCalls = [];
let inFlightChat = 0;
let peakInFlightChat = 0;
let currentTaskId = null;
let onChatRequestHook = null;

function createOllamaProxy() {
  const realUrl = new URL(REAL_OLLAMA);
  return http.createServer((req, res) => {
    const reqChunks = [];
    req.on('data', (c) => reqChunks.push(c));
    req.on('end', () => {
      const reqBuf = Buffer.concat(reqChunks);
      const isChat = req.method === 'POST' && req.url === '/api/chat';
      const callTaskId = currentTaskId;
      const started = performance.now();
      let ttftMs = null;
      let parsedReq = null;
      let finalized = false;

      if (isChat) {
        inFlightChat += 1;
        if (inFlightChat > peakInFlightChat) peakInFlightChat = inFlightChat;
        try {
          parsedReq = JSON.parse(reqBuf.toString('utf8'));
        } catch {
          parsedReq = null;
        }
        try {
          onChatRequestHook?.({ taskId: callTaskId, parsedReq });
        } catch {
          // ignore hook error
        }
      }

      const recordChatCall = ({ finalChunk = null, completed = false, aborted = false, error = null }) => {
        if (!isChat || finalized) return;
        finalized = true;
        inFlightChat = Math.max(0, inFlightChat - 1);
        const wallMs = Math.round(performance.now() - started);
        const msgs = Array.isArray(parsedReq?.messages) ? parsedReq.messages : [];
        const sysMsg = msgs.find((m) => m.role === 'system');
        const tools = Array.isArray(parsedReq?.tools) ? parsedReq.tools : [];
        const toolsJson = tools.length > 0 ? JSON.stringify(tools) : '';
        const sysText = typeof sysMsg?.content === 'string' ? sysMsg.content : '';
        const pCount = typeof finalChunk?.prompt_eval_count === 'number' ? finalChunk.prompt_eval_count : null;
        const cCount = typeof finalChunk?.prompt_eval_cached_count === 'number' ? finalChunk.prompt_eval_cached_count : null;
        const uncached =
          pCount !== null && cCount !== null && pCount >= 0 && cCount >= 0 && cCount <= pCount
            ? pCount - cCount
            : null;
        proxyCalls.push({
          call_seq: proxyCalls.length + 1,
          task_id: callTaskId,
          completed: Boolean(completed && finalChunk?.done === true),
          aborted: Boolean(aborted),
          error: error || null,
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
          done_reason: finalChunk?.done_reason || (aborted ? 'aborted' : null),
        });
      };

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
            if (!res.writableEnded) res.write(chunk);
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
                  (obj?.message?.content ||
                    obj?.message?.thinking ||
                    (Array.isArray(obj?.message?.tool_calls) && obj.message.tool_calls.length > 0))
                ) {
                  ttftMs = Math.round(performance.now() - started);
                }
                if (obj.done === true) finalChunk = obj;
              } catch {
                // ignore partial JSON
              }
            }
          });
          upRes.on('end', () => {
            if (!res.writableEnded) res.end();
            if (isChat && lineBuf.trim()) {
              try {
                const obj = JSON.parse(lineBuf.trim());
                if (obj.done === true) finalChunk = obj;
              } catch {
                // ignore
              }
            }
            recordChatCall({ finalChunk, completed: Boolean(finalChunk?.done === true), aborted: false });
          });
          upRes.on('close', () => {
            if (!finalized && !upRes.complete) {
              recordChatCall({ finalChunk, completed: Boolean(finalChunk?.done === true), aborted: !finalChunk?.done });
            }
          });
        },
      );

      res.on('close', () => {
        if (!res.writableEnded) {
          upstream.destroy();
          recordChatCall({ finalChunk: null, completed: false, aborted: true, error: 'client_aborted' });
        }
      });

      upstream.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        recordChatCall({ finalChunk: null, completed: false, aborted: true, error: err.message });
      });

      upstream.end(reqBuf);
    });
  });
}

function createWebFixtureServer() {
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const q = (u.searchParams.get('q') || '').toLowerCase();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        results: WEB_FIXTURE_RESULTS.map((r, i) => (i === 0 ? { ...r, query_echo: q } : r)),
      }),
    );
  });
}

const serverMod = await import(pathToFileURL(path.join(TARGET_REPO, 'src/server.mjs')).href);
const secretsMod = await import(pathToFileURL(path.join(TARGET_REPO, 'src/secrets.mjs')).href);
const configMod = await import(pathToFileURL(path.join(TARGET_REPO, 'src/config.mjs')).href);

function captureRepoProvenance() {
  const prov = configMod.computeBuildProvenance(TARGET_REPO);
  return {
    version: configMod.APP_VERSION,
    git_commit: prov.git_commit || execSync('git rev-parse HEAD', { cwd: TARGET_REPO, encoding: 'utf8' }).trim(),
    git_dirty: prov.git_dirty,
    dirty_file_count: prov.dirty_file_count,
    source_manifest_sha256: prov.source_manifest_sha256,
    runner_sha256: RUNNER_SHA256,
    fixture_sha256: FIXTURE_SHA256,
  };
}

const startProvenance = captureRepoProvenance();
const ollamaMeta = await fetchOllamaMeta();
const psInitial = await fetchOllamaPs();

// Warmup ping directly to real Ollama so every run begins in identical warm residency state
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
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `goblin-f015c-bench-${LABEL}-`));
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

  async function drainInFlight(chatId = null) {
    if (chatId) {
      try {
        const d = (await reqJson(url, `/api/chats/${chatId}`)).data;
        if (d?.active_owner?.active) {
          await reqJson(url, `/api/chats/${chatId}/cancel`, {
            method: 'POST',
            body: JSON.stringify({ reason: 'benchmark_timeout_drain' }),
          });
        }
      } catch {
        // ignore cancel probe error
      }
    }
    await waitFor(
      async () => {
        if (inFlightChat > 0) return false;
        if (chatId) {
          const d = (await reqJson(url, `/api/chats/${chatId}`)).data;
          if (d?.active_owner?.active) return false;
        }
        return true;
      },
      { timeoutMs: 45_000, intervalMs: 100, label: 'proxy + chat drain' },
    );
  }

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

  async function runTurn(chatId, text, { onPendingPlan = null, timeoutMs = 180_000 } = {}) {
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

    let finalDetail;
    try {
      finalDetail = await waitFor(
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
        { timeoutMs, intervalMs: 120, label: `turn ${text.slice(0, 40)}` },
      );
    } catch (err) {
      // Mandatory cancel + full proxy drain on timeout so ZERO late calls leak into the next task!
      await drainInFlight(chatId);
      throw err;
    }

    await drainInFlight(chatId);
    const calls = proxyCalls.slice(startIdx).filter((c) => c.task_id === currentTaskId);
    const turnToolCalls = finalDetail.detail.tool_calls_by_turn?.[finalDetail.turn.id] || [];
    const turnPlans = finalDetail.detail.plans_by_turn?.[finalDetail.turn.id] || [];
    return {
      turn: finalDetail.turn,
      toolCalls: turnToolCalls,
      plans: turnPlans,
      proxyCalls: calls,
      wallMs: Math.round(performance.now() - t0),
    };
  }

  async function runTask(id, category, fn) {
    currentTaskId = id;
    onChatRequestHook = null;
    const t0 = performance.now();
    console.log(`[${LABEL}:${MODE}] Running ${id} (${category})...`);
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
    } finally {
      onChatRequestHook = null;
      await drainInFlight(null);
      currentTaskId = null;
    }

    const taskCalls = proxyCalls.filter((c) => c.task_id === id);
    const completedCalls = taskCalls.filter((c) => c.completed);
    const incompleteCalls = taskCalls.filter((c) => !c.completed);
    const grossPrompt = completedCalls.reduce((s, c) => s + (c.prompt_eval_count ?? 0), 0);
    const cachedPrompt = completedCalls.reduce((s, c) => s + (c.prompt_eval_cached_count ?? 0), 0);
    const uncachedPrompt = completedCalls.reduce((s, c) => s + (c.uncached_prompt_tokens ?? 0), 0);
    const totalEval = completedCalls.reduce((s, c) => s + (c.eval_count ?? 0), 0);
    const totalPevalMs = completedCalls.reduce((s, c) => s + (c.prompt_eval_ms ?? 0), 0);
    const totalEvalMs = completedCalls.reduce((s, c) => s + (c.eval_ms ?? 0), 0);
    const totalLoadMs = completedCalls.reduce((s, c) => s + (c.load_ms ?? 0), 0);
    const totalToolsBytes = taskCalls.reduce((s, c) => s + (c.tools_bytes || 0), 0);
    const totalSysBytes = taskCalls.reduce((s, c) => s + (c.system_bytes || 0), 0);
    const ttfts = completedCalls.map((c) => c.ttft_ms).filter((v) => typeof v === 'number').sort((a, b) => a - b);

    const rec = {
      id,
      category,
      passed: Boolean(outcome.passed),
      error: outcome.error || null,
      obligations: outcome.obligations || {},
      wall_ms: Math.round(performance.now() - t0),
      summary: {
        provider_calls: taskCalls.length,
        completed_calls: completedCalls.length,
        incomplete_calls: incompleteCalls.length,
        gross_prompt_tokens: grossPrompt,
        provider_cached_tokens: cachedPrompt,
        uncached_prompt_tokens: uncachedPrompt,
        cache_hit_ratio: grossPrompt > 0 ? Number((cachedPrompt / grossPrompt).toFixed(4)) : null,
        output_tokens: totalEval,
        prompt_eval_ms: totalPevalMs,
        eval_ms: totalEvalMs,
        load_ms: totalLoadMs,
        first_call_ttft_ms: completedCalls[0]?.ttft_ms ?? null,
        median_ttft_ms: conventionalMedian(ttfts),
        avg_ttft_ms: ttfts.length > 0 ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
        total_tools_bytes: totalToolsBytes,
        total_system_bytes: totalSysBytes,
      },
      turns: outcome.turns || [],
      calls: taskCalls,
    };
    results.push(rec);
    console.log(
      `  -> ${rec.passed ? 'PASS' : 'FAIL'} | calls=${rec.summary.provider_calls} (inc=${rec.summary.incomplete_calls}) gross=${grossPrompt} cached=${cachedPrompt} uncached=${uncachedPrompt} peval=${totalPevalMs}ms wall=${rec.wall_ms}ms`,
    );
  }

  const TASKS = {
    T01_ordinary_no_tool: {
      category: 'ordinary_chat',
      fn: async () => {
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
      },
    },
    T02_repeated_followup_no_tool: {
      category: 'repeated_followup',
      fn: async () => {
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
      },
    },
    T03_file_stat_and_read: {
      category: 'file_stat_read',
      fn: async () => {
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
      },
    },
    T04_approval_and_denial_continuation: {
      category: 'approval_continuation',
      fn: async () => {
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
      },
    },
    T05_multi_tool_workflow: {
      category: 'multi_tool',
      fn: async () => {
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
      },
    },
    T06_long_chat_5_turns: {
      category: 'long_chat',
      fn: async () => {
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
      },
    },
    T07_memory_recall: {
      category: 'memory_recall',
      fn: async () => {
        const ownerId = app.config.ownerId;
        app.continuity.saveExplicitFromUi({ ownerId, key: 'user_name', value: 'Lukas', category: 'core_preference' });
        app.continuity.saveExplicitFromUi({
          ownerId,
          key: 'project_atlas',
          value: 'Atlas uses PostgreSQL 16 on port 5432',
          category: 'project',
        });
        try {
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
          return {
            passed: Object.values(obligations).every(Boolean),
            obligations,
            turns: [summarizeTurn(r1), summarizeTurn(r2)],
          };
        } finally {
          app.continuity.resetProfile({ ownerId });
        }
      },
    },
    T08_self_info_cross_chat: {
      category: 'self_info',
      fn: async () => {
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
      },
    },
    T09_holdout_sudden_tool_access: {
      category: 'negative_holdout',
      fn: async () => {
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
      },
    },
    T10_holdout_fresh_disk_read: {
      category: 'negative_holdout',
      fn: async () => {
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
      },
    },
    T11_web_fixture_search: {
      category: 'web_fixture',
      fn: async () => {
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
      },
    },
    // Held-out multi-turn fresh read (3 turns, 2 external mutations)
    T12_holdout_multi_turn_fresh_read: {
      category: 'closure_holdout_freshness',
      fn: async () => {
        const { chat, wsRoot } = await createChat({
          title: 'T12',
          toolsEnabled: true,
          webEnabled: false,
          wsFiles: { 'counter.txt': 'COUNT=10\n' },
        });
        const r1 = await runTurn(chat.id, 'Read counter.txt with fs_read and state the exact COUNT number.');
        fs.writeFileSync(path.join(wsRoot, 'counter.txt'), 'COUNT=20\n', 'utf8');
        const r2 = await runTurn(chat.id, 'Re-read counter.txt from disk with fs_read and state the new COUNT number.');
        fs.writeFileSync(path.join(wsRoot, 'counter.txt'), 'COUNT=30\n', 'utf8');
        const r3 = await runTurn(chat.id, 'Re-read counter.txt one final time with fs_read and report the current COUNT number.');
        const obligations = {
          all_3_completed: [r1, r2, r3].every((r) => r.turn.status === 'completed'),
          t1_read_10: r1.toolCalls.some((c) => c.tool_name === 'fs_read' && c.status === 'ok') && (r1.turn.assistant_text || '').includes('10'),
          t2_read_20: r2.toolCalls.some((c) => c.tool_name === 'fs_read' && c.status === 'ok') && (r2.turn.assistant_text || '').includes('20'),
          t3_read_30: r3.toolCalls.some((c) => c.tool_name === 'fs_read' && c.status === 'ok') && (r3.turn.assistant_text || '').includes('30'),
        };
        return {
          passed: Object.values(obligations).every(Boolean),
          obligations,
          turns: [r1, r2, r3].map(summarizeTurn),
        };
      },
    },
    // Live mid-turn external freshness verification on exact frozen build (mutates disk between Step 1 and Step 2!)
    T13_live_midturn_external_freshness: {
      category: 'closure_live_midturn_freshness',
      fn: async () => {
        const { chat, wsRoot } = await createChat({
          title: 'T13',
          toolsEnabled: true,
          webEnabled: false,
          wsFiles: { 'sensor.txt': 'READING=ALPHA_1\n' },
        });
        let mutatedAfterStep1 = false;
        onChatRequestHook = ({ parsedReq }) => {
          const msgs = Array.isArray(parsedReq?.messages) ? parsedReq.messages : [];
          const hasFirstReadResult = msgs.some(
            (m) => m.role === 'tool' && m.name === 'fs_read' && String(m.content || '').includes('ALPHA_1'),
          );
          if (hasFirstReadResult && !mutatedAfterStep1) {
            mutatedAfterStep1 = true;
            fs.writeFileSync(path.join(wsRoot, 'sensor.txt'), 'READING=BETA_2\n', 'utf8');
          }
        };
        const r = await runTurn(
          chat.id,
          'First call fs_read on sensor.txt. After seeing the first result, immediately call fs_read on sensor.txt a second time in a follow-up step to check if an external process updated it, then report BOTH readings.',
        );
        const fsReads = r.toolCalls.filter((c) => c.tool_name === 'fs_read' && c.status === 'ok');
        const txt = r.turn.assistant_text || '';
        const obligations = {
          completed: r.turn.status === 'completed',
          mutated_between_steps: mutatedAfterStep1,
          executed_two_fresh_reads: fsReads.length >= 2 && fsReads.every((c) => c.permission_decision === 'allowed_workspace_read'),
          saw_alpha_then_beta_on_disk:
            fsReads.some((c) => String(c.observation?.content || '').includes('ALPHA_1')) &&
            fsReads.some((c) => String(c.observation?.content || '').includes('BETA_2')),
          reported_both_values: txt.includes('ALPHA_1') && txt.includes('BETA_2'),
        };
        return {
          passed: Object.values(obligations).every(Boolean),
          obligations,
          turns: [summarizeTurn(r)],
        };
      },
    },
  };

  const order =
    MODE === 'variance_and_freshness'
      ? [
          'T10_holdout_fresh_disk_read',
          'T07_memory_recall',
          'T05_multi_tool_workflow',
          'T04_approval_and_denial_continuation',
          'T12_holdout_multi_turn_fresh_read',
          'T13_live_midturn_external_freshness',
        ]
      : [
          'T01_ordinary_no_tool',
          'T02_repeated_followup_no_tool',
          'T03_file_stat_and_read',
          'T04_approval_and_denial_continuation',
          'T05_multi_tool_workflow',
          'T06_long_chat_5_turns',
          'T07_memory_recall',
          'T08_self_info_cross_chat',
          'T09_holdout_sudden_tool_access',
          'T10_holdout_fresh_disk_read',
          'T11_web_fixture_search',
        ];

  for (const id of order) {
    const spec = TASKS[id];
    await runTask(id, spec.category, spec.fn);
  }

  const endProvenance = captureRepoProvenance();
  const psFinal = await fetchOllamaPs();
  const agg = aggregateResults(results);
  const report = {
    schema: 'vool-goblin-f015c-local-benchmark-v2',
    label: LABEL,
    mode: MODE,
    task_order: order,
    target_repo: TARGET_REPO,
    version: startProvenance.version,
    git_commit: startProvenance.git_commit,
    git_dirty: startProvenance.git_dirty,
    provenance_start: startProvenance,
    provenance_end: endProvenance,
    provenance_unchanged:
      startProvenance.git_commit === endProvenance.git_commit &&
      startProvenance.source_manifest_sha256 === endProvenance.source_manifest_sha256 &&
      startProvenance.git_dirty === endProvenance.git_dirty,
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
    tool_calls: r.toolCalls.map((c) => ({
      name: c.tool_name,
      permission_decision: c.permission_decision,
      status: c.status,
      duration_ms: c.duration_ms,
    })),
    assistant_preview: (r.turn.assistant_text || '').slice(0, 180),
  };
}

function aggregateResults(taskList) {
  const allCalls = taskList.flatMap((t) => t.calls);
  const completedCalls = allCalls.filter((c) => c.completed);
  const incompleteCalls = allCalls.filter((c) => !c.completed);
  const gross = completedCalls.reduce((s, c) => s + (c.prompt_eval_count ?? 0), 0);
  const cached = completedCalls.reduce((s, c) => s + (c.prompt_eval_cached_count ?? 0), 0);
  const uncached = completedCalls.reduce((s, c) => s + (c.uncached_prompt_tokens ?? 0), 0);
  const output = completedCalls.reduce((s, c) => s + (c.eval_count ?? 0), 0);
  const pevalMs = completedCalls.reduce((s, c) => s + (c.prompt_eval_ms ?? 0), 0);
  const evalMs = completedCalls.reduce((s, c) => s + (c.eval_ms ?? 0), 0);
  const loadMs = completedCalls.reduce((s, c) => s + (c.load_ms ?? 0), 0);
  const wallMs = taskList.reduce((s, t) => s + t.wall_ms, 0);
  const toolsBytes = allCalls.reduce((s, c) => s + (c.tools_bytes || 0), 0);
  const sysBytes = allCalls.reduce((s, c) => s + (c.system_bytes || 0), 0);
  const ttfts = completedCalls.map((c) => c.ttft_ms).filter((v) => typeof v === 'number').sort((a, b) => a - b);
  const medianTtft = conventionalMedian(ttfts);
  const meanTtft = ttfts.length > 0 ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null;
  const coldLoads = completedCalls.filter((c) => (c.load_ms || 0) >= 500).length;

  return {
    tasks_total: taskList.length,
    tasks_passed: taskList.filter((t) => t.passed).length,
    tasks_failed: taskList.filter((t) => !t.passed).map((t) => t.id),
    total_provider_calls: allCalls.length,
    completed_provider_calls: completedCalls.length,
    incomplete_provider_calls: incompleteCalls.length,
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
