/**
 * VOOL CLI v1.2 — Governed Terminal Approval Cards (`waiting_approval` -> `POST /api/plans/:id/decide`, `< 400` LOC)
 *
 * Security invariants:
 *   1. Non-interactive (`!stdin.isTTY`) sessions ALWAYS fail closed immediately (auto-deny with clear stderr notice).
 *   2. All untrusted tool arguments/targets/reasons strip ANSI/CSI/OSC/DCS/APC/C0/C1 terminal control sequences.
 *   3. Unconfined host shell plans (`host_unconfined` / `allow_unconfined_once`) NEVER collapse `[y]` or `[t]` into
 *      `allow_unconfined_once`: they display a red `UNCONFINED HOST EXECUTION` banner, hide `[t]`, and require
 *      explicit capital `U` or typed `unconfined` (`[n]` to deny). `web_egress` plans also hide `[t]`.
 */
import { sanitizeTerminalText } from './cli_ansi_ui.mjs';

function extractApprovalTarget(plan, toolCall) {
  const p = plan?.proposed_payload || {};
  if (typeof p.command === 'string' && p.command.trim()) return p.command.trim();
  if (typeof p.relative_path === 'string' && p.relative_path.trim()) return p.relative_path.trim();
  if (typeof p.path === 'string' && p.path.trim()) return p.path.trim();
  if (typeof p.target_path === 'string' && p.target_path.trim()) return p.target_path.trim();
  if (typeof p.url === 'string' && p.url.trim()) return p.url.trim();
  if (typeof plan?.preview_summary === 'string' && plan.preview_summary.trim()) return plan.preview_summary.trim();
  const args = toolCall?.arguments || toolCall?.arguments_json;
  if (args && typeof args === 'object') {
    return args.command || args.path || args.relative_path || args.url || JSON.stringify(args).slice(0, 160);
  }
  return '(governed operation)';
}

function extractApprovalRiskReason(plan) {
  const p = plan?.proposed_payload || {};
  const reasons = [];
  if (plan?.action === 'shell_run' && p.execution_scope === 'host_unconfined') {
    reasons.push('Unconfined host shell execution (OS Seatbelt unavailable)');
  } else if (plan?.action === 'shell_run') {
    reasons.push(`Governed shell command (${p.execution_scope || 'workspace_sandbox'})`);
  }
  if (p.cwd_outside_workspace || p.refs_outside_workspace) {
    reasons.push('References path outside governed workspace root');
  }
  if (p.tainted_by_private_read || p.private_read_tainted) {
    reasons.push('Outbound request after private local read (exfiltration guard)');
  }
  if (p.protected_git_or_shell_config || /\.(?:git|bashrc|zshrc|profile|zprofile|zshenv)\b/i.test(String(p.relative_path || p.path || ''))) {
    reasons.push('Protected .git or shell startup file modification');
  }
  if (Array.isArray(p.warnings) && p.warnings.length > 0) {
    reasons.push(p.warnings.join('; '));
  }
  if (typeof p.risk_reason === 'string' && p.risk_reason.trim()) {
    reasons.push(p.risk_reason.trim());
  } else if (typeof plan?.preview_summary === 'string' && plan.preview_summary.trim() && reasons.length === 0) {
    reasons.push(plan.preview_summary.trim());
  }
  if (p.pin_required) {
    reasons.push('High-risk action protected by 4-6 digit Action PIN');
  }
  return reasons.length > 0 ? reasons.join(' · ') : 'Governed mutation or command requires explicit approval';
}

export function isUnconfinedHostPlan(plan) {
  const choices = Array.isArray(plan?.supported_choices) ? plan.supported_choices : [];
  return (
    (plan?.action === 'shell_run' && plan?.proposed_payload?.execution_scope === 'host_unconfined') ||
    choices.includes('allow_unconfined_once')
  );
}

export function canOfferWorkspaceTrustChoice(plan) {
  if (isUnconfinedHostPlan(plan) || plan?.action === 'web_egress') return false;
  if (Array.isArray(plan?.supported_choices)) return plan.supported_choices.includes('allow_workspace');
  return true;
}

