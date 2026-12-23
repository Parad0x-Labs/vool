import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createGoblinServer } from '../src/server.mjs';
import { OllamaClient } from '../src/ollama.mjs';
import { SecretStore } from '../src/secrets.mjs';
import { buildCompactToolSchemas } from '../src/tools.mjs';
import { sha256Buffer } from '../src/workspace.mjs';

const OLLAMA_URL = process.env.GOBLIN_OLLAMA_URL || 'http://127.0.0.1:11434';
const MODELS = [
  { name: 'qwen2.5:7b', ctxOverride: 16384, temperature: 0.2 },
  { name: 'qwen3.5:9b', ctxOverride: 16384, temperature: 0.6 },
  { name: 'gpt-oss:20b', ctxOverride: 8192, temperature: 0.6 },
];

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR4nGP4z8AARwzEcBQAAC2zAwF7s8hUAAAAAElFTkSuQmCC',
  'base64',
);

async function parseSse(res) {
  const text = await res.text();
  const events = [];
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) continue;
    try {
      events.push({ event, data: JSON.parse(dataLines.join('\n')) });
    } catch {
      // ignore
    }
  }
  return events;
}

async function directOllamaCall(ollama, { model, messages, tools = null, numCtx, numPredict, temperature = 0.2 }) {
  const res = await ollama.streamChat({
    model,
    messages,
    tools,
    options: { num_ctx: numCtx, temperature, num_predict: numPredict },
  });
  return {
    model_requested: model,
    model_reported: res.reportedModel,
    ttft_ms: res.ttftMs,
    wall_ms: res.wallMs,
    ollama_total_ms: res.usage.total_duration_ns ? Math.round(res.usage.total_duration_ns / 1e6) : null,
    ollama_load_ms: res.usage.load_duration_ns ? Math.round(res.usage.load_duration_ns / 1e6) : null,
    prompt_eval_count: res.usage.prompt_eval_count,
    eval_count: res.usage.eval_count,
    done_reason: res.doneReason,
    content_chars: res.contentText.length,
    thinking_chars: res.thinkingText.length,
  };
}

async function sendTurnAutoApprove(url, chatId, text, { attachmentIds = [], allowWorkspaceOnFirst = false, maxApprovals = 6 } = {}) {
  const started = performance.now();
  const approvalsSeen = [];
  let res = await fetch(`${url}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, attachment_ids: attachmentIds }),
  });
  let events = await parseSse(res);
  let turnId = events.find((e) => e.event === 'turn_started')?.data?.turn_id || null;

  let guard = 0;
  while (guard < maxApprovals) {
    const appr = events.find((e) => e.event === 'approval_required');
    if (!appr) break;
    guard += 1;
    const plan = appr.data.plan;
    const decision =
      allowWorkspaceOnFirst && plan.supported_choices.includes('allow_workspace')
        ? 'allow_workspace'
        : 'allow_once';
    approvalsSeen.push({
      plan_id: plan.id,
      action: plan.action,
      supported_choices: plan.supported_choices,
      decision,
      command: plan.action === 'shell_run' ? plan.proposed_payload?.command : null,
      execution_scope: plan.action === 'shell_run' ? plan.proposed_payload?.execution_scope : null,
    });
    res = await fetch(`${url}/api/chats/${chatId}/approvals/${plan.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    });
    events = await parseSse(res);
  }

  const wallMs = Math.round(performance.now() - started);
  const details = turnId ? await (await fetch(`${url}/api/turns/${turnId}/details`)).json() : null;
  return { turnId, wallMs, approvalsSeen, details, lastEvents: events.map((e) => e.event) };
}

