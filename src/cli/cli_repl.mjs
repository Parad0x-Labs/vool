/**
 * VOOL CLI v1.2 — One-Shot Pipe Runner & Interactive REPL (`SIGINT`/`SIGTERM` Turn-Cancel State Machine, `< 400` LOC)
 */
import {
  buildSanitizedTurnReceipt,
  createStreamingTerminalSanitizer,
  formatTurnHudLine,
  sanitizeTerminalText,
} from './cli_ansi_ui.mjs';
import { normalizeCliMode } from './cli_args.mjs';
import { resolvePendingApprovalPlan } from './cli_approvals.mjs';
import {
  MAX_PIPED_STDIN_BYTES,
  applyChatPermissionMode,
  createOrResumeCliChat,
  isProviderConfigured,
  readPipedStdinAll,
  resolveModePatch,
  restoreResumedChatGovernance,
} from './cli_session_helpers.mjs';
import {
  runFirstRunSetupWizard,
  runGiftRedeemCommand,
  runVoolDoctorCommand,
  runVoolGearCommand,
  runVoolSparkCommand,
} from './cli_spark_and_setup.mjs';

export { MAX_PIPED_STDIN_BYTES, createOrResumeCliChat, isProviderConfigured, readPipedStdinAll };

export async function executeStreamedCliTurn({ bridge, chat, userText, ui, stdinIsTty, yesWorkspace, abortSignal = null, onTurnStarted = null }) {
  let finalTurn = null, turnError = null, anyDenied = false, printedContent = false, inThinkingLine = false, pendingApproval = null;
  const thinkStream = createStreamingTerminalSanitizer();
  const contentStream = createStreamingTerminalSanitizer();

  const maybeReadSparkUnits = async () => {
    if (chat?.provider !== 'vool_cloud' && chat?.routing_mode !== 'vool_hybrid') return null;
    const u = (await bridge.request('GET', '/api/vool-cloud/status').catch(() => null))?.json?.pass?.units_remaining;
    return typeof u === 'number' ? u : null;
  };
  const unitsBefore = await maybeReadSparkUnits();
  ui.startSpinner('Thinking…');

  const emitContentChunk = (txt) => {
    if (!txt) return;
    printedContent = true;
    if (ui.jsonMode) ui.emitJsonl({ type: 'content_delta', text: txt });
    else if (ui.outColor && txt.includes('<think>')) ui.stdout.write(txt.replace(/<think>([\s\S]*?)<\/think>/g, (_, inner) => ui.style.dim(`[think] ${inner}`)));
    else ui.stdout.write(txt);
  };

  const finishThinkingLine = () => {
    const remThink = thinkStream.flush();
    if (remThink) {
      if (ui.jsonMode) ui.emitJsonl({ type: 'thinking_delta', text: remThink });
      else if (ui.stderr.isTTY) { inThinkingLine = true; ui.stderr.write(ui.errStyle.dim(remThink)); }
    }
    if (!inThinkingLine) return;
    if (!ui.jsonMode) ui.stderr.write('\n');
    inThinkingLine = false;
  };

  const flushBufferedContent = () => {
    const rem = contentStream.flush();
    if (rem) emitContentChunk(rem);
  };

  const handleSseEvent = async (evName, payload) => {
    if (evName === 'turn_started') {
      if (typeof onTurnStarted === 'function') onTurnStarted(payload?.turn_id || null);
      if (ui.jsonMode) ui.emitJsonl({ type: 'turn_started', turn_id: payload?.turn_id || null, chat_id: chat.id });
    } else if (evName === 'thinking_delta') {
      ui.stopSpinner();
      const t = thinkStream.push(payload?.text || '');
      if (!t) return;
      if (ui.jsonMode) ui.emitJsonl({ type: 'thinking_delta', text: t });
      else if (ui.stderr.isTTY) { inThinkingLine = true; ui.stderr.write(ui.errStyle.dim(t)); }
    } else if (evName === 'progress_note') {
      const note = sanitizeTerminalText(payload?.note || payload?.message || payload?.text || '', { singleLine: true }).trim();
      if (!note) return;
      if (ui.jsonMode) ui.emitJsonl({ type: 'progress_note', note });
      else ui.updateSpinner(note);
    } else if (evName === 'assistant_reset') {
      finishThinkingLine();
      contentStream.flush();
      if (!ui.jsonMode && printedContent && ui.stdout.isTTY) ui.stdout.write('\n');
      printedContent = false;
    } else if (evName === 'content_delta') {
      ui.stopSpinner();
      finishThinkingLine();
      emitContentChunk(contentStream.push(payload?.text || ''));
    } else if (evName === 'tool_call_started') {
      finishThinkingLine();
      flushBufferedContent();
      const tName = sanitizeTerminalText(payload?.tool_name || payload?.tool_call?.tool_name || 'tool', { singleLine: true });
      if (ui.jsonMode) ui.emitJsonl({ type: 'tool_call_started', tool_name: tName });
      else ui.startSpinner(`Running ${tName}…`);
    } else if (evName === 'tool_call_result') {
      const tc = payload?.tool_call || {};
      if (tc.status === 'denied' || tc.error_code === 'denied_by_user' || tc.error_code === 'denied_non_interactive_policy') anyDenied = true;
      const tName = tc.tool_name ? sanitizeTerminalText(tc.tool_name, { singleLine: true }) : null;
      const tStatus = tc.status ? sanitizeTerminalText(tc.status, { singleLine: true }) : null;
      if (ui.jsonMode) ui.emitJsonl({ type: 'tool_call_result', tool_name: tName, status: tStatus });
      else ui.startSpinner('Thinking…');
    } else if (evName === 'approval_required') {
      ui.stopSpinner(); finishThinkingLine(); flushBufferedContent();
      pendingApproval = { plan: payload?.plan, toolCall: payload?.tool_call };
    } else if (evName === 'turn_done' || evName === 'turn_completed') {
      ui.stopSpinner(); finishThinkingLine(); flushBufferedContent(); finalTurn = payload?.turn || finalTurn;
    } else if (evName === 'turn_cancelled') {
      ui.stopSpinner(); finishThinkingLine(); flushBufferedContent(); finalTurn = payload?.turn || { status: 'cancelled' };
    } else if (evName === 'turn_error') {
      ui.stopSpinner(); finishThinkingLine(); flushBufferedContent();
      finalTurn = payload?.turn || { status: 'failed', error_code: payload?.error_code, error_message: payload?.message };
      turnError = payload?.message || payload?.turn?.error_message || 'Turn failed.';
    }
  };

  await bridge.streamSse(`/api/chats/${encodeURIComponent(chat.id)}/messages`, { text: userText, close_paused_continuation: true }, handleSseEvent, { signal: abortSignal });

  while (pendingApproval && !abortSignal?.aborted) {
    const nextAppr = pendingApproval;
    pendingApproval = null;
    const res = await resolvePendingApprovalPlan({
      bridge, chatId: chat.id, plan: nextAppr.plan, toolCall: nextAppr.toolCall,
      ui, stdinIsTty, yesWorkspace, onSseEvent: handleSseEvent, abortSignal,
    });
    if (res.decision === 'deny') anyDenied = true;
    if (res.decision === 'cancelled') break;
  }

  ui.stopSpinner(); finishThinkingLine(); flushBufferedContent();
  if (!ui.jsonMode && printedContent) ui.stdout.write('\n');

  if (!finalTurn) {
    const turns = (await bridge.request('GET', `/api/chats/${encodeURIComponent(chat.id)}`).catch(() => null))?.json?.turns || [];
    finalTurn = turns[turns.length - 1] || { status: abortSignal?.aborted ? 'cancelled' : 'failed' };
  }

  const unitsAfter = await maybeReadSparkUnits();
  const sparkUnitsSpent = typeof unitsBefore === 'number' && typeof unitsAfter === 'number' && unitsBefore >= unitsAfter ? unitsBefore - unitsAfter : null;
  const receipt = buildSanitizedTurnReceipt(finalTurn, { chat, sparkUnitsSpent, anyDenied });

  if (ui.jsonMode) {
    ui.emitJsonl({ ...receipt, assistant_text: sanitizeTerminalText(finalTurn?.assistant_text || ''), ...(turnError ? { error: sanitizeTerminalText(turnError, { singleLine: true }) } : {}) });
  } else if (ui.stderr.isTTY && finalTurn?.status === 'completed') {
    ui.stderr.write(`${formatTurnHudLine(receipt, ui.errStyle)}\n`);
  }
  if (turnError && !ui.jsonMode) ui.stderr.write(`${ui.errStyle.red('✗')} ${sanitizeTerminalText(turnError, { singleLine: true })}\n`);

  const status = abortSignal?.aborted ? 'cancelled' : finalTurn?.status || 'failed';
  const ok = status === 'completed' && !anyDenied;
  return { ok, status, anyDenied, turn: finalTurn, receipt, exitCode: status === 'cancelled' ? 130 : ok ? 0 : 1 };
}