export function classifyApprovalPlanChoices(plan) {
  const unconfined = isUnconfinedHostPlan(plan);
  const showTrust = canOfferWorkspaceTrustChoice(plan);
  return {
    unconfined,
    showTrust,
    validKeys: unconfined ? ['U', 'unconfined', 'n'] : showTrust ? ['y', 't', 'n'] : ['y', 'n'],
  };
}

export function mapChoiceToServerDecision(choiceInput, plan) {
  const raw = typeof choiceInput === 'string' ? choiceInput.trim() : '';
  if (!raw || raw.toLowerCase() === 'n' || raw.toLowerCase() === 'no') {
    return { decision: 'deny', grantWorkspaceEdits: false };
  }
  if (isUnconfinedHostPlan(plan)) {
    if (raw === 'U' || raw.toLowerCase() === 'unconfined') {
      return { decision: 'allow_unconfined_once', grantWorkspaceEdits: false };
    }
    return { decision: 'deny', grantWorkspaceEdits: false };
  }
  const choices = Array.isArray(plan?.supported_choices) ? plan.supported_choices : ['allow_once', 'deny'];
  const lower = raw.toLowerCase();
  if (lower === 't') {
    if (!canOfferWorkspaceTrustChoice(plan)) {
      return { decision: 'deny', grantWorkspaceEdits: false };
    }
    return {
      decision: choices.includes('allow_workspace') ? 'allow_workspace' : 'allow_once',
      grantWorkspaceEdits: true,
    };
  }
  if (lower === 'y' || lower === 'yes') {
    const nonUnconfined = choices.filter((c) => c !== 'deny' && c !== 'allow_unconfined_once');
    return {
      decision: choices.includes('allow_once') ? 'allow_once' : (nonUnconfined[0] || 'allow_once'),
      grantWorkspaceEdits: false,
    };
  }
  return { decision: 'deny', grantWorkspaceEdits: false };
}

export function renderTerminalApprovalCard({ plan, toolCall, ui }) {
  const s = ui.errStyle;
  const toolName = sanitizeTerminalText(plan?.action || toolCall?.tool_name || 'governed_tool', { singleLine: true });
  const target = sanitizeTerminalText(extractApprovalTarget(plan, toolCall), { singleLine: true });
  const riskReason = sanitizeTerminalText(extractApprovalRiskReason(plan), { singleLine: true });
  const unconfined = isUnconfinedHostPlan(plan);
  const showTrust = canOfferWorkspaceTrustChoice(plan);

  if (unconfined) {
    const lines = [
      '',
      s.red('┌─ ⚠ UNCONFINED HOST EXECUTION — VOOL Governance Warning ─────────────'),
      `${s.red('│')} ${s.red(s.bold('UNCONFINED HOST EXECUTION:'))} OS kernel sandbox isolation is unavailable for this command.`,
      `${s.red('│')} ${s.bold('Tool:')}   ${s.cyan(toolName)}`,
      `${s.red('│')} ${s.bold('Target:')} ${target}`,
      `${s.red('│')} ${s.bold('Reason:')} ${riskReason}`,
      `${s.red('│')} ${s.bold('[U]')} Approve unconfined once (or type ${s.bold('unconfined')})   ${s.bold('[n]')} Deny`,
      s.red('└──────────────────────────────────────────────────────────────────────'),
    ];
    ui.stderr.write(`${lines.join('\n')}\n`);
    return;
  }

  const choiceLine = showTrust
    ? `${s.yellow('│')} ${s.bold('[y]')} Approve once   ${s.bold('[t]')} Trust workspace edits for chat   ${s.bold('[n]')} Deny`
    : `${s.yellow('│')} ${s.bold('[y]')} Approve once   ${s.bold('[n]')} Deny`;
  const lines = [
    '',
    s.yellow('┌─ VOOL Governance Approval Required ──────────────────────────────────'),
    `${s.yellow('│')} ${s.bold('Tool:')}   ${s.cyan(toolName)}`,
    `${s.yellow('│')} ${s.bold('Target:')} ${target}`,
    `${s.yellow('│')} ${s.bold('Reason:')} ${riskReason}`,
    choiceLine,
    s.yellow('└──────────────────────────────────────────────────────────────────────'),
  ];
  ui.stderr.write(`${lines.join('\n')}\n`);
}