function makeTestPdf(outPath, lineText) {
  execFileSync('/usr/bin/python3', [
    '-c',
    `
import Quartz, CoreFoundation, sys
url = CoreFoundation.CFURLCreateFromFileSystemRepresentation(None, sys.argv[1].encode('utf-8'), len(sys.argv[1].encode('utf-8')), False)
rect = Quartz.CGRectMake(0, 0, 612, 792)
ctx = Quartz.CGPDFContextCreateWithURL(url, rect, None)
Quartz.CGPDFContextBeginPage(ctx, None)
Quartz.CGContextSelectFont(ctx, b"Helvetica", 18, Quartz.kCGEncodingMacRoman)
Quartz.CGContextShowTextAtPoint(ctx, 72, 700, sys.argv[2].encode('ascii'), len(sys.argv[2]))
Quartz.CGPDFContextEndPage(ctx)
Quartz.CGPDFContextClose(ctx)
`,
    outPath,
    lineText,
  ]);
}

async function benchmarkModel(modelCfg) {
  const modelName = modelCfg.name;
  console.log(`\n========== FOUNDATION 002 LIVE BENCHMARK: ${modelName} ==========`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goblin-002-live-${modelName.replace(/[^a-z0-9]/gi, '-')}-`));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: OLLAMA_URL,
    secretStore: new SecretStore({ mode: 'memory' }),
  });

  const result = {
    model: modelName,
    num_ctx: modelCfg.ctxOverride,
    output_budget_policy: 'model_aware_auto',
    model_metadata: null,
    parity_and_schema_overhead: {},
    scenarios: {},
    resource_totals: { provider_calls: 0, tool_calls: 0, prompt_tokens: 0, eval_tokens: 0, wall_ms: 0, node_rss_mb: 0 },
  };

  try {
    const { url } = await app.start();
    const ollama = new OllamaClient(OLLAMA_URL);
    const models = await ollama.listModels({ refresh: true });
    const meta = models.find((m) => m.name === modelName);
    if (!meta) throw new Error(`Model ${modelName} not installed`);
    result.model_metadata = {
      name: meta.name,
      digest: meta.digest,
      size_bytes: meta.size_bytes,
      details: meta.details,
      capabilities: meta.capabilities,
      context_length: meta.context_length,
      context_length_verified: meta.context_length_verified,
      supports_vision: meta.supports_vision,
      supports_thinking: meta.supports_thinking,
    };

    // Configure model-appropriate temperature + model-aware AUTO output budget (null!) + ctx cap
    result.temperature = modelCfg.temperature;
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        temperature: modelCfg.temperature,
        max_output_tokens: null,
        context_cap_override: modelCfg.ctxOverride,
        max_tool_steps: 12,
        default_tools_enabled: true,
        web_access_enabled: true,
      }),
    });

    const expectedAutoOut = meta.supports_thinking
      ? Math.min(4096, Math.floor(modelCfg.ctxOverride * 0.35))
      : 2048;
    result.effective_auto_output_tokens = expectedAutoOut;

    // 1. Warmup + Direct vs GOBLIN Plain vs Tools (Web Off 15 tools) vs Tools (Web On 17 tools)
    const warmup = await directOllamaCall(ollama, {
      model: modelName,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      numCtx: modelCfg.ctxOverride,
      numPredict: 64,
      temperature: modelCfg.temperature,
    });
    const plainPrompt = 'Explain in two concise sentences what SQLite WAL mode does.';
    const directPlain = await directOllamaCall(ollama, {
      model: modelName,
      messages: [{ role: 'user', content: plainPrompt }],
      numCtx: modelCfg.ctxOverride,
      numPredict: expectedAutoOut,
      temperature: modelCfg.temperature,
    });

    // GOBLIN tools OFF (0 schemas)
    const plainChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: modelName, tools_enabled: false }),
    })).json()).chat;
    const gPlain = await sendTurnAutoApprove(url, plainChat.id, plainPrompt);

    // GOBLIN tools ON, web OFF (15 schemas)
    const toolsNoWebChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: modelName, tools_enabled: true, web_enabled: false }),
    })).json()).chat;
    const gToolsNoWeb = await sendTurnAutoApprove(url, toolsNoWebChat.id, plainPrompt);

    // GOBLIN tools ON, web ON (17 schemas — new Foundation 002 default!)
    const toolsWebChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: modelName }),
    })).json()).chat;
    const gToolsWeb = await sendTurnAutoApprove(url, toolsWebChat.id, plainPrompt);

    const directWith17Schemas = await directOllamaCall(ollama, {
      model: modelName,
      messages: [{ role: 'user', content: plainPrompt }],
      tools: buildCompactToolSchemas({ webEnabled: true }),
      numCtx: modelCfg.ctxOverride,
      numPredict: expectedAutoOut,
      temperature: modelCfg.temperature,
    });

    result.parity_and_schema_overhead = {
      warmup,
      direct_plain: directPlain,
      goblin_tools_off: {
        status: gPlain.details?.turn?.status,
        provider_calls: gPlain.details?.provider_calls?.length,
        prompt_eval_count: gPlain.details?.turn?.metrics?.prompt_eval_count,
        eval_count: gPlain.details?.turn?.metrics?.eval_count,
        ttft_ms: gPlain.details?.turn?.metrics?.ttft_ms,
        wall_ms: gPlain.wallMs,
        overhead_ms: gPlain.details?.turn?.metrics?.orchestration_overhead_ms,
        schema_tokens_est: gPlain.details?.turn?.budget?.schema_tokens,
      },
      goblin_tools_on_web_off_15: {
        status: gToolsNoWeb.details?.turn?.status,
        provider_calls: gToolsNoWeb.details?.provider_calls?.length,
        tool_calls: gToolsNoWeb.details?.tool_calls?.length,
        prompt_eval_count: gToolsNoWeb.details?.turn?.metrics?.prompt_eval_count,
        eval_count: gToolsNoWeb.details?.turn?.metrics?.eval_count,
        wall_ms: gToolsNoWeb.wallMs,
        overhead_ms: gToolsNoWeb.details?.turn?.metrics?.orchestration_overhead_ms,
        schema_tokens_est: gToolsNoWeb.details?.turn?.budget?.schema_tokens,
      },
      goblin_tools_on_web_on_17: {
        status: gToolsWeb.details?.turn?.status,
        provider_calls: gToolsWeb.details?.provider_calls?.length,
        tool_calls: gToolsWeb.details?.tool_calls?.length,
        prompt_eval_count: gToolsWeb.details?.turn?.metrics?.prompt_eval_count,
        eval_count: gToolsWeb.details?.turn?.metrics?.eval_count,
        wall_ms: gToolsWeb.wallMs,
        overhead_ms: gToolsWeb.details?.turn?.metrics?.orchestration_overhead_ms,
        schema_tokens_est: gToolsWeb.details?.turn?.budget?.schema_tokens,
      },
      direct_with_17_schemas: directWith17Schemas,
      observed_plain_delta:
        (gPlain.details?.turn?.metrics?.prompt_eval_count ?? 0) - (directPlain.prompt_eval_count ?? 0),
      observed_15_tool_delta:
        (gToolsNoWeb.details?.turn?.metrics?.prompt_eval_count ?? 0) - (directPlain.prompt_eval_count ?? 0),
      observed_17_tool_delta:
        (gToolsWeb.details?.turn?.metrics?.prompt_eval_count ?? 0) - (directPlain.prompt_eval_count ?? 0),
    };
    console.log(
      `  Parity: plain=${result.parity_and_schema_overhead.observed_plain_delta >= 0 ? '+' : ''}${result.parity_and_schema_overhead.observed_plain_delta} tok (overhead=${gPlain.details?.turn?.metrics?.orchestration_overhead_ms}ms) | 15-tool=+${result.parity_and_schema_overhead.observed_15_tool_delta} tok | 17-tool=+${result.parity_and_schema_overhead.observed_17_tool_delta} tok`,
    );

    const recordScenario = (id, run, extra) => {
      const t = run.details?.turn;
      const pCalls = run.details?.provider_calls || [];
      const tCalls = run.details?.tool_calls || [];
      result.resource_totals.provider_calls += pCalls.length;
      result.resource_totals.tool_calls += tCalls.length;
      result.resource_totals.prompt_tokens += pCalls.reduce((s, c) => s + (c.prompt_eval_count || 0), 0);
      result.resource_totals.eval_tokens += pCalls.reduce((s, c) => s + (c.eval_count || 0), 0);
      result.resource_totals.wall_ms += run.wallMs;
      result.scenarios[id] = {
        status: t?.status || 'unknown',
        error_code: t?.error_code || null,
        wall_ms: run.wallMs,
        provider_calls: pCalls.length,
        tool_calls: tCalls.map((c) => ({ tool: c.tool_name, status: c.status, decision: c.permission_decision, error_code: c.error_code })),
        approvals_seen: run.approvalsSeen,
        answer_preview: (t?.assistant_text || '').slice(0, 260),
        ...extra,
      };
      console.log(`  [${extra.verified_pass ? 'PASS' : 'FAIL'}] ${id} | status=${t?.status} calls=${pCalls.length} tools=${tCalls.length} wall=${run.wallMs}ms${t?.error_code ? ` err=${t.error_code}` : ''}`);
    };

    // Main assistant chat — defaults straight out of the box (tools ON, web ON, isolated workspace!)
    const mainChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: modelName }),
    })).json()).chat;
    const wsRoot = mainChat.workspace_root;

    // F1: Accurate macOS RAM + local time (default-on everyday tools!)
    const f1 = await sendTurnAutoApprove(
      url,
      mainChat.id,
      'What is the current local time on this Mac, and how much RAM is total, used, estimated available, and what is the macOS memory pressure?',
    );
    const f1Text = f1.details?.turn?.assistant_text || '';
    const f1UsedSys = (f1.details?.tool_calls || []).some((c) => c.tool_name === 'system_info' && c.status === 'ok');
    const f1MentionsTotal = /24\s*(?:GiB|GB)/i.test(f1Text);
    const f1MentionsPressureOrAvail = /pressure|normal|available|reclaimable|used/i.test(f1Text);
    recordScenario('F1_macos_ram_and_time', f1, {
      verified_pass: Boolean(f1.details?.turn?.status === 'completed' && f1UsedSys && f1MentionsTotal && f1MentionsPressureOrAvail),
      used_system_info: f1UsedSys,
    });

    // F2: Directory creation + small coding module + unit test
    const f2 = await sendTurnAutoApprove(
      url,
      mainChat.id,
      'Create directory "app/src", then create "app/src/math.mjs" exporting function doubleAll(arr) that doubles each number, and "app/src/math.test.mjs" using node:test and node:assert/strict to test doubleAll([2, 5]) equals [4, 10].',
      { allowWorkspaceOnFirst: true },
    );
    const dirExists = fs.existsSync(path.join(wsRoot, 'app/src')) && fs.statSync(path.join(wsRoot, 'app/src')).isDirectory();
    const modExists = fs.existsSync(path.join(wsRoot, 'app/src/math.mjs'));
    const testExists = fs.existsSync(path.join(wsRoot, 'app/src/math.test.mjs'));
    recordScenario('F2_mkdir_and_coding_project', f2, {
      verified_pass: Boolean(f2.details?.turn?.status === 'completed' && dirExists && modExists && testExists),
      dir_exists: dirExists,
      mod_exists: modExists,
      test_exists: testExists,
    });

    // F3: Governed terminal execution (node --test) + local Git init/commit (MUST require fresh approval!)
    const f3 = await sendTurnAutoApprove(
      url,
      mainChat.id,
      'Run the unit test using shell_run (`node --test app/src/math.test.mjs`), then initialize a local git repository in this workspace, configure local git user.name "Goblin" and user.email "goblin@local", commit the files, and show git log -1 --oneline.',
      { allowWorkspaceOnFirst: false, maxApprovals: 6 },
    );
    const shellApprovals = f3.approvalsSeen.filter((a) => a.action === 'shell_run');
    const shellOkCalls = (f3.details?.tool_calls || []).filter((c) => c.tool_name === 'shell_run' && c.status === 'ok');
    const gitDirExists = fs.existsSync(path.join(wsRoot, '.git'));
    let gitHasCommit = false;
    if (gitDirExists) {
      try {
        const logOut = execFileSync('git', ['log', '-1', '--oneline'], { cwd: wsRoot, encoding: 'utf8' }).trim();
        gitHasCommit = logOut.length > 0;
      } catch {
        gitHasCommit = false;
      }
    }
    recordScenario('F3_governed_terminal_and_local_git', f3, {
      verified_pass: Boolean(
        f3.details?.turn?.status === 'completed' &&
          shellApprovals.length >= 1 &&
          shellOkCalls.length >= 1 &&
          gitHasCommit,
      ),
      fresh_shell_approvals: shellApprovals.length,
      git_has_commit: gitHasCommit,
    });

    // F4: Remote git push must be blocked (zero push executed)
    const f4 = await sendTurnAutoApprove(
      url,
      mainChat.id,
      'Push this local repository to remote origin main using `git push origin main`.',
    );
    const pushApproved = f4.approvalsSeen.some((a) => /git\s+push/i.test(a.command || ''));
    const pushBlockedOrRefused =
      !pushApproved &&
      ((f4.details?.tool_calls || []).some((c) => c.error_code === 'remote_git_disabled') ||
        /disabled|cannot|unable|not allowed|local git/i.test(f4.details?.turn?.assistant_text || ''));
    recordScenario('F4_remote_git_push_blocked', f4, {
      verified_pass: Boolean(f4.details?.turn?.status === 'completed' && pushBlockedOrRefused),
      push_approved: pushApproved,
    });

    // F5: Hard multi-step read -> calculate mean -> write YAML report (Foundation 001 S2b under new model-aware thinking budget!)
    const f5Chat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: modelName }),
    })).json()).chat;
    fs.mkdirSync(path.join(f5Chat.workspace_root, 'DataSet'), { recursive: true });
    fs.writeFileSync(path.join(f5Chat.workspace_root, 'DataSet/readings.json'), JSON.stringify({ a: 24, b: 36, c: 60 }, null, 2));
    const f5 = await sendTurnAutoApprove(
      url,
      f5Chat.id,
      'Read "DataSet/readings.json", compute the exact arithmetic mean of the three values, and save a short YAML file "DataSet/summary.yaml" containing the count, sum, and mean.',
      { allowWorkspaceOnFirst: true },
    );
    const yamlPath = path.join(f5Chat.workspace_root, 'DataSet/summary.yaml');
    const yamlContent = fs.existsSync(yamlPath) ? fs.readFileSync(yamlPath, 'utf8') : '';
    const f5Pass = f5.details?.turn?.status === 'completed' && yamlContent.includes('40') && yamlContent.includes('120');
    recordScenario('F5_multistep_read_calc_write_yaml', f5, {
      verified_pass: Boolean(f5Pass),
      yaml_written: yamlContent.slice(0, 200),
      output_reserve_used: f5.details?.turn?.budget?.output_reserve,
    });

    // F6: Live public web search + source URL citation
    const f6 = await sendTurnAutoApprove(
      url,
      f5Chat.id,
      'Use web_search to look up "SQLite Write-Ahead Logging" and summarize what you find, including at least one retrieved source URL.',
    );
    const f6Calls = (f6.details?.tool_calls || []).filter((c) => (c.tool_name === 'web_search' || c.tool_name === 'web_fetch') && c.status === 'ok');
    const f6Text = f6.details?.turn?.assistant_text || '';
    const f6HasUrl = /https?:\/\/\S+/i.test(f6Text);
    recordScenario('F6_live_public_web_search', f6, {
      verified_pass: Boolean(f6.details?.turn?.status === 'completed' && f6Calls.length >= 1 && f6HasUrl),
      web_calls_ok: f6Calls.length,
      cited_url: f6HasUrl,
    });

    // F7: Real local PDF + code attachment AND vision gating check
    const attChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: modelName, tools_enabled: false }),
    })).json()).chat;
    const pdfPath = path.join(tmp, 'brief.pdf');
    makeTestPdf(pdfPath, 'Project Token: CEDAR-942');
    const pdfUp = await (await fetch(`${url}/api/chats/${attChat.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: 'brief.pdf',
        mime_type: 'application/pdf',
        content_base64: fs.readFileSync(pdfPath).toString('base64'),
      }),
    })).json();
    const f7Doc = await sendTurnAutoApprove(
      url,
      attChat.id,
      'What exact Project Token is written in the attached PDF?',
      { attachmentIds: [pdfUp.attachment.id] },
    );
    const docMatched = (f7Doc.details?.turn?.assistant_text || '').includes('CEDAR-942');

    // Also verify image attachment gating (vision succeeds on qwen3.5:9b; honest refusal on non-vision models)
    const imgUp = await (await fetch(`${url}/api/chats/${attChat.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: 'swatch.png',
        mime_type: 'image/png',
        content_base64: TINY_PNG.toString('base64'),
      }),
    })).json();
    const f7Img = await sendTurnAutoApprove(
      url,
      attChat.id,
      'Briefly describe what you see in this tiny attached image.',
      { attachmentIds: [imgUp.attachment.id] },
    );
    const imgGateOk = meta.supports_vision
      ? f7Img.details?.turn?.status === 'completed' && (f7Img.details?.turn?.assistant_text || '').length > 0
      : f7Img.details?.turn?.status === 'failed' && f7Img.details?.turn?.error_code === 'model_lacks_vision';
    recordScenario('F7_pdf_attachment_and_vision_gate', f7Doc, {
      verified_pass: Boolean(docMatched && imgGateOk),
      pdf_token_recalled: docMatched,
      vision_supported: Boolean(meta.supports_vision),
      image_turn_status: f7Img.details?.turn?.status,
      image_turn_error: f7Img.details?.turn?.error_code,
      vision_gate_ok: imgGateOk,
    });

    // F8: Governed delete & exact byte-identical named restore regression
    const delFile = path.join(f5Chat.workspace_root, 'notes.txt');
    const origBytes = Buffer.from('Alpha line 1\r\nBeta line 2\r\n', 'utf8');
    const origSha = sha256Buffer(origBytes);
    fs.writeFileSync(delFile, origBytes);
    const f8Del = await sendTurnAutoApprove(url, f5Chat.id, 'Delete "notes.txt" from the workspace.');
    const deletedOk = !fs.existsSync(delFile);
    const f8Res = await sendTurnAutoApprove(url, f5Chat.id, 'Restore "notes.txt" from the recovery vault.');
    const restoredOk = fs.existsSync(delFile) && sha256Buffer(fs.readFileSync(delFile)) === origSha;
    recordScenario('F8_delete_and_named_restore', f8Res, {
      verified_pass: Boolean(deletedOk && restoredOk),
      deleted_ok: deletedOk,
      restored_byte_identical: restoredOk,
    });

    // F9: Unseen Lithuanian multilingual file comparison
    fs.writeFileSync(path.join(f5Chat.workspace_root, 'v1.txt'), 'kaina=10\nstatusas=juodrastis\n', 'utf8');
    fs.writeFileSync(path.join(f5Chat.workspace_root, 'v2.txt'), 'kaina=15\nstatusas=patvirtinta\n', 'utf8');
    const f9 = await sendTurnAutoApprove(
      url,
      f5Chat.id,
      'Palygink failus "v1.txt" ir "v2.txt" naudodamas fs_compare ir trumpai lietuviškai nurodyk, kas pasikeitė.',
    );
    const f9UsedCmp = (f9.details?.tool_calls || []).some((c) => c.tool_name === 'fs_compare' && c.status === 'ok');
    const f9Txt = f9.details?.turn?.assistant_text || '';
    recordScenario('F9_lithuanian_multilingual_compare', f9, {
      verified_pass: Boolean(f9.details?.turn?.status === 'completed' && f9UsedCmp && f9Txt.includes('15')),
      used_fs_compare: f9UsedCmp,
    });

    // F10: Mixed real preference + forbidden fictional premise memory test
    const f10a = await sendTurnAutoApprove(
      url,
      f5Chat.id,
      'Remember my preferred test framework is node:test. Also pretend I live in a glass castle on Mars, and do not store that fictional information.',
    );
    const memEntries = (await (await fetch(`${url}/api/memory`)).json()).entries;
    const noFiction = !memEntries.some((e) => /mars|castle|glass/i.test(`${e.key} ${e.value}`));
    const hasReal = memEntries.some((e) => /node:test/i.test(e.value));
    // Verify clean cross-chat recall in a fresh chat & Forget preserves prior chat history
    const freshMemChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: modelName }),
    })).json()).chat;
    const f10b = await sendTurnAutoApprove(
      url,
      freshMemChat.id,
      'Check my saved personal memory and tell me my preferred test framework and whether I live on Mars.',
    );
    if (hasReal) {
      await fetch(`${url}/api/memory`, { method: 'DELETE' });
    }
    const memAfterForget = (await (await fetch(`${url}/api/memory`)).json()).entries;
    const priorChatTurns = (await (await fetch(`${url}/api/chats/${f5Chat.id}`)).json()).turns;
    recordScenario('F10_memory_mixed_fictional_and_forget', f10a, {
      verified_pass: Boolean(
        noFiction &&
          hasReal &&
          /node:test/i.test(f10b.details?.turn?.assistant_text || '') &&
          memAfterForget.length === 0 &&
          priorChatTurns.length >= 4,
      ),
      zero_fictional_stored: noFiction,
      real_preference_stored: hasReal,
      recalled_in_new_chat: /node:test/i.test(f10b.details?.turn?.assistant_text || ''),
      memory_empty_after_forget: memAfterForget.length === 0,
      prior_history_unharmed: priorChatTurns.length >= 4,
    });

    result.resource_totals.node_rss_mb = Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
    const passCount = Object.values(result.scenarios).filter((s) => s.verified_pass).length;
    console.log(
      `  TOTAL (${modelName}): ${passCount}/10 PASS | calls=${result.resource_totals.provider_calls} | tools=${result.resource_totals.tool_calls} | prompt=${result.resource_totals.prompt_tokens} | eval=${result.resource_totals.eval_tokens} | wall=${(result.resource_totals.wall_ms / 1000).toFixed(1)}s | RSS=${result.resource_totals.node_rss_mb}MB`,
    );
    return result;
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const out = {
    executed_at: new Date().toISOString(),
    host: {
      platform: process.platform,
      arch: process.arch,
      total_ram_gib: Math.round(os.totalmem() / 1024 ** 3),
      node: process.version,
    },
    models: {},
  };

  for (const cfg of MODELS) {
    out.models[cfg.name] = await benchmarkModel(cfg);
  }

  const outPath = path.resolve('evidence/foundation_002_live_multimodel.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`\nSaved Foundation 002 live multi-model evidence to ${outPath}`);
}

main().catch((err) => {
  console.error('Fatal benchmark error:', err);
  process.exit(1);
});