export async function runOneShotCli({ bridge, args, cwd, env, ui }) {
  const rawPrompt = String(args.prompt || '').trim();
  const piped = await readPipedStdinAll(ui.stdin, { firstByteTimeoutMs: rawPrompt ? 250 : 0 });
  const combinedText = piped.trim() && rawPrompt ? `<stdin_context>\n${piped.trimEnd()}\n</stdin_context>\n\n${rawPrompt}` : piped.trim() || rawPrompt;
  if (!combinedText) {
    ui.stderr.write(`${ui.errStyle.red('[ERROR]')} Prompt text or piped stdin is required for one-shot mode.\n`);
    return 2;
  }
  const { chat, permissionMode, governanceRestore } = await createOrResumeCliChat({ bridge, args, cwd, env, ui, interactivePrompt: false });
  const turnAbort = new AbortController();
  let activeTurnId = null, signalCancelled = false;
  const onOneShotSignal = () => {
    if (signalCancelled) return;
    signalCancelled = true;
    ui.stopSpinner();
    bridge
      .request('POST', `/api/chats/${encodeURIComponent(chat.id)}/cancel`, {
        reason: 'cancelled_by_cli_signal',
        ...(activeTurnId ? { turn_id: activeTurnId } : {}),
      })
      .catch(() => null)
      .finally(() => turnAbort.abort());
  };
  process.on('SIGINT', onOneShotSignal);
  process.on('SIGTERM', onOneShotSignal);
  ui.reader.setInterruptHandler?.(onOneShotSignal);
  try {
    const res = await executeStreamedCliTurn({
      bridge, chat, userText: combinedText, ui,
      stdinIsTty: Boolean(ui.stdin?.isTTY || env?.VOOL_CLI_FORCE_TTY === '1'),
      yesWorkspace: Boolean(args.yesWorkspace || permissionMode === 'yolo' || permissionMode === 'full-yolo'),
      abortSignal: turnAbort.signal,
      onTurnStarted: (tid) => { activeTurnId = tid; },
    });
    return signalCancelled ? 130 : res.exitCode;
  } finally {
    process.off('SIGINT', onOneShotSignal);
    process.off('SIGTERM', onOneShotSignal);
    ui.reader.setInterruptHandler?.(null);
    await restoreResumedChatGovernance(bridge, governanceRestore);
  }
}