async function readUnconfinedApprovalChoice(ui, { signal = null } = {}) {
  const promptText = `${ui.errStyle.red(ui.errStyle.bold("Unconfined Decision [U / type 'unconfined' / n]:"))} `;
  const rejectMsg = `${ui.errStyle.red('[UNCONFINED GATE]')} Generic y/t keys cannot approve unconfined host execution — enter capital 'U', type 'unconfined', or 'n' to deny.\n`;
  const stdin = ui.stdin;
  if (stdin?.isTTY && typeof stdin.setRawMode === 'function') {
    ui.reader.detach();
    ui.stderr.write(promptText);
    return new Promise((resolve) => {
      const prevRaw = Boolean(stdin.isRaw);
      let bufStr = '';
      try { stdin.setRawMode(true); } catch {}
      stdin.resume?.();
      const finish = (val, echoNewline = true) => {
        stdin.off('data', onRaw);
        if (signal) signal.removeEventListener('abort', onAbort);
        try { stdin.setRawMode(prevRaw); } catch {}
        stdin.pause?.();
        if (echoNewline) ui.stderr.write('\n');
        resolve(val);
      };
      const onAbort = () => finish(null);
      const onRaw = (chunk) => {
        const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        for (const ch of str) {
          if (ch === '\u0003' || ch === '\u0004') return finish(null);
          if (bufStr === '' && ch === 'U') { ui.stderr.write('U'); return finish('U'); }
          if (bufStr === '' && (ch === 'n' || ch === 'N')) { ui.stderr.write(ch); return finish('n'); }
          if (ch === '\r' || ch === '\n') {
            const t = bufStr.trim();
            bufStr = '';
            if (t === 'U' || t.toLowerCase() === 'unconfined') return finish('unconfined');
            if (t.toLowerCase() === 'n' || t.toLowerCase() === 'no') return finish('n');
            ui.stderr.write(`\n${rejectMsg}${promptText}`);
          } else if (ch === '\u007f' || ch === '\b') {
            if (bufStr.length > 0) { bufStr = bufStr.slice(0, -1); ui.stderr.write('\b \b'); }
          } else if (bufStr === '' && (ch === 'y' || ch === 'Y' || ch === 't' || ch === 'T')) {
            ui.stderr.write(`${ch}\n${rejectMsg}${promptText}`);
          } else if (ch >= ' ') {
            bufStr += ch;
            ui.stderr.write(ch);
          }
        }
      };
      if (signal?.aborted) return finish(null, false);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      stdin.on('data', onRaw);
    });
  }
  while (true) {
    const line = await ui.reader.readLine(promptText, ui.stderr, { signal });
    if (line === null) return null;
    const t = line.trim();
    if (t === 'U' || t.toLowerCase() === 'unconfined') return t === 'U' ? 'U' : 'unconfined';
    if (t.toLowerCase() === 'n' || t.toLowerCase() === 'no') return 'n';
    ui.stderr.write(rejectMsg);
  }
}

