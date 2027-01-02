/**
 * VOOL CLI v1.2 — Zero-Dep ANSI Renderer, Terminal Escape Sanitizer, Masked Input & Turn Receipt HUD (`< 400` LOC)
 */

const SECRET_REDACT_PATTERNS = [
  /\bVOOL-GIFT-[A-Za-z0-9-]{4,}\b/gi,
  /\bvool_cp_[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-or-v1-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
];

export function stripTerminalControlSequences(text, { singleLine = false } = {}) {
  let out = String(text ?? '').replace(/\r\n/g, '\n');
  // OSC (\x1b] or C1 \x9d) — blocks OSC 52 clipboard injection & title/hyperlink spoofing
  out = out.replace(/(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, '');
  // DCS (\x1bP/\x90), SOS (\x1bX/\x98), PM (\x1b^/\x9e), APC (\x1b_/\x9f)
  out = out.replace(/(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, '');
  // CSI (\x1b[ or C1 \x9b) — blocks cursor-up (\x1b[2A), line erase (\x1b[2K), and SGR spoofing
  out = out.replace(/(?:\x1b\[|\x9b)[0-9;?]*[ -/]*[@-~]/g, '');
  // Remaining 2-byte / nF ESC sequences (e.g. ESC c, ESC 7/8, ESC M)
  out = out.replace(/\x1b[ -/]*[0-~]/g, '');
  if (singleLine) out = out.replace(/[\r\n\t]+/g, ' ');
  // C0 controls (except \t \x09 and \n \x0a; strips bare \r \x0d & \b \x08), DEL (\x7f), C1 (\x80-\x9f), and Unicode BiDi controls
  return out.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

const STREAM_PARTIAL_SECRET_RE = /(?:^|[^A-Za-z0-9_-])((?:v(?:o(?:o(?:l(?:[_-][A-Za-z0-9_-]{0,96})?)?)?)?|s(?:k(?:-[A-Za-z0-9_-]{0,96})?)?))$/i;
const STREAM_PARTIAL_ESC_RE = /(?:\x1b(?:\][^\x07\x1b]{0,256}|\x5b[0-9;? ]{0,32}|[PX^_][^\x07\x1b]{0,256})?|[\x90\x98\x9b\x9d-\x9f][^\x07\x9c]{0,256})$/;

export function createStreamingTerminalSanitizer(opts = {}) {
  let carry = '';
  return {
    push(chunk) {
      carry += String(chunk ?? '');
      let emitPart = carry;
      carry = '';
      const escM = emitPart.match(STREAM_PARTIAL_ESC_RE);
      if (escM && escM[0].length <= 264) {
        carry = escM[0] + carry;
        emitPart = emitPart.slice(0, -escM[0].length);
      }
      const secM = emitPart.match(STREAM_PARTIAL_SECRET_RE);
      if (secM && secM[1] && secM[1].length <= 104) {
        carry = secM[1] + carry;
        emitPart = emitPart.slice(0, -secM[1].length);
      }
      return emitPart ? sanitizeTerminalText(emitPart, opts) : '';
    },
    flush() {
      if (!carry) return '';
      const rem = carry;
      carry = '';
      return sanitizeTerminalText(rem, opts);
    },
  };
}

export function redactCliSecrets(text) {
  let out = String(text ?? '');
  for (const rx of SECRET_REDACT_PATTERNS) {
    out = out.replace(rx, '[REDACTED_SECRET]');
  }
  return out;
}

export function sanitizeTerminalText(text, opts = {}) {
  return redactCliSecrets(stripTerminalControlSequences(text, opts));
}

export function shouldUseAnsiColor({ stream, env = process.env, noColor = false } = {}) {
  if (noColor) return false;
  if (env && env.NO_COLOR !== undefined && String(env.NO_COLOR) !== '') return false;
  if (env && String(env.TERM || '').toLowerCase() === 'dumb') return false;
  return Boolean(stream && stream.isTTY);
}

export function createInputReader(stdin) {
  let lineBuf = '';
  const queuedLines = [];
  const lineWaiters = [];
  let eof = false;
  let attached = false;
  let interruptHandler = null;

  const flushLines = () => {
    let nl = lineBuf.indexOf('\n');
    while (nl !== -1) {
      const line = lineBuf.slice(0, nl).replace(/\r$/, '');
      lineBuf = lineBuf.slice(nl + 1);
      if (lineWaiters.length > 0) lineWaiters.shift()(line);
      else queuedLines.push(line);
      nl = lineBuf.indexOf('\n');
    }
    if (eof) {
      if (lineBuf.length > 0) {
        const rem = lineBuf.replace(/\r$/, '');
        lineBuf = '';
        if (lineWaiters.length > 0) lineWaiters.shift()(rem);
        else queuedLines.push(rem);
      }
      while (lineWaiters.length > 0) lineWaiters.shift()(null);
    }
  };

  const onData = (chunk) => {
    const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (interruptHandler && str.includes('\u0003')) {
      const cleaned = str.replace(/\u0003/g, '');
      if (cleaned) {
        lineBuf += cleaned;
        flushLines();
      }
      interruptHandler();
      return;
    }
    lineBuf += str;
    flushLines();
  };
  const onEnd = () => {
    eof = true;
    flushLines();
  };

  const ensureAttached = () => {
    if (attached || !stdin) return;
    attached = true;
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('close', onEnd);
    stdin.resume?.();
  };

  const detach = () => {
    if (!attached || !stdin) return;
    attached = false;
    stdin.off('data', onData);
    stdin.off('end', onEnd);
    stdin.off('close', onEnd);
    stdin.pause?.();
  };

  const readLine = (promptText = '', promptStream = null, { signal = null } = {}) => {
    if (promptText && promptStream) promptStream.write(promptText);
    if (queuedLines.length > 0) return Promise.resolve(queuedLines.shift());
    if (eof) return Promise.resolve(null);
    ensureAttached();
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(val);
      };
      const onAbort = () => {
        const idx = lineWaiters.indexOf(done);
        if (idx >= 0) lineWaiters.splice(idx, 1);
        done(null);
      };
      if (signal?.aborted) {
        done(null);
        return;
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      lineWaiters.push(done);
    });
  };

  const readSingleChoiceKey = async (promptText = '', promptStream = null, validKeys = ['y', 't', 'n'], { signal = null } = {}) => {
    const allowed = new Set(validKeys.map((k) => k.toLowerCase()));
    if (stdin?.isTTY && typeof stdin.setRawMode === 'function' && queuedLines.length === 0 && lineBuf.length === 0) {
      if (promptText && promptStream) promptStream.write(promptText);
      detach();
      return new Promise((resolve) => {
        const prevRaw = Boolean(stdin.isRaw);
        try { stdin.setRawMode(true); } catch {}
        stdin.resume?.();
        const finish = (choice) => {
          stdin.off('data', onKey);
          if (signal) signal.removeEventListener('abort', onAbort);
          try { stdin.setRawMode(prevRaw); } catch {}
          stdin.pause?.();
          if (promptStream) promptStream.write(`${choice || ''}\n`);
          resolve(choice);
        };
        const onAbort = () => finish(null);
        const onKey = (buf) => {
          const s = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
          if (s === '\u0003' || s === '\u0004') return finish(null);
          const ch = s.trim().slice(0, 1).toLowerCase();
          if (allowed.has(ch)) finish(ch);
        };
        if (signal?.aborted) return finish(null);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        stdin.on('data', onKey);
      });
    }
    while (true) {
      const line = await readLine(promptText, promptStream, { signal });
      if (line === null) return null;
      const ch = line.trim().slice(0, 1).toLowerCase();
      if (allowed.has(ch)) return ch;
      if (promptStream) promptStream.write(`Please enter one of: ${validKeys.join(', ')}\n`);
    }
  };

  const readHiddenSecret = async (promptText = '', promptStream = null, { signal = null } = {}) => {
    if (stdin?.isTTY && typeof stdin.setRawMode === 'function' && queuedLines.length === 0 && lineBuf.length === 0) {
      if (promptText && promptStream) promptStream.write(promptText);
      detach();
      return new Promise((resolve) => {
        const prevRaw = Boolean(stdin.isRaw);
        let secret = '';
        try { stdin.setRawMode(true); } catch {}
        stdin.resume?.();
        const finish = (val) => {
          stdin.off('data', onRaw);
          if (signal) signal.removeEventListener('abort', onAbort);
          try { stdin.setRawMode(prevRaw); } catch {}
          stdin.pause?.();
          if (promptStream) promptStream.write('\n');
          resolve(val);
        };
        const onAbort = () => finish(null);
        const onRaw = (buf) => {
          const str = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
          for (const ch of str) {
            if (ch === '\u0003' || ch === '\u0004') return finish(null);
            if (ch === '\r' || ch === '\n') return finish(secret.trim());
            if (ch === '\u007f' || ch === '\b') {
              if (secret.length > 0) {
                secret = secret.slice(0, -1);
                promptStream?.write('\b \b');
              }
            } else if (ch === '\u0015') {
              if (secret.length > 0 && promptStream) promptStream.write('\b \b'.repeat(secret.length));
              secret = '';
            } else if (ch >= ' ') {
              secret += ch;
              promptStream?.write('*');
            }
          }
        };
        if (signal?.aborted) return finish(null);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        stdin.on('data', onRaw);
      });
    }
    const line = await readLine(promptText, promptStream, { signal });
    return line === null ? null : line.trim();
  };

  const setInterruptHandler = (fn) => {
    interruptHandler = typeof fn === 'function' ? fn : null;
    if (interruptHandler) ensureAttached();
  };

  return { readLine, readSingleChoiceKey, readHiddenSecret, setInterruptHandler, detach };
}

export function createAnsiUi({ stdout = process.stdout, stderr = process.stderr, stdin = process.stdin, env = process.env, noColor = false, jsonMode = false } = {}) {
  const outColor = shouldUseAnsiColor({ stream: stdout, env, noColor });
  const errColor = shouldUseAnsiColor({ stream: stderr, env, noColor });
  const wrap = (enabled, open, close = '\x1b[0m') => (s) => (enabled ? `${open}${s}${close}` : String(s));

  const mkPalette = (on) => ({
    bold: wrap(on, '\x1b[1m'), dim: wrap(on, '\x1b[2m'), cyan: wrap(on, '\x1b[36m'),
    green: wrap(on, '\x1b[32m'), yellow: wrap(on, '\x1b[33m'), red: wrap(on, '\x1b[31m'),
  });
  const style = mkPalette(outColor), errStyle = mkPalette(errColor);

  const canSpin = Boolean(stdout?.isTTY && stderr?.isTTY && !jsonMode);
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let spinTimer = null;
  let spinIdx = 0;
  let spinLabel = '';

  const stopSpinner = () => {
    if (!spinTimer) return;
    clearInterval(spinTimer);
    spinTimer = null;
    if (canSpin) stderr.write('\r\x1b[2K');
  };

  const startSpinner = (label = 'Thinking…') => {
    spinLabel = sanitizeTerminalText(label, { singleLine: true });
    if (!canSpin) return;
    if (spinTimer) return;
    const render = () => {
      const glyph = errStyle.cyan(frames[spinIdx % frames.length]);
      spinIdx += 1;
      stderr.write(`\r\x1b[2K${glyph} ${errStyle.dim(spinLabel)}`);
    };
    render();
    spinTimer = setInterval(render, 85);
    spinTimer.unref?.();
  };

  const updateSpinner = (label) => {
    spinLabel = sanitizeTerminalText(label, { singleLine: true });
  };

  const emitJsonl = (obj) => {
    stdout.write(`${redactCliSecrets(JSON.stringify(obj))}\n`);
  };

  return {
    stdout, stderr, stdin, outColor, errColor, jsonMode, style, errStyle,
    startSpinner, updateSpinner, stopSpinner, emitJsonl, reader: createInputReader(stdin),
  };
}

/**
 * Builds a strictly public, leak-free turn receipt (`0` internal VOOL Mind model slugs,
 * `0` lane-split percentages, `0` route-reason regexes, `0` wholesale USD COGS).
 */
export function buildSanitizedTurnReceipt(turn, { chat = null, sparkUnitsSpent = null, anyDenied = false } = {}) {
  const asObj = (v) => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return {}; } })() : v || {});
  const m = asObj(turn?.metrics ?? turn?.metrics_json);
  const disp = asObj(turn?.disposition ?? turn?.disposition_json);
  const provider = String(m.provider || turn?.provider || chat?.provider || 'ollama').toLowerCase();
  const isVoolCloud = provider === 'vool_cloud';
  const isLocal = provider === 'ollama' || provider === 'local_openai';
  const isHybrid = disp?.routing_mode === 'vool_hybrid' || chat?.routing_mode === 'vool_hybrid';
  const usedVoolSpark =
    isVoolCloud ||
    disp?.sterile_cloud_consult === true ||
    Boolean(disp?.hybrid_rescued_from) ||
    (typeof sparkUnitsSpent === 'number' && sparkUnitsSpent > 0);
  const isLocalFree = isLocal && !usedVoolSpark;

  const publicModel = isVoolCloud
    ? 'vool/mind'
    : sanitizeTerminalText(turn?.reported_model || turn?.requested_model || chat?.selected_model || provider, { singleLine: true });

  const promptTokens = Number(m.prompt_eval_count ?? 0) || 0;
  const cachedTokens = Number(m.prompt_eval_cached_count ?? 0) || 0;
  const outputTokens = Number(m.eval_count ?? 0) || 0;
  const cachePct = promptTokens > 0 ? Math.min(100, Math.round((cachedTokens / promptTokens) * 100)) : 0;
  const wallMs = Math.max(0, Math.round(Number(m.end_to_end_wall_ms ?? m.wall_ms ?? 0) || 0));
  const evalBaseMs = Number(m.provider_eval_ms || m.active_work_ms || wallMs || 0);
  const tokPerSec = outputTokens > 0 && evalBaseMs > 0 ? Number(((outputTokens * 1000) / evalBaseMs).toFixed(1)) : 0;

  const DIRECT_RECEIPT_LABELS = { gemini: 'Google Gemini', groq: 'Groq', anthropic: 'Anthropic', openai: 'OpenAI', deepseek: 'DeepSeek', xai: 'xAI Grok' };
  let costDisplay = '$0.00 (local)';
  if (usedVoolSpark) {
    costDisplay =
      typeof sparkUnitsSpent === 'number' && sparkUnitsSpent >= 0
        ? `${sparkUnitsSpent} VOOL Spark`
        : 'VOOL Spark';
  } else if (provider === 'openrouter') {
    costDisplay = 'BYOK OpenRouter';
  } else if (DIRECT_RECEIPT_LABELS[provider]) {
    costDisplay = `BYOK ${DIRECT_RECEIPT_LABELS[provider]}`;
  }

  return {
    type: 'turn_receipt',
    turn_id: turn?.id || null,
    chat_id: turn?.chat_id || chat?.id || null,
    status: turn?.status || 'unknown',
    mode: isHybrid ? 'vool_hybrid' : isVoolCloud ? 'vool_mind' : isLocal ? 'local' : 'byok',
    provider,
    model: publicModel,
    prompt_tokens: promptTokens,
    cached_tokens: cachedTokens,
    cache_pct: cachePct,
    output_tokens: outputTokens,
    wall_ms: wallMs,
    tok_per_sec: tokPerSec,
    tool_calls: Number(m.tool_calls ?? 0) || 0,
    ...(anyDenied ? { governance_denied: true } : {}),
    local_free: isLocalFree,
    spark_units_spent: isLocalFree ? 0 : typeof sparkUnitsSpent === 'number' ? sparkUnitsSpent : null,
    cost_display: costDisplay,
  };
}

export function formatTurnHudLine(receipt, errStyle) {
  const parts = [
    receipt.mode === 'vool_mind' ? 'VOOL Mind' : receipt.mode === 'vool_hybrid' ? `VOOL Hybrid (${receipt.model})` : receipt.model,
    `${receipt.prompt_tokens} in (${receipt.cache_pct}% cached)`,
    `${receipt.output_tokens} out`,
    receipt.tok_per_sec > 0 ? `${receipt.tok_per_sec} tok/s` : null,
    `${receipt.wall_ms} ms`,
    receipt.cost_display,
  ].filter(Boolean);
  return errStyle.dim(`  ↳ ${parts.join(' · ')}`);
}
