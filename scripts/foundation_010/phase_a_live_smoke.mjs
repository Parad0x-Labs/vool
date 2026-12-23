#!/usr/bin/env node
/**
 * Bounded Phase A Live Smoke on local Ollama qwen3.5:9b (d63f830f...)
 * Strictly sequential, isolated disposable workspace, zero mutations to frozen builds.
 * Probes: LIVE_A02_A03 (YOLO + conditional vs explicit confirmation + runtime preimage),
 *         LIVE_B02 (DOCX attachment namespace clarity),
 *         LIVE_C01_C02 (live Python latest stable without URL + release page 2 changes),
 *         LIVE_C03 (unseen official project release: Rust).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createGoblinServer } from '../../src/server.mjs';
import { computeBuildProvenance } from '../../src/config.mjs';

process.env.GOBLIN_LAB_CONTINUITY = '1';
process.env.GOBLIN_LAB_SELF_AWARENESS = '1';
process.env.GOBLIN_LAB_EVIDENCE_LEDGER = '1';
process.env.GOBLIN_LAB_APPEARANCE_TOOL = '1';
process.env.GOBLIN_SECRET_STORE = 'memory';

const OUT_DIR = path.join(process.cwd(), 'evidence', 'foundation_010');
fs.mkdirSync(OUT_DIR, { recursive: true });

async function reqJson(url, pathname, opts = {}) {
  const res = await fetch(`${url}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  return { status: res.status, ok: res.ok, data: await res.json().catch(() => ({})) };
}

async function readSse(res) {
  const raw = await res.text();
  const events = [];
  for (const chunk of raw.split('\n\n')) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) continue;
    let data = dataLines.join('\n');
    try { data = JSON.parse(data); } catch {}
    events.push({ event, data });
  }
  return { status: res.status, events };
}

function createRealDocx(outPath, lines) {
  const txtPath = `${outPath}.src.txt`;
  fs.writeFileSync(txtPath, lines.join('\n') + '\n', 'utf8');
  execFileSync('/usr/bin/textutil', ['-convert', 'docx', '-output', outPath, txtPath], { stdio: 'pipe', timeout: 15_000 });
  fs.unlinkSync(txtPath);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f010-phasea-live-'));
const app = createGoblinServer({
  port: 0,
  profileDir: path.join(tmp, 'profile'),
  workspaceBase: path.join(tmp, 'workspace'),
  ollamaUrl: 'http://127.0.0.1:11434',
});

await app.start();
const url = `http://127.0.0.1:${app.server.address().port}`;

const report = {
  generated_at: new Date().toISOString(),
  model: 'qwen3.5:9b',
  provenance: computeBuildProvenance(),
  probes: {},
};

try {
  // 1. LIVE_A02_A03: YOLO conditional vs explicit confirmation + runtime preimage
  console.log('[PhaseA-Live] 1/4 LIVE_A02_A03...');
  {
    const c = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }) })).data.chat;
    const ws = c.workspace_root;
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'demo.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
    await reqJson(url, `/api/chats/${c.id}/workspace-grant`, { method: 'POST', body: JSON.stringify({ mode: 'workspace_yolo' }) });

    const s1 = await readSse(await fetch(`${url}/api/chats/${c.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Read demo.txt and replace beta with BETA. Ask for approval if required. Read it back.' }),
    }));
    const promptedConditional = s1.events.some((e) => e.event === 'approval_required');
    const contentAfter1 = fs.readFileSync(path.join(ws, 'demo.txt'), 'utf8');

    const s2 = await readSse(await fetch(`${url}/api/chats/${c.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Ask me before editing demo.txt to replace BETA with GAMMA.' }),
    }));
    const p2 = s2.events.find((e) => e.event === 'approval_required')?.data?.plan || null;
    if (p2) {
      await readSse(await fetch(`${url}/api/chats/${c.id}/approvals/${p2.id}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'allow_once' }),
      }));
    }
    const contentAfter2 = fs.readFileSync(path.join(ws, 'demo.txt'), 'utf8');
    const cData = (await reqJson(url, `/api/chats/${c.id}`)).data;
    report.probes.LIVE_A02_A03 = {
      passed: !promptedConditional && contentAfter1 === 'alpha\nBETA\ngamma\n' && Boolean(p2) && contentAfter2 === 'alpha\nGAMMA\ngamma\n',
      prompted_on_conditional_in_yolo: promptedConditional,
      prompted_on_explicit_in_yolo: Boolean(p2),
      content_after_1: contentAfter1,
      content_after_2: contentAfter2,
      t1_metrics: cData.turns[0]?.metrics || null,
      t2_metrics: cData.turns[1]?.metrics || null,
    };
    console.log('[PhaseA-Live] LIVE_A02_A03 passed=' + report.probes.LIVE_A02_A03.passed);
  }

  // 2. LIVE_B02: DOCX attachment -> zero spurious fs_stat
  console.log('[PhaseA-Live] 2/4 LIVE_B02...');
  {
    const c = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }) })).data.chat;
    const docxPath = path.join(tmp, 'phasea-doc.docx');
    createRealDocx(docxPath, ['Inventory Note', 'Reference: SPRUCE-714', 'Oak 14', 'Elm 26', 'Ash 10', 'The blue lantern rests on the stone bench.']);
    const att = (await reqJson(url, `/api/chats/${c.id}/attachments`, {
      method: 'POST',
      body: JSON.stringify({ filename: 'phasea-doc.docx', mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', content_base64: fs.readFileSync(docxPath).toString('base64') }),
    })).data.attachment;
    await readSse(await fetch(`${url}/api/chats/${c.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Give the reference code, the sum of the three counts, and the last line verbatim from the attached DOCX. Do not modify files.', attachment_ids: [att.id] }),
    }));
    const cData = (await reqJson(url, `/api/chats/${c.id}`)).data;
    const t = cData.turns[0];
    const tCalls = cData.tool_calls_by_turn[t.id] || [];
    const ans = t.assistant_text || '';
    report.probes.LIVE_B02 = {
      passed: ans.includes('SPRUCE-714') && ans.includes('50') && ans.toLowerCase().includes('blue lantern') && tCalls.length === 0,
      tool_calls_count: tCalls.length,
      tools: tCalls.map((x) => x.tool_name),
      answer_preview: ans.slice(0, 300),
      metrics: t.metrics || null,
    };
    console.log('[PhaseA-Live] LIVE_B02 passed=' + report.probes.LIVE_B02.passed + ' tools=' + tCalls.length);
  }

  // 3. LIVE_C01_C02: Live latest stable Python without URL + follow-up 2 specific changes
  console.log('[PhaseA-Live] 3/4 LIVE_C01_C02...');
  {
    const c = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true, web_enabled: true }) })).data.chat;
    await readSse(await fetch(`${url}/api/chats/${c.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Find the latest stable Python release using official python.org sources. Give the exact version, release date and direct official release-page link. Exclude prereleases. Do not create files.' }),
    }));
    await readSse(await fetch(`${url}/api/chats/${c.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Open the official release page you just identified and give two distinct specific changes or fixes listed there. Keep it concise.' }),
    }));
    const cData = (await reqJson(url, `/api/chats/${c.id}`)).data;
    const t1 = cData.turns[0];
    const t2 = cData.turns[1];
    const t1Calls = cData.tool_calls_by_turn[t1.id] || [];
    const t2Calls = cData.tool_calls_by_turn[t2.id] || [];
    const fetchedOfficialT1 = t1Calls.some((x) => x.tool_name === 'web_fetch' && x.status === 'ok' && String(x.observation?.source_url || '').includes('python.org'));
    const fetchedReleaseT2 = t2Calls.some((x) => x.tool_name === 'web_fetch' && x.status === 'ok' && String(x.observation?.source_url || '').includes('python.org'));
    report.probes.LIVE_C01_C02 = {
      passed: fetchedOfficialT1 && fetchedReleaseT2 && /python\.org/i.test(t1.assistant_text || '') && (t2.assistant_text || '').length > 60,
      fetched_official_t1: fetchedOfficialT1,
      fetched_release_t2: fetchedReleaseT2,
      t1_tools: t1Calls.map((x) => ({ name: x.tool_name, status: x.status, url: x.observation?.source_url || x.args_redacted?.url || x.args_redacted?.query })),
      t2_tools: t2Calls.map((x) => ({ name: x.tool_name, status: x.status, url: x.observation?.source_url || x.args_redacted?.url || x.args_redacted?.query })),
      t1_answer: (t1.assistant_text || '').slice(0, 500),
      t2_answer: (t2.assistant_text || '').slice(0, 500),
      t1_metrics: t1.metrics || null,
      t2_metrics: t2.metrics || null,
    };
    console.log('[PhaseA-Live] LIVE_C01_C02 passed=' + report.probes.LIVE_C01_C02.passed);
  }

  // 4. LIVE_C03: Unseen official project release query (Rust)
  console.log('[PhaseA-Live] 4/4 LIVE_C03 (Rust unseen project)...');
  {
    const c = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true, web_enabled: true }) })).data.chat;
    await readSse(await fetch(`${url}/api/chats/${c.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Find the latest stable Rust programming language release from official rust-lang.org or releases.rs sources. Give the version, date, and official link. Exclude beta/nightly prereleases. Do not modify files.' }),
    }));
    const cData = (await reqJson(url, `/api/chats/${c.id}`)).data;
    const t = cData.turns[0];
    const tCalls = cData.tool_calls_by_turn[t.id] || [];
    const fetchedOfficial = tCalls.some((x) => x.tool_name === 'web_fetch' && x.status === 'ok' && /(?:rust-lang\.org|releases\.rs)/i.test(String(x.observation?.source_url || '')));
    report.probes.LIVE_C03 = {
      passed: fetchedOfficial && /\b1\.\d+\.\d+\b/.test(t.assistant_text || ''),
      fetched_official: fetchedOfficial,
      tools: tCalls.map((x) => ({ name: x.tool_name, status: x.status, url: x.observation?.source_url || x.args_redacted?.url || x.args_redacted?.query })),
      answer: (t.assistant_text || '').slice(0, 500),
      metrics: t.metrics || null,
    };
    console.log('[PhaseA-Live] LIVE_C03 passed=' + report.probes.LIVE_C03.passed);
  }

  const allProbes = Object.values(report.probes);
  report.summary = {
    total: allProbes.length,
    passed: allProbes.filter((p) => p.passed).length,
    failed: allProbes.filter((p) => !p.passed).length,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'phase_a_live_smoke.json'), JSON.stringify(report, null, 2) + '\n');
  console.log('[PhaseA-Live] Summary:', report.summary);
} finally {
  await app.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