export async function resolvePendingApprovalPlan({
  bridge,
  chatId = null,
  plan,
  toolCall,
  ui,
  stdinIsTty,
  yesWorkspace = false,
  onSseEvent,
  abortSignal = null,
}) {
  ui.stopSpinner();
  const planId = plan?.id;
  const effChatId = chatId || plan?.chat_id || toolCall?.chat_id || null;
  if (!planId) return { decision: 'deny', autoDenied: true };

  const waitConcurrentResolution = async () => {
    ui.stderr.write(`${ui.errStyle.dim('[APPROVAL] Decision already recorded concurrently; syncing chat turn…')}\n`);
    if (!effChatId) return;
    for (let i = 0; i < 120 && !abortSignal?.aborted; i += 1) {
      const r = await bridge.request('GET', `/api/chats/${encodeURIComponent(effChatId)}`).catch(() => null);
      if (r?.ok && !r.json?.is_running) break;
      await new Promise((res) => setTimeout(res, 150));
    }
  };

  const toolName = sanitizeTerminalText(plan?.action || toolCall?.tool_name || 'governed_tool', { singleLine: true });
  const target = sanitizeTerminalText(extractApprovalTarget(plan, toolCall), { singleLine: true });
  const unconfined = isUnconfinedHostPlan(plan);
  const showTrust = canOfferWorkspaceTrustChoice(plan);

  if (!stdinIsTty) {
    const hint = yesWorkspace
      ? 'action exceeds workspace auto-approval boundary in non-interactive mode (!stdin.isTTY; pass --full-yolo only if unconfined host execution is intended)'
      : 'non-interactive stdin (!stdin.isTTY) without interactive TTY confirmation (pass --yolo for governed workspace edits or --full-yolo for host shell)';
    ui.stderr.write(`${ui.errStyle.red('[GOVERNANCE DENIED]')} Auto-denied ${toolName} (${target}): ${hint}.\n`);
    if (ui.jsonMode) {
      ui.emitJsonl({ type: 'approval_auto_denied', plan_id: planId, action: toolName, target, reason: 'non_interactive_stdin_fail_closed' });
    }
    try {
      await bridge.streamSse(`/api/plans/${encodeURIComponent(planId)}/decide`, { decision: 'deny', deny_source: 'non_interactive_policy', mode: 'sse' }, onSseEvent, { signal: abortSignal });
    } catch (err) {
      if (err?.status === 409) { await waitConcurrentResolution(); return { decision: 'concurrent_resolved', autoDenied: false }; }
      throw err;
    }
    return { decision: 'deny', autoDenied: true };
  }

  renderTerminalApprovalCard({ plan, toolCall, ui });
  if (ui.jsonMode) {
    ui.emitJsonl({
      type: 'approval_prompt',
      plan_id: planId,
      action: toolName,
      target,
      unconfined_host_execution: unconfined,
      supported_choices: plan?.supported_choices || (unconfined ? ['allow_unconfined_once', 'deny'] : ['allow_once', 'deny']),
    });
  }

  const key = unconfined
    ? await readUnconfinedApprovalChoice(ui, { signal: abortSignal })
    : await ui.reader.readSingleChoiceKey(
        `${ui.errStyle.bold(showTrust ? 'Decision [y/t/n]:' : 'Decision [y/n]:')} `,
        ui.stderr,
        showTrust ? ['y', 't', 'n'] : ['y', 'n'],
        { signal: abortSignal },
      );

  if (abortSignal?.aborted || key === null) {
    if (effChatId) {
      await bridge.request('POST', `/api/chats/${encodeURIComponent(effChatId)}/cancel`, { reason: 'cancelled_by_cli_approval_abort' }).catch(() => null);
    }
    return { decision: 'cancelled', autoDenied: false };
  }

  const { decision, grantWorkspaceEdits } = mapChoiceToServerDecision(key, plan);
  const body = { decision, grant_workspace_edits: grantWorkspaceEdits, mode: 'sse' };

  if (decision !== 'deny' && plan?.proposed_payload?.pin_required === true) {
    const stRes = await bridge.request('GET', '/api/settings').catch(() => null);
    const hasPin = Boolean(stRes?.json?.action_pin_configured);
    const pinPrompt = hasPin ? 'Enter 4-6 digit Action PIN: ' : 'Create a new 4-6 digit Action PIN to authorize this action: ';
    const pinVal = await ui.reader.readHiddenSecret(pinPrompt, ui.stderr, { signal: abortSignal });
    if (!pinVal) {
      body.decision = 'deny';
      body.grant_workspace_edits = false;
    } else {
      body.action_pin = pinVal;
      if (!hasPin) body.set_action_pin = true;
    }
  }

  if (body.decision !== 'deny') ui.startSpinner(`Running ${toolName}…`);
  try {
    await bridge.streamSse(`/api/plans/${encodeURIComponent(planId)}/decide`, body, onSseEvent, { signal: abortSignal });
  } catch (err) {
    if (err?.status === 409) {
      ui.stopSpinner();
      await waitConcurrentResolution();
      return { decision: 'concurrent_resolved', autoDenied: false };
    }
    throw err;
  }
  return { decision: body.decision, autoDenied: false };
}
