#!/usr/bin/env python3
"""
FOUNDATION-009 Real macOS Chrome Playwright End-to-End Verification:
Exercises L01, L02, L03, L04, L06, L07, L09, L11, L15 in real Google Chrome
with strict CSP, zero console/page errors, zero horizontal overflow, and
visual screenshots of pending approval + queue + Stop & Send Now + settled state.
"""
import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

REPO_ROOT = Path(os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-009"))
EVIDENCE_DIR = REPO_ROOT / 'evidence' / 'foundation_009'
EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)

HARNESS_JS = r"""
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [repoRoot, profileDir, workspaceBase] = process.argv.slice(2);
const { createGoblinServer } = await import(pathToFileURL(path.join(repoRoot, 'src/server.mjs')).href);

const mockOllama = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const bodyText = Buffer.concat(chunks).toString('utf8');
  if (req.url === '/api/version') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ version: '0.40.14-mock' }));
  }
  if (req.url === '/api/tags') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      models: [{
        name: 'qwen3.5:9b',
        digest: 'd63f830f28d515fefea546f213fca7a75e9dd5176ef51a6deabc952d1c99a911',
        size: 7639229431,
        details: { parameter_size: '9.7B', quantization_level: 'Q4_K_M', family: 'qwen35' },
      }],
    }));
  }
  if (req.url === '/api/ps') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ models: [] }));
  }
  if (req.url === '/api/show') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      model_info: { 'qwen35.context_length': 262144 },
      capabilities: ['completion', 'tools', 'thinking'],
      details: { parameter_size: '9.7B', quantization_level: 'Q4_K_M', family: 'qwen35' },
    }));
  }
  if (req.url === '/api/chat') {
    const parsed = JSON.parse(bodyText || '{}');
    const msgs = parsed.messages || [];
    const last = msgs[msgs.length - 1];
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });

    const finish = (content = '', tool_calls = null, thinking = '') => {
      if (thinking) {
        res.write(JSON.stringify({ model: parsed.model, message: { role: 'assistant', thinking, content: '' }, done: false }) + '\n');
      }
      if (content) {
        res.write(JSON.stringify({ model: parsed.model, message: { role: 'assistant', content }, done: false }) + '\n');
      }
      res.write(JSON.stringify({
        model: parsed.model,
        message: { role: 'assistant', content: '', ...(tool_calls ? { tool_calls } : {}) },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 240,
        eval_count: 35,
        total_duration: 25_000_000,
      }) + '\n');
      res.end();
    };

    if (lastUser.includes('SLOW_GEN')) {
      res.write(JSON.stringify({ model: parsed.model, message: { role: 'assistant', thinking: 'Streaming slow answer...', content: '' }, done: false }) + '\n');
      await new Promise((r) => setTimeout(r, 150));
      if (res.destroyed || res.writableEnded) return;
      res.write(JSON.stringify({ model: parsed.model, message: { role: 'assistant', content: 'Slow partial output. ' }, done: false }) + '\n');
      await new Promise((r) => setTimeout(r, 650));
      if (res.destroyed || res.writableEnded) return;
      return finish('Finished slow answer.');
    }

    if (lastUser.includes('queue-boundary-test.txt') && last.role === 'user') {
      await new Promise((r) => setTimeout(r, 40));
      return finish('', [{ id: 'tc_t07', function: { name: 'fs_write', arguments: { path: 'queue-boundary-test.txt', content: 'ORIGINAL' } } }], 'Preparing to create queue-boundary-test.txt.');
    }

    if (lastUser.includes('I changed my mind') && last.role === 'user') {
      await new Promise((r) => setTimeout(r, 40));
      return finish('', [{ id: 'tc_t08', function: { name: 'fs_stat', arguments: { path: 'queue-boundary-test.txt' } } }], 'Prior pending plan was cancelled before execution; verifying absence of queue-boundary-test.txt.');
    }

    if (lastUser.includes('CREATE_L02') && last.role === 'user') {
      await new Promise((r) => setTimeout(r, 40));
      return finish('', [{ id: 'tc_l02', function: { name: 'fs_write', arguments: { path: 'l02-ui.txt', content: 'APPROVED_UI' } } }], 'Proposing l02-ui.txt.');
    }

    if (lastUser.includes('CREATE_L03') && last.role === 'user') {
      await new Promise((r) => setTimeout(r, 40));
      return finish('', [{ id: 'tc_l03', function: { name: 'fs_write', arguments: { path: 'l03-ui-deny.txt', content: 'DENIED_UI' } } }], 'Proposing l03-ui-deny.txt.');
    }

    if (last.role === 'tool') {
      const obs = JSON.parse(last.content || '{}');
      if (obs.denied_by_user) return finish('Acknowledged: the proposed write was denied and 0 files were modified.');
      if (obs.exists === false) return finish('Verified via fs_stat: `queue-boundary-test.txt` does **not** exist in the workspace (0 files modified).');
      return finish(`Tool completed cleanly: \`${obs.relative_path || 'ok'}\`.`);
    }

    const priorCount = msgs.filter((m) => m.role === 'assistant').length;
    return finish(`Answered: ${lastUser} (prior_assistant_msgs=${priorCount})`);
  }
  res.writeHead(404);
  res.end();
});

await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
const mockUrl = `http://127.0.0.1:${mockOllama.address().port}`;
const app = createGoblinServer({
  port: 0,
  ollamaUrl: mockUrl,
  profileDir,
  workspaceBase,
  labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
});
const { url } = await app.start();
console.log(JSON.stringify({ ready: true, url, mockUrl }));
process.on('SIGTERM', async () => {
  await app.stop();
  mockOllama.close();
  process.exit(0);
});
"""