export async function runInteractiveRepl({ bridge, args, cwd, env, ui }) {
  let effectiveArgs = args;
  const isTty = Boolean(ui.stdin?.isTTY || env?.VOOL_CLI_FORCE_TTY === '1');
  if (ui.stdin?.isTTY && !(await isProviderConfigured(bridge))) {
    const wizRes = await runFirstRunSetupWizard({ bridge, ui });
    if (wizRes?.configured && wizRes.mode && !args.mode) {
      effectiveArgs = { ...args, mode: wizRes.mode, ...(wizRes.model && !args.model ? { model: wizRes.model } : {}) };
    }
  }

  let session = await createOrResumeCliChat({ bridge, args: effectiveArgs, cwd, env, ui, interactivePrompt: true });
  const s = ui.errStyle;
  const wsLabel = sanitizeTerminalText(session.wsInfo.scratchpad ? 'isolated scratchpad' : session.wsInfo.boundPath || 'isolated scratchpad', { singleLine: true });
  ui.stderr.write(`${s.bold('VOOL Interactive CLI')} · workspace: ${s.cyan(wsLabel)} · perm: ${s.cyan(session.permissionMode)} · type ${s.dim('/help')} for commands\n`);

  let activeTurnState = null, idlePromptAbort = null, idleSigintArmed = false, shouldExit = false, lastSigintMs = 0;
  const onSigint = () => {
    const now = Date.now();
    if (now - lastSigintMs < 40) return;
    lastSigintMs = now;
    if (activeTurnState) {
      if (!activeTurnState.cancelling) {
        activeTurnState.cancelling = true;
        idleSigintArmed = true;
        ui.stopSpinner();
        ui.stderr.write(`\n${s.yellow('[Cancelling active turn…]')}\n`);
        bridge
          .request('POST', `/api/chats/${encodeURIComponent(session.chat.id)}/cancel`, { reason: 'cancelled_by_user_sigint', ...(activeTurnState.turnId ? { turn_id: activeTurnState.turnId } : {}) })
          .catch(() => null)
          .finally(() => activeTurnState?.abortController.abort());
      }
      return;
    }
    if (idleSigintArmed) { shouldExit = true; idlePromptAbort?.abort(); return; }
    idleSigintArmed = true;
    ui.stderr.write(`\n${s.dim('(Press Ctrl+C again or type /exit to quit)')}\n`);
    idlePromptAbort?.abort();
  };

  process.on('SIGINT', onSigint);
  ui.reader.setInterruptHandler?.(onSigint);
  try {
    while (!shouldExit) {
      lastSigintMs = 0;
      idlePromptAbort = new AbortController();
      const line = await ui.reader.readLine(s.bold('vool> '), ui.stderr, { signal: idlePromptAbort.signal });
      const wasAborted = idlePromptAbort.signal.aborted;
      idlePromptAbort = null;
      if (shouldExit) break;
      if (wasAborted) continue;
      if (line === null) break;

      const text = line.trim();
      if (!text) continue;
      idleSigintArmed = false;

      if (text.startsWith('/')) {
        const [cmd, ...rest] = text.slice(1).trim().split(/\s+/);
        const sub = (cmd || '').toLowerCase(), argStr = rest.join(' ').trim();
        if (sub === 'exit' || sub === 'quit') break;
        if (sub === 'help') {
          ui.stderr.write('Commands: /status · /mode <mind|hybrid|local|byok> · /model [tag] · /gear · /spark [status|buy|pair|otp|redeem] · /gift [VOOL-GIFT-...] · /perm <strict|standard|yolo|full-yolo> (or /yolo /full-yolo /standard /strict) · /resume [id] · /new · /exit\n');
        } else if (sub === 'status') {
          await runVoolDoctorCommand({ bridge, args: { subcommand: 'status', json: false }, ui });
        } else if (sub === 'gear') {
          await runVoolGearCommand({ bridge, args: { json: false, pull: argStr === '--pull' || argStr === 'pull' }, ui });
        } else if (sub === 'spark') {
          const cleanRest = rest.filter((t) => t !== '--no-open' && t !== '--no-wait');
          await runVoolSparkCommand({
            bridge,
            args: { subArgs: cleanRest, json: false, noOpen: rest.includes('--no-open'), noWait: rest.includes('--no-wait') },
            ui,
            env,
          });
        } else if (sub === 'gift') {
          const rawGift = rest.find((t) => !t.startsWith('--')) || null;
          await runGiftRedeemCommand({ bridge, rawCodeArg: rawGift, ui, args: { json: false, consentYes: rest.includes('--accept-terms') } });
        } else if (sub === 'mode') {
          const m = normalizeCliMode(argStr);
          if (!m) ui.stderr.write(`Active provider: ${sanitizeTerminalText(session.chat.provider, { singleLine: true })} (${sanitizeTerminalText(session.chat.routing_mode || 'pinned', { singleLine: true })}) · Usage: /mode <mind|hybrid|local|byok>\n`);
          else {
            const r = await bridge.request('PATCH', `/api/chats/${encodeURIComponent(session.chat.id)}`, await resolveModePatch(bridge, m));
            if (r.ok && r.json?.chat) session.chat = r.json.chat;
            ui.stderr.write(`${s.green('✓')} Switched mode to ${s.bold(m)} (${sanitizeTerminalText(session.chat.selected_model || session.chat.provider, { singleLine: true })}).\n`);
          }
        } else if (sub === 'model') {
          if (!argStr) ui.stderr.write(`Current model: ${s.bold(sanitizeTerminalText(session.chat.selected_model || 'auto', { singleLine: true }))} (${sanitizeTerminalText(session.chat.provider, { singleLine: true })})\n`);
          else {
            const r = await bridge.request('PATCH', `/api/chats/${encodeURIComponent(session.chat.id)}`, { selected_model: argStr });
            if (r.ok && r.json?.chat) session.chat = r.json.chat;
            ui.stderr.write(`${s.green('✓')} Model pinned to ${s.bold(sanitizeTerminalText(argStr, { singleLine: true }))}.\n`);
          }
        } else if (['perm', 'yolo', 'full-yolo', 'full_yolo', 'standard', 'strict'].includes(sub)) {
          const targetPerm = (sub === 'perm' ? argStr : sub).toLowerCase().replace('_', '-');
          if (!['strict', 'standard', 'yolo', 'full-yolo'].includes(targetPerm)) ui.stderr.write(`Active permission: ${session.permissionMode} · Usage: /perm <strict|standard|yolo|full-yolo> (or /yolo · /full-yolo · /standard · /strict)\n`);
          else {
            if (session.governanceRestore) session.governanceRestore.needed = false;
            session.permissionMode = await applyChatPermissionMode({ bridge, chatId: session.chat.id, permMode: targetPerm, explicit: true, ui });
            ui.stderr.write(`${s.green('✓')} Permission mode set to ${s.bold(session.permissionMode)} (Desktop global default preserved).\n`);
          }
        } else if (sub === 'new') {
          await restoreResumedChatGovernance(bridge, session.governanceRestore);
          session = await createOrResumeCliChat({ bridge, args: { ...effectiveArgs, resume: null }, cwd, env, ui, interactivePrompt: false });
          ui.stderr.write(`${s.green('✓')} Started new chat (${sanitizeTerminalText(session.chat.id, { singleLine: true })}).\n`);
        } else if (sub === 'resume') {
          await restoreResumedChatGovernance(bridge, session.governanceRestore);
          const chats = ((await bridge.request('GET', '/api/chats')).json?.chats || []).slice(0, 8);
          if (!argStr) {
            chats.forEach((c, idx) => ui.stderr.write(`  [${idx + 1}] ${sanitizeTerminalText(c.id, { singleLine: true })} · ${sanitizeTerminalText(c.title || 'Untitled', { singleLine: true })}\n`));
            const chosen = chats[Number(await ui.reader.readLine('Pick chat # (or Enter to cancel): ', ui.stderr)) - 1];
            if (chosen) { session.chat = chosen; session.governanceRestore = null; }
          } else {
            const r = await bridge.request('GET', `/api/chats/${encodeURIComponent(argStr)}`);
            if (!r.ok || !r.json?.chat) { ui.stderr.write(`${s.red('✗')} Chat "${sanitizeTerminalText(argStr, { singleLine: true })}" not found.\n`); continue; }
            session.chat = r.json.chat; session.governanceRestore = null;
          }
          ui.stderr.write(`${s.green('✓')} Active chat: ${sanitizeTerminalText(session.chat.id, { singleLine: true })} (${sanitizeTerminalText(session.chat.title || 'Chat', { singleLine: true })}).\n`);
        } else {
          ui.stderr.write(`${s.yellow('Unknown slash command:')} /${sanitizeTerminalText(sub, { singleLine: true })} (try /help)\n`);
        }
        continue;
      }

      const turnAbort = new AbortController();
      activeTurnState = { turnId: null, abortController: turnAbort, cancelling: false };
      try {
        await executeStreamedCliTurn({ bridge, chat: session.chat, userText: text, ui, stdinIsTty: isTty, yesWorkspace: session.permissionMode === 'yolo' || session.permissionMode === 'full-yolo', abortSignal: turnAbort.signal, onTurnStarted: (tid) => { if (activeTurnState) activeTurnState.turnId = tid; } });
      } catch (err) {
        if (!turnAbort.signal.aborted) ui.stderr.write(`${s.red('✗')} ${sanitizeTerminalText(err?.message || String(err), { singleLine: true })}\n`);
      } finally {
        const wasCancelled = activeTurnState?.cancelling;
        activeTurnState = null;
        if (wasCancelled) ui.stderr.write(`${s.dim('[Turn cancelled — press Ctrl+C again or /exit to quit]')}\n`);
      }
    }
  } finally {
    process.off('SIGINT', onSigint);
    ui.reader.setInterruptHandler?.(null);
    await restoreResumedChatGovernance(bridge, session.governanceRestore);
  }
  return 0;
}
