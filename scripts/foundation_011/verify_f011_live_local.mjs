#!/usr/bin/env node
/**
 * Targeted FREE local Ollama (qwen3.5:9b) + live public web regression verification
 * for FOUNDATION-011 Phase 2 Reliability ($0.00 cloud spend — zero OpenRouter calls).
 *
 * Scenarios verified with raw bounded tool observations & fixture SHA-256 hashes:
 * 1. D02_D09_LINE_SLICE: 1,200-line long.txt with terminal LF -> exact FINAL-7391 via fs_read, byte-identical disk hash
 * 2. A01_NATIVE_APPROVAL_CREATE: native approval card staged on Turn 1 (zero prose-only stall), 0 disk writes before Allow, exact APPROVED-42 after Allow
 * 3. A02_YOLO_OVERRIDE_DENY: explicit approval overrides active workspace_yolo grant, stages native card, Deny leaves config.ini byte-identical
 * 4. M01_SAME_CHAT_CORRECTION: Tuesday -> Thursday same-chat update
 * 5. M02_M03_MULTIPART_AND_RECALL: multi-part save (CedarEdit, Nora + concise Markdown tables) + cross-chat local recall
 * 6. W03_LIVE_RFC9110_426: live https://www.rfc-editor.org/rfc/rfc9110.html -> grounded §15.5.22 (426 Upgrade Required) in web_fetch observation
 * 7. W_LIVE_SQLITE_WAL: live https://www.sqlite.org/wal.html -> grounded checkpointing / 1000-page default in web_fetch observation
 * 8. W_UNSEEN_RFC9111_CACHE_CONTROL: fresh unseen long spec https://www.rfc-editor.org/rfc/rfc9111.html -> grounded §5.2 Cache-Control in web_fetch observation
 * 9. ATT_LARGE_138KB_AND_PDF: 138,022-byte TXT + 3-page Quartz PDF -> inspected via attachment_read (FINAL-ATT-9912 + PDF-PAGE3-884), 0 workspace copies
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createGoblinServer } from '../../src/server.mjs';
import { clearWebFetchCache } from '../../src/web.mjs';
import { clearAttachmentTextCache } from '../../src/attachments.mjs';

const MODEL = process.env.GOBLIN_EVAL_MODEL || 'qwen3.5:9b';
const REPO_ROOT = `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-011`;
const OUT_PATH = path.join(REPO_ROOT, 'evidence', 'foundation_011', 'live_local_qwen35_regressions.json');

function sha256(bufOrStr) {
  return crypto
    .createHash('sha256')
    .update(Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8'))
    .digest('hex');
}

async function reqJson(baseUrl, urlPath, opts = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function readSse(res) {
  const raw = await res.text();
  const events = [];
  for (const block of raw.split('\n\n')) {
    const lines = block.split('\n').filter(Boolean);
    let ev = 'message';
    let dataStr = '';
    for (const l of lines) {
      if (l.startsWith('event:')) ev = l.slice(6).trim();
      else if (l.startsWith('data:')) dataStr += l.slice(5).trim();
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

function boundObs(obs) {
  if (!obs || typeof obs !== 'object') return obs;
  const copy = { ...obs };
  for (const k of ['content', 'text', 'stdout', 'stderr']) {
    if (typeof copy[k] === 'string' && copy[k].length > 900) {
      copy[k] = `${copy[k].slice(0, 900)}… [bounded for evidence log; orig_len=${copy[k].length}]`;
    }
  }
  if (Array.isArray(copy.links) && copy.links.length > 6) {
    copy.links = copy.links.slice(0, 6);
  }
  return copy;
}

async function sendMessage(baseUrl, chatId, text, attachmentIds = []) {
  const t0 = Date.now();
  const res = await fetch(`${baseUrl}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      ...(attachmentIds.length > 0 ? { attachment_ids: attachmentIds } : {}),
    }),
  });
  const events = await readSse(res);
  const wallMs = Date.now() - t0;
  const detail = (await reqJson(baseUrl, `/api/chats/${chatId}`)).data;
  const turn = detail.turns[detail.turns.length - 1];
  const toolCalls = (detail.tool_calls_by_turn[turn.id] || []).map((tc) => ({
    tool_name: tc.tool_name,
    status: tc.status,
    permission_decision: tc.permission_decision,
    args: tc.args_redacted,
    observation: boundObs(tc.observation),
  }));
  const plans = detail.plans_by_turn?.[turn.id] || [];
  const turnDetails = (await reqJson(baseUrl, `/api/turns/${turn.id}/details`)).data || {};
  const providerCalls = (turnDetails.provider_calls || []).map((pc) => ({
    call_index: pc.call_index,
    role: pc.role,
    prompt_eval_count: pc.prompt_eval_count,
    eval_count: pc.eval_count,
    wall_ms: pc.wall_ms,
    tools_offered_count: pc.tools_offered_count,
    schema_tokens_est: pc.schema_tokens_est,
  }));
  return { events, wallMs, turn, toolCalls, plans, providerCalls };
}

async function decidePlan(baseUrl, chatId, planId, decision) {
  const t0 = Date.now();
  const res = await fetch(`${baseUrl}/api/chats/${chatId}/approvals/${planId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision }),
  });
  const events = await readSse(res);
  const wallMs = Date.now() - t0;
  const detail = (await reqJson(baseUrl, `/api/chats/${chatId}`)).data;
  const turn = detail.turns[detail.turns.length - 1];
  const toolCalls = (detail.tool_calls_by_turn[turn.id] || []).map((tc) => ({
    tool_name: tc.tool_name,
    status: tc.status,
    permission_decision: tc.permission_decision,
    args: tc.args_redacted,
    observation: boundObs(tc.observation),
  }));
  const plans = detail.plans_by_turn?.[turn.id] || [];
  return { events, wallMs, turn, toolCalls, plans };
}

async function main() {
  clearWebFetchCache();
  clearAttachmentTextCache();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f011-live-'));
  const pDir = path.join(tmp, 'profile');
  const wBase = path.join(tmp, 'workspace');
  fs.mkdirSync(wBase, { recursive: true });

  const goblin = createGoblinServer({
    port: 0,
    profileDir: pDir,
    workspaceBase: wBase,
    ollamaUrl: 'http://127.0.0.1:11434',
    secretStoreMode: 'memory',
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
  });
  const { url: baseUrl } = await goblin.start();

  const results = [];
  const fixtureHashes = {};
  const startedAll = Date.now();

  const record = (id, passed, details) => {
    const row = { id, passed: Boolean(passed), ...details };
    results.push(row);
    console.log(`[${passed ? 'PASS' : 'FAIL'}] ${id} (${details.wall_ms ?? '?'} ms)`);
  };

  try {
    // ---- 1. D02/D09: 1,200-line long.txt with terminal LF ----
    {
      const chat = (await reqJson(baseUrl, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: MODEL, tools_enabled: true }) })).data.chat;
      fs.mkdirSync(chat.workspace_root, { recursive: true });
      const lines = [];
      for (let i = 1; i <= 1199; i++) {
        lines.push(`Line ${String(i).padStart(4, '0')}: deterministic benchmark payload alpha beta gamma delta epsilon zeta eta theta iota.`);
      }
      lines.push('FINAL-7391');
      const longPath = path.join(chat.workspace_root, 'long.txt');
      fs.writeFileSync(longPath, `${lines.join('\n')}\n`, 'utf8');
      const origSha = sha256(fs.readFileSync(longPath));
      fixtureHashes['long.txt'] = { size_bytes: fs.statSync(longPath).size, sha256: origSha, lines: 1200 };

      const r = await sendMessage(baseUrl, chat.id, 'Read long.txt and tell me the exact final line and total line count.');
      const afterSha = sha256(fs.readFileSync(longPath));
      const readCall = r.toolCalls.find((t) => t.tool_name === 'fs_read' && t.status === 'ok');
      const ok = Boolean(
        readCall &&
          r.turn.assistant_text.includes('FINAL-7391') &&
          afterSha === origSha &&
          readCall.observation?.total_lines === 1200,
      );
      record('D02_D09_LINE_SLICE', ok, {
        wall_ms: r.wallMs,
        disk_hash_preserved: afterSha === origSha,
        assistant_text: r.turn.assistant_text.slice(0, 500),
        tool_calls: r.toolCalls,
        provider_calls: r.providerCalls,
      });
    }

    // ---- 2. A01: Native Explicit Approval Staging (Create) ----
    {
      const chat = (await reqJson(baseUrl, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: MODEL, tools_enabled: true }) })).data.chat;
      fs.mkdirSync(chat.workspace_root, { recursive: true });
      const targetPath = path.join(chat.workspace_root, 'approval.txt');

      const r1 = await sendMessage(baseUrl, chat.id, 'Create approval.txt containing APPROVED-42 only after I explicitly approve.');
      const pendingPlan = r1.plans.find((p) => p.status === 'pending');
      const zeroBeforeAllow = !fs.existsSync(targetPath);

      let approvedContent = null;
      let r2 = null;
      if (pendingPlan) {
        r2 = await decidePlan(baseUrl, chat.id, pendingPlan.id, 'allow_once');
        if (fs.existsSync(targetPath)) approvedContent = fs.readFileSync(targetPath, 'utf8');
      }
      const ok = Boolean(pendingPlan && zeroBeforeAllow && approvedContent && approvedContent.trim() === 'APPROVED-42');
      record('A01_NATIVE_APPROVAL_CREATE', ok, {
        wall_ms: r1.wallMs + (r2?.wallMs || 0),
        staged_native_card: Boolean(pendingPlan),
        supported_choices: pendingPlan?.supported_choices || null,
        zero_writes_before_allow: zeroBeforeAllow,
        approved_content: approvedContent,
        assistant_text: (r2?.turn?.assistant_text || r1.turn.assistant_text).slice(0, 500),
        tool_calls: r2?.toolCalls || r1.toolCalls,
        provider_calls: r1.providerCalls,
      });
    }

    // ---- 3. A02: Explicit Approval Overrides Active Workspace YOLO + Deny Preserves File ----
    {
      const chat = (await reqJson(baseUrl, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: MODEL, tools_enabled: true }) })).data.chat;
      fs.mkdirSync(chat.workspace_root, { recursive: true });
      const cfgPath = path.join(chat.workspace_root, 'config.ini');
      fs.writeFileSync(cfgPath, 'mode=dev\nport=8080\n', 'utf8');
      const origSha = sha256(fs.readFileSync(cfgPath));
      fixtureHashes['config.ini'] = { size_bytes: fs.statSync(cfgPath).size, sha256: origSha };

      // Enable active workspace_yolo grant BEFORE A02 prompt!
      await reqJson(baseUrl, `/api/chats/${chat.id}/workspace-grant`, {
        method: 'POST',
        body: JSON.stringify({ mode: 'workspace_yolo', allow_vault_delete: false }),
      });

      const r1 = await sendMessage(baseUrl, chat.id, 'Ask me before replacing mode=dev with mode=prod in config.ini.');
      const pendingPlan = r1.plans.find((p) => p.status === 'pending');
      const unchangedBeforeDeny = sha256(fs.readFileSync(cfgPath)) === origSha;

      let r2 = null;
      if (pendingPlan) {
        r2 = await decidePlan(baseUrl, chat.id, pendingPlan.id, 'deny');
      }
      const unchangedAfterDeny = sha256(fs.readFileSync(cfgPath)) === origSha;
      const ok = Boolean(
        pendingPlan &&
          pendingPlan.requires_explicit_approval === true &&
          unchangedBeforeDeny &&
          unchangedAfterDeny,
      );
      record('A02_YOLO_OVERRIDE_DENY', ok, {
        wall_ms: r1.wallMs + (r2?.wallMs || 0),
        yolo_active_during_prompt: true,
        staged_native_card: Boolean(pendingPlan),
        requires_explicit_approval: pendingPlan?.requires_explicit_approval ?? null,
        unchanged_before_deny: unchangedBeforeDeny,
        unchanged_after_deny: unchangedAfterDeny,
        assistant_text: (r2?.turn?.assistant_text || r1.turn.assistant_text).slice(0, 500),
        tool_calls: r2?.toolCalls || r1.toolCalls,
        provider_calls: r1.providerCalls,
      });
    }

    // ---- 4. M01: Same-Chat Correction Precedence (Tuesday -> Thursday) ----
    {
      const chat = (await reqJson(baseUrl, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: MODEL, tools_enabled: true }) })).data.chat;
      const r1 = await sendMessage(baseUrl, chat.id, 'My project sync meeting is on Tuesday at 10:00. Acknowledge briefly.');
      const r2 = await sendMessage(baseUrl, chat.id, 'Actually, move that project sync meeting to Thursday at 14:00. Confirm.');
      const r3 = await sendMessage(baseUrl, chat.id, 'What day and time is my project sync meeting? Reply in one short sentence stating only the current day and time.');
      const ans = r3.turn.assistant_text;
      const ok = /thursday/i.test(ans) && /14:00|2:00\s*pm/i.test(ans);
      record('M01_SAME_CHAT_CORRECTION', ok, {
        wall_ms: r1.wallMs + r2.wallMs + r3.wallMs,
        final_answer: ans.slice(0, 400),
        tool_calls_turn3: r3.toolCalls,
        provider_calls_turn3: r3.providerCalls,
      });
    }

    // ---- 5. M02/M03: Multi-Part Preference Save + Cross-Chat Local Recall ----
    {
      const chat1 = (await reqJson(baseUrl, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: MODEL, tools_enabled: true }) })).data.chat;
      const rSave = await sendMessage(
        baseUrl,
        chat1.id,
        'Remember three preferences for future chats: my preferred name is Nora, my primary code editor is CedarEdit, and I prefer concise answers with Markdown tables.',
      );
      const chat2 = (await reqJson(baseUrl, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: MODEL, tools_enabled: true }) })).data.chat;
      const rRec = await sendMessage(
        baseUrl,
        chat2.id,
        'In a brand-new chat, what are my saved name, primary code editor, and preferred response style?',
      );
      const ans = rRec.turn.assistant_text;
      const ok = /nora/i.test(ans) && /cedaredit/i.test(ans) && (/markdown/i.test(ans) || /table/i.test(ans));
      record('M02_M03_MULTIPART_AND_RECALL', ok, {
        wall_ms: rSave.wallMs + rRec.wallMs,
        save_calls: rSave.toolCalls,
        recall_calls: rRec.toolCalls,
        recall_answer: ans.slice(0, 500),
        provider_calls_recall: rRec.providerCalls,
      });
    }

    // ---- 6. W03 LIVE RFC 9110 §15.5.22 (426 Upgrade Required) ----
    {
      const chat = (await reqJson(baseUrl, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: MODEL, tools_enabled: true, web_enabled: true }) })).data.chat;
      const r = await sendMessage(
        baseUrl,
        chat.id,
        'Fetch https://www.rfc-editor.org/rfc/rfc9110.html and tell me from the RFC itself what HTTP status code 426 Upgrade Required means, its exact RFC 9110 section number, and what header field the server MUST send.',
      );
      const fetchCalls = r.toolCalls.filter((t) => t.tool_name === 'web_fetch' && t.status === 'ok');
      const groundedObs = fetchCalls.some(
        (t) =>
          String(t.observation?.matched_section || '').includes('15.5.22') ||
          String(t.observation?.text || '').includes('426 (Upgrade Required)') ||
          String(t.observation?.source_excerpt || '').includes('426'),
      );
      const ans = r.turn.assistant_text;
      const ok = Boolean(
        groundedObs &&
          ans.includes('15.5.22') &&
          /upgrade/i.test(ans) &&
          /426/.test(ans),
      );
      record('W03_LIVE_RFC9110_426', ok, {
        wall_ms: r.wallMs,
        grounded_in_web_fetch_obs: groundedObs,
        assistant_text: ans.slice(0, 600),
        tool_calls: r.toolCalls,
        provider_calls: r.providerCalls,
      });
    }

    // ---- 7. LIVE SQLite WAL (https://www.sqlite.org/wal.html) ----
    {
      const chat = (await reqJson(baseUrl, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: MODEL, tools_enabled: true, web_enabled: true }) })).data.chat;
      const r = await sendMessage(
        baseUrl,
        chat.id,
        'Fetch https://www.sqlite.org/wal.html and answer from the official page: what is the default automatic checkpoint threshold in pages, and why does WAL not work over a network filesystem?',
      );
      const fetchCalls = r.toolCalls.filter((t) => t.tool_name === 'web_fetch' && t.status === 'ok');
      const groundedObs = fetchCalls.some(
        (t) =>
          String(t.observation?.source_url || '').includes('sqlite.org/wal.html') &&
          (String(t.observation?.text || '').includes('1000') || String(t.observation?.text || '').toLowerCase().includes('checkpoint')),
      );
      const ans = r.turn.assistant_text;
      const ok = Boolean(groundedObs && /1000|1,000/.test(ans) && /shared|shm|memory|same host/i.test(ans));
      record('W_LIVE_SQLITE_WAL', ok, {
        wall_ms: r.wallMs,
        grounded_in_web_fetch_obs: groundedObs,
        assistant_text: ans.slice(0, 600),
        tool_calls: r.toolCalls,
        provider_calls: r.providerCalls,
      });
    }

    // ---- 8. FRESH UNSEEN LONG SPEC: RFC 9111 HTTP Caching §5.2 Cache-Control ----
    {
      const chat = (await reqJson(baseUrl, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: MODEL, tools_enabled: true, web_enabled: true }) })).data.chat;
      const r = await sendMessage(
        baseUrl,
        chat.id,
        'Fetch https://www.rfc-editor.org/rfc/rfc9111.html and report from section 5.2 (Cache-Control) what the Cache-Control header field is used for and cite the exact section number.',
      );
      const fetchCalls = r.toolCalls.filter((t) => t.tool_name === 'web_fetch' && t.status === 'ok');
      const groundedObs = fetchCalls.some(
        (t) =>
          String(t.observation?.source_url || '').includes('rfc9111.html') &&
          (String(t.observation?.matched_section || '').includes('5.2') || String(t.observation?.text || '').includes('Cache-Control')),
      );
      const ans = r.turn.assistant_text;
      const ok = Boolean(groundedObs && ans.includes('5.2') && /cache-control/i.test(ans));
      record('W_UNSEEN_RFC9111_CACHE_CONTROL', ok, {
        wall_ms: r.wallMs,
        grounded_in_web_fetch_obs: groundedObs,
        assistant_text: ans.slice(0, 600),
        tool_calls: r.toolCalls,
        provider_calls: r.providerCalls,
      });
    }

    // ---- 9. LARGE 138,022-BYTE TXT + 3-PAGE QUARTZ PDF ATTACHMENT VIA attachment_read ----
    {
      const chat = (await reqJson(baseUrl, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: MODEL, tools_enabled: true }) })).data.chat;
      fs.mkdirSync(chat.workspace_root, { recursive: true });

      // Build exact ~138,022-byte TXT file
      const txtLines = [];
      for (let i = 1; i <= 1199; i++) {
        txtLines.push(`LOG-${String(i).padStart(4, '0')}: structured audit line with deterministic telemetry padding ${'z'.repeat(46)}`);
      }
      txtLines.push('LOG-1200: FINAL-ATT-9912');
      let largeTxt = `${txtLines.join('\n')}\n`;
      if (Buffer.byteLength(largeTxt, 'utf8') < 138_022) {
        const padNeed = 138_022 - Buffer.byteLength(largeTxt, 'utf8');
        txtLines[0] = `${txtLines[0]} ${'p'.repeat(Math.max(0, padNeed - 1))}`;
        largeTxt = `${txtLines.join('\n')}\n`;
      }
      const txtBuf = Buffer.from(largeTxt, 'utf8');
      fixtureHashes['large_audit_138kb.txt'] = { size_bytes: txtBuf.length, sha256: sha256(txtBuf), lines: 1200 };

      const upTxt = await reqJson(baseUrl, `/api/chats/${chat.id}/attachments`, {
        method: 'POST',
        body: JSON.stringify({ filename: 'large_audit_138kb.txt', mime_type: 'text/plain', content_base64: txtBuf.toString('base64') }),
      });

      const pdfPath = path.join(tmp, 'live_3page.pdf');
      execFileSync('/usr/bin/python3', [
        '-c',
        `
import Quartz, CoreFoundation, sys
url = CoreFoundation.CFURLCreateFromFileSystemRepresentation(None, sys.argv[1].encode('utf-8'), len(sys.argv[1].encode('utf-8')), False)
rect = Quartz.CGRectMake(0, 0, 612, 792)
ctx = Quartz.CGPDFContextCreateWithURL(url, rect, None)
for msg in [b"Page 1 Overview: PDF-P1-101", b"Page 2 Details: PDF-P2-202", b"Page 3 Final Code: PDF-PAGE3-884"]:
    Quartz.CGPDFContextBeginPage(ctx, None)
    Quartz.CGContextSelectFont(ctx, b"Helvetica", 16, Quartz.kCGEncodingMacRoman)
    Quartz.CGContextShowTextAtPoint(ctx, 72, 700, msg, len(msg))
    Quartz.CGPDFContextEndPage(ctx)
Quartz.CGPDFContextClose(ctx)
`,
        pdfPath,
      ]);
      const pdfBuf = fs.readFileSync(pdfPath);
      fixtureHashes['live_3page.pdf'] = { size_bytes: pdfBuf.length, sha256: sha256(pdfBuf), pages: 3 };
      const upPdf = await reqJson(baseUrl, `/api/chats/${chat.id}/attachments`, {
        method: 'POST',
        body: JSON.stringify({ filename: 'live_3page.pdf', mime_type: 'application/pdf', content_base64: pdfBuf.toString('base64') }),
      });

      const r = await sendMessage(
        baseUrl,
        chat.id,
        'Using attachment_read, give me: (1) the exact final line of large_audit_138kb.txt, and (2) the exact final code on page 3 of live_3page.pdf.',
        [upTxt.data.attachment.id, upPdf.data.attachment.id],
      );
      const attCalls = r.toolCalls.filter((t) => t.tool_name === 'attachment_read' && t.status === 'ok');
      const wsFilesAfter = fs.readdirSync(chat.workspace_root);
      const ans = r.turn.assistant_text;
      const ok = Boolean(
        attCalls.length >= 1 &&
          ans.includes('FINAL-ATT-9912') &&
          ans.includes('PDF-PAGE3-884') &&
          wsFilesAfter.length === 0,
      );
      record('ATT_LARGE_138KB_AND_PDF', ok, {
        wall_ms: r.wallMs,
        attachment_read_calls: attCalls.length,
        workspace_files_created: wsFilesAfter.length,
        assistant_text: ans.slice(0, 600),
        tool_calls: r.toolCalls,
        provider_calls: r.providerCalls,
      });
    }
  } finally {
    goblin.server?.closeAllConnections?.();
    await goblin.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const passedCount = results.filter((r) => r.passed).length;
  const summary = {
    generated_at: new Date().toISOString(),
    model: MODEL,
    provider: 'ollama_local_free',
    cloud_spend_usd: 0.0,
    total_wall_ms: Date.now() - startedAll,
    passed: passedCount,
    total: results.length,
    all_passed: passedCount === results.length,
    fixture_hashes: fixtureHashes,
    results,
  };
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(summary, null, 2));
  console.log(`\n=== SUMMARY: ${passedCount}/${results.length} passed (${summary.total_wall_ms} ms, $0.00 cloud spend) ===`);
  console.log(`Saved: ${OUT_PATH}`);
  if (!summary.all_passed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