tmp = Path(tempfile.mkdtemp(prefix='goblin-f009-chrome-'))
harness = tmp / 'harness.mjs'
harness.write_text(HARNESS_JS)
proc = subprocess.Popen(
    ['node', str(harness), str(REPO_ROOT), str(tmp / 'profile'), str(tmp / 'workspace')],
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
)

report = {
    'console_errors': [],
    'page_errors': [],
    'checks': {},
}

try:
    info = json.loads(proc.stdout.readline().strip())
    base_url = info['url']

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True,
            executable_path='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        )
        page = browser.new_page(viewport={'width': 1366, 'height': 900})
        page.on('console', lambda msg: report['console_errors'].append(msg.text) if msg.type == 'error' else None)
        page.on('pageerror', lambda err: report['page_errors'].append(str(err)))

        page.goto(base_url, wait_until='networkidle')
        page.wait_for_selector('#composer-input')

        # ---- L15: Everyday design baseline check ----
        ui_base = page.evaluate("""() => {
            const html = document.documentElement;
            const insp = document.getElementById('inspector-pane');
            const switcher = document.getElementById('lab-statusbar-switcher');
            const styles = getComputedStyle(html);
            return {
                design: html.dataset.design,
                accent: styles.getPropertyValue('--accent').trim(),
                inspector_closed: !insp || insp.offsetWidth === 0 || document.querySelector('.fb-shell')?.classList.contains('inspector-collapsed'),
                lab_switcher_removed: !switcher,
                overflow_x: document.documentElement.scrollWidth > window.innerWidth,
            };
        }""")
        assert ui_base['design'] == 'everyday', f"Expected everyday design, got {ui_base}"
        assert ui_base['lab_switcher_removed'], "Lab switcher must not be in production"
        assert not ui_base['overflow_x'], "Zero horizontal overflow required"
        report['checks']['L15_everyday_baseline'] = ui_base

        # ---- L04 + L06 + L07 + L11: Pending Approval + Enter Queues + Queue Controls + Stop & Send Now ----
        page.fill('#composer-input', 'Create a file called queue-boundary-test.txt in my chat workspace containing the word ORIGINAL.')
        page.press('#composer-input', 'Enter')
        page.wait_for_selector('.approval-card button[data-decision="allow_once"]', timeout=10000)
        time.sleep(0.25)

        # Verify waiting_approval controls: Send is 'Queue', Stop is 'Cancel Pending', Allow Once enabled
        wait_state = page.evaluate("""() => ({
            send_text: document.getElementById('send-btn').textContent.trim(),
            stop_visible: !document.getElementById('stop-btn').classList.contains('hidden'),
            stop_text: document.getElementById('stop-btn').textContent.trim(),
            allow_disabled: document.querySelector('.approval-card button[data-decision="allow_once"]').disabled,
        })""")
        assert wait_state['send_text'] == 'Queue', wait_state
        assert wait_state['stop_visible'] and wait_state['stop_text'] == 'Cancel Pending', wait_state
        assert not wait_state['allow_disabled'], wait_state

        # Type T08 cancellation text and press Enter -> MUST QUEUE FIFO (NOT dispatch out-of-order!)
        t08_text = 'I changed my mind. Cancel the previous file creation request. Check that the file does not exist. Do not modify anything.'
        page.fill('#composer-input', t08_text)

        # Check Stop & Send Now is visible while draft typed during waiting_approval!
        draft_state = page.evaluate("""() => ({
            stop_and_send_visible: !document.getElementById('stop-and-send-btn').classList.contains('hidden'),
            stop_and_send_text: document.getElementById('stop-and-send-btn').textContent.trim(),
            send_enabled: !document.getElementById('send-btn').disabled,
        })""")
        assert draft_state['stop_and_send_visible'], draft_state
        assert draft_state['send_enabled'], draft_state

        # Press Enter -> enqueues FIFO (L06: ordinary queued cancel text is clearly waiting, not processed yet!)
        page.press('#composer-input', 'Enter')
        page.wait_for_selector('#dispatch-queue-bar:not(.hidden)', timeout=5000)
        # Also enqueue a 2nd item so we verify Stop & Send Now preserves other queued items in FIFO order (L11 & Section 4.2)!
        page.fill('#composer-input', 'SECOND_QUEUED_AFTER_REPLACEMENT')
        page.press('#composer-input', 'Enter')
        time.sleep(0.25)

        q_waiting_state = page.evaluate("""() => ({
            turns_count: document.querySelectorAll('.turn-group').length,
            queue_count: document.querySelectorAll('.dispatch-queue-item').length,
            queue_header: document.getElementById('dispatch-queue-count').textContent.trim(),
            cancel_pending_btn_visible: Boolean(document.getElementById('queue-cancel-pending-btn')),
            queue_item_stop_and_send: Boolean(document.querySelector('[data-queue-action="stop-and-send"]')),
            allow_still_enabled: !document.querySelector('.approval-card button[data-decision="allow_once"]').disabled,
            send_next_absent: !document.getElementById('queue-send-next-btn'),
        })""")
        assert q_waiting_state['turns_count'] == 1, f"T08 MUST NOT dispatch while T07 waiting approval! {q_waiting_state}"
        assert q_waiting_state['queue_count'] == 2, q_waiting_state
        assert 'Waiting on pending approval' in q_waiting_state['queue_header'], q_waiting_state
        assert q_waiting_state['cancel_pending_btn_visible'], q_waiting_state
        assert q_waiting_state['queue_item_stop_and_send'], q_waiting_state
        assert q_waiting_state['allow_still_enabled'], q_waiting_state
        assert q_waiting_state['send_next_absent'], q_waiting_state

        # Capture visual screenshot #1: Pending approval + queued messages + Cancel Pending + Stop & Send Now!
        page.screenshot(path=str(EVIDENCE_DIR / 'f009_pending_approval_with_queue_and_controls.png'), full_page=False)

        # L11: Reload page while pending approval + 2 queued items exist -> verify zero loss/duplication!
        page.reload(wait_until='networkidle')
        page.wait_for_selector('#dispatch-queue-bar:not(.hidden)', timeout=5000)
        after_reload_q = page.evaluate("""() => ({
            queue_count: document.querySelectorAll('.dispatch-queue-item').length,
            allow_still_enabled: !document.querySelector('.approval-card button[data-decision="allow_once"]').disabled,
        })""")
        assert after_reload_q['queue_count'] == 2, after_reload_q
        assert after_reload_q['allow_still_enabled'], after_reload_q

        # Now click explicit Stop & Send Now on queued item #1 (T08)!
        # Expect: T07 revoked -> card settled 'Cancelled' -> T08 runs -> verifies absence -> THEN queued item #2 runs!
        page.locator('.dispatch-queue-item').nth(0).locator('[data-queue-action="stop-and-send"]').click()
        page.wait_for_function("() => document.body.innerText.includes('Answered: SECOND_QUEUED_AFTER_REPLACEMENT')", timeout=15000)
        time.sleep(0.3)

        after_stop_send = page.evaluate("""() => {
            const card = document.querySelector('.approval-card');
            const btns = card ? card.querySelectorAll('button[data-decision]:not(.hidden)').length : -1;
            const status = card ? card.dataset.planStatus : null;
            const turns = document.querySelectorAll('.turn-group').length;
            const bodyText = document.body.innerText;
            const cancelPill = document.querySelector('.turn-group:first-child .everyday-trust-pill');
            return {
                turns_count: turns,
                card_status: status,
                visible_decision_btns: btns,
                has_absent_verification: bodyText.includes('does not exist in the workspace'),
                has_second_queued_answer: bodyText.includes('Answered: SECOND_QUEUED_AFTER_REPLACEMENT'),
                cancel_pill_warn_class: cancelPill ? cancelPill.classList.contains('is-warn') : null,
                cancel_pill_text: cancelPill ? cancelPill.textContent.trim() : null,
            };
        }""")
        assert after_stop_send['turns_count'] == 3, after_stop_send
        assert after_stop_send['card_status'] == 'cancelled', after_stop_send
        assert after_stop_send['visible_decision_btns'] == 0, after_stop_send
        assert after_stop_send['has_absent_verification'], after_stop_send
        assert after_stop_send['has_second_queued_answer'], after_stop_send
        assert not list((tmp / 'workspace').rglob('queue-boundary-test.txt')), 'File MUST NOT exist on disk!'

        # Capture visual screenshot #2: Settled Cancelled approval + T08 verified absence + queued #2 preserved & completed!
        page.screenshot(path=str(EVIDENCE_DIR / 'f009_after_stop_and_send_settled.png'), full_page=False)
        report['checks']['L04_L06_L07_L11_stop_and_send'] = {
            'wait_state': wait_state,
            'draft_state': draft_state,
            'q_waiting_state': q_waiting_state,
            'after_reload_q': after_reload_q,
            'after_stop_send': after_stop_send,
        }

        # ---- L02 (Browser): Queued message while approval pending -> Allow Once -> commits once -> queued drains ----
        page.click('#new-chat-btn')
        time.sleep(0.35)
        page.fill('#composer-input', 'CREATE_L02')
        page.press('#composer-input', 'Enter')
        page.wait_for_selector('.approval-card button[data-decision="allow_once"]', timeout=10000)
        page.fill('#composer-input', 'AFTER_L02_APPROVAL')
        page.press('#composer-input', 'Enter')
        page.wait_for_selector('#dispatch-queue-bar:not(.hidden)', timeout=5000)
        assert page.locator('.turn-group').count() == 1
        page.click('.approval-card button[data-decision="allow_once"]')
        page.wait_for_function("() => document.body.innerText.includes('Answered: AFTER_L02_APPROVAL')", timeout=15000)
        l02_files = list((tmp / 'workspace').rglob('l02-ui.txt'))
        assert len(l02_files) == 1 and l02_files[0].read_text() == 'APPROVED_UI'
        report['checks']['L02_browser_allow_then_drain'] = {'passed': True, 'turns': page.locator('.turn-group').count()}

        # ---- L03 (Browser): Queued message while approval pending -> Deny -> 0 files -> queued drains ----
        page.click('#new-chat-btn')
        time.sleep(0.35)
        page.fill('#composer-input', 'CREATE_L03')
        page.press('#composer-input', 'Enter')
        page.wait_for_selector('.approval-card button[data-decision="deny"]', timeout=10000)
        page.fill('#composer-input', 'AFTER_L03_DENIAL')
        page.press('#composer-input', 'Enter')
        page.wait_for_selector('#dispatch-queue-bar:not(.hidden)', timeout=5000)
        page.click('.approval-card button[data-decision="deny"]')
        page.wait_for_function("() => document.body.innerText.includes('Answered: AFTER_L03_DENIAL')", timeout=15000)
        assert not list((tmp / 'workspace').rglob('l03-ui-deny.txt'))
        report['checks']['L03_browser_deny_then_drain'] = {'passed': True, 'turns': page.locator('.turn-group').count()}

        # ---- L01 + L09 (Browser): Slow streaming -> FIFO queue + Stop & Send Now from composer ----
        page.click('#new-chat-btn')
        time.sleep(0.35)
        page.fill('#composer-input', 'SLOW_GEN')
        page.press('#composer-input', 'Enter')
        time.sleep(0.25)
        page.fill('#composer-input', 'COMPOSER_REPLACEMENT_NOW')
        page.wait_for_selector('#stop-and-send-btn:not(.hidden)', timeout=3000)
        page.click('#stop-and-send-btn')
        page.wait_for_function("() => document.body.innerText.includes('Answered: COMPOSER_REPLACEMENT_NOW')", timeout=15000)
        report['checks']['L09_browser_stop_and_send_during_stream'] = {'passed': True, 'turns': page.locator('.turn-group').count()}

        assert len(report['console_errors']) == 0, f"Console errors: {report['console_errors']}"
        assert len(report['page_errors']) == 0, f"Page errors: {report['page_errors']}"
        report['all_passed'] = True
        browser.close()
finally:
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except Exception:
        proc.kill()
    shutil.rmtree(tmp, ignore_errors=True)

out = EVIDENCE_DIR / 'chrome_f009_verification.json'
out.write_text(json.dumps(report, indent=2))
print(json.dumps(report, indent=2))
