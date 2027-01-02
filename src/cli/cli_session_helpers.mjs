/**
 * VOOL CLI v1.2 — Governed Per-Chat Permission Mode, Workspace Binding & Session Helpers (`< 400` LOC)
 */
import path from 'node:path';
import { DIRECT_PROVIDER_IDS, getDirectProviderSpec } from '../cloud/direct_provider_registry.mjs';
import { resolveApprovedHostDirectory } from '../workspace.mjs';
import { sanitizeTerminalText } from './cli_ansi_ui.mjs';

export const MAX_PIPED_STDIN_BYTES = 4 * 1024 * 1024;

export async function readPipedStdinAll(stdin, { maxBytes = MAX_PIPED_STDIN_BYTES, firstByteTimeoutMs = 0 } = {}) {
  if (!stdin || stdin.isTTY || stdin.readableEnded) return '';
  const makeTooLargeErr = () => {
    try { stdin.pause?.(); stdin.destroy?.(); } catch {}
    const mb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
    const err = new Error(`Piped stdin exceeds the ${mb} MiB CLI safety cap. Save large output to a workspace file and inspect it with fs_read instead.`);
    err.code = 'piped_stdin_too_large';
    return err;
  };
  if (firstByteTimeoutMs > 0 && !(Number(stdin.readableLength) > 0)) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let totalBytes = 0, gotFirst = false, settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        stdin.off?.('data', onData);
        stdin.off?.('end', onEnd);
        stdin.off?.('close', onEnd);
        stdin.off?.('error', onErr);
      };
      const timer = setTimeout(() => {
        if (settled || gotFirst) return;
        settled = true;
        cleanup();
        try { stdin.pause?.(); stdin.unref?.(); } catch {}
        resolve('');
      }, firstByteTimeoutMs);
      const onData = (chunk) => {
        if (settled) return;
        if (!gotFirst) { gotFirst = true; clearTimeout(timer); }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        totalBytes += buf.length;
        if (totalBytes > maxBytes) { settled = true; cleanup(); reject(makeTooLargeErr()); return; }
        chunks.push(buf);
      };
      const onEnd = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(Buffer.concat(chunks, totalBytes).toString('utf8'));
      };
      const onErr = (err) => { if (settled) return; settled = true; cleanup(); reject(err); };
      stdin.on('data', onData);
      stdin.once('end', onEnd);
      stdin.once('close', onEnd);
      stdin.once('error', onErr);
      stdin.resume?.();
    });
  }
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    totalBytes += buf.length;
    if (totalBytes > maxBytes) throw makeTooLargeErr();
    chunks.push(buf);
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

export async function isProviderConfigured(bridge) {
  const [setRes, scanRes] = await Promise.all([
    bridge.request('GET', '/api/settings'),
    bridge.request('POST', '/api/setup/scan-local', { auto_connect: false }),
  ]);
  const st = setRes.json || {}, scan = scanRes.json || {}, sec = st.secrets_status || {};
  const hasDirect = DIRECT_PROVIDER_IDS.some((id) => Boolean(sec[`${id}_api_key`]));
  return Boolean(st.vool_cloud_configured || st.openrouter_configured || hasDirect || scan.ready || st.settings?.default_model);
}

export async function resolveModePatch(bridge, modeName, explicitModel = null) {
  const [setRes, advRes, scanRes] = await Promise.all([
    bridge.request('GET', '/api/settings'),
    bridge.request('GET', '/api/setup/hardware-advice'),
    bridge.request('POST', '/api/setup/scan-local', { auto_connect: false }),
  ]);
  const advGear = advRes.json?.gear || advRes.json?.local_gear || {};
  const settings = setRes.json?.settings || {}, sec = setRes.json?.secrets_status || {};
  const champTag = advGear.champion?.tag || 'qwen3.5:4b', scan = scanRes.json || {};
  const localProv = scan.ready_provider || 'ollama';
  const localModel = explicitModel || scan.ready_model || (settings.default_provider === localProv ? settings.default_model : null) || champTag;

  if (modeName === 'mind') return { provider: 'vool_cloud', routing_mode: 'pinned', selected_model: explicitModel || 'vool/mind' };
  if (modeName === 'hybrid') return { provider: localProv, routing_mode: 'vool_hybrid', selected_model: localModel };
  if (modeName === 'byok') {
    const defDirect = getDirectProviderSpec(settings.default_provider);
    if (defDirect && sec[defDirect.secretKey]) {
      return { provider: defDirect.id, routing_mode: 'pinned', selected_model: explicitModel || settings.default_model || defDirect.defaultModel };
    }
    if (!setRes.json?.openrouter_configured) {
      const firstDirectId = DIRECT_PROVIDER_IDS.find((id) => Boolean(sec[`${id}_api_key`]));
      if (firstDirectId) {
        const sp = getDirectProviderSpec(firstDirectId);
        return { provider: sp.id, routing_mode: 'pinned', selected_model: explicitModel || sp.defaultModel };
      }
    }
    const fb = explicitModel || (settings.default_provider === 'openrouter' ? settings.default_model : null) || 'openai/gpt-4o-mini';
    return { provider: 'openrouter', routing_mode: 'pinned', selected_model: fb };
  }
  if (modeName === 'local') return { provider: localProv, routing_mode: 'pinned', selected_model: localModel };
  return explicitModel ? { selected_model: explicitModel } : {};
}

async function bindIsolatedScratchpad(bridge, chatId, extra = {}) {
  const sRes = await bridge.request('POST', `/api/chats/${encodeURIComponent(chatId)}/workspace`, {});
  return {
    boundPath: sRes.ok ? (sRes.json?.chat?.workspace_root || null) : null,
    scratchpad: true,
    ...extra,
  };
}

export async function bindGovernedCliWorkspace({ bridge, chatId, args, cwd, env, ui, interactivePrompt, resumedExisting = false, existingWorkspaceRoot = null }) {
  if (args.scratch) {
    return bindIsolatedScratchpad(bridge, chatId);
  }
  if (resumedExisting && !args.cwd) {
    return { boundPath: existingWorkspaceRoot || null, scratchpad: !existingWorkspaceRoot, preservedResumeWorkspace: true };
  }
  const targetRaw = args.cwd ? path.resolve(cwd, args.cwd) : cwd;
  let approved = null;
  try {
    approved = resolveApprovedHostDirectory(targetRaw, { profileDir: bridge.profileDir, env });
  } catch (err) {
    ui.stderr.write(`${ui.errStyle.yellow('[WORKSPACE]')} Refusing sensitive/blocked directory (${sanitizeTerminalText(err?.message || targetRaw, { singleLine: true })}); falling back safely to isolated scratchpad.\n`);
    return bindIsolatedScratchpad(bridge, chatId, { guardedFallback: true });
  }

  if (approved.is_home_root || approved.is_broad_ancestor) {
    const safeCanon = sanitizeTerminalText(approved.canonical_path, { singleLine: true });
    if (interactivePrompt && (ui.stdin?.isTTY || env?.VOOL_CLI_FORCE_TTY === '1')) {
      ui.stderr.write(`${ui.errStyle.yellow('[WORKSPACE]')} Current directory (${safeCanon}) is a sensitive ancestor (e.g. $HOME) and will not be auto-bound.\n`);
      const rawLine = await ui.reader.readLine('Enter a project subfolder path, or press Enter to use isolated scratchpad: ', ui.stderr);
      if (rawLine === null || /^\/?(exit|quit)$/i.test(String(rawLine).trim())) {
        const quitErr = new Error('User exited CLI.');
        quitErr.code = 'cli_user_exit';
        throw quitErr;
      }
      const sub = String(rawLine || '').trim();
      if (sub) {
        try {
          const subApproved = resolveApprovedHostDirectory(path.resolve(approved.canonical_path, sub), { profileDir: bridge.profileDir, env });
          if (!subApproved.is_home_root && !subApproved.is_broad_ancestor) {
            const bRes = await bridge.request('POST', `/api/chats/${encodeURIComponent(chatId)}/workspace`, { path: subApproved.canonical_path });
            if (bRes.ok) return { boundPath: bRes.json?.chat?.workspace_root || subApproved.canonical_path, scratchpad: false };
          }
        } catch {}
      }
      ui.stderr.write(`${ui.errStyle.dim('  ↳ Using safe isolated scratchpad workspace.')}\n`);
      return bindIsolatedScratchpad(bridge, chatId, { guardedFallback: true });
    }
    ui.stderr.write(`${ui.errStyle.yellow('[WORKSPACE]')} Sensitive ancestor directory (${safeCanon}) detected — falling back safely to isolated scratchpad.\n`);
    return bindIsolatedScratchpad(bridge, chatId, { guardedFallback: true });
  }

  const bindRes = await bridge.request('POST', `/api/chats/${encodeURIComponent(chatId)}/workspace`, { path: approved.canonical_path });
  if (!bindRes.ok) {
    ui.stderr.write(`${ui.errStyle.yellow('[WORKSPACE]')} Could not bind ${sanitizeTerminalText(approved.canonical_path, { singleLine: true })}; using isolated scratchpad.\n`);
    return bindIsolatedScratchpad(bridge, chatId);
  }
  return { boundPath: bindRes.json?.chat?.workspace_root || approved.canonical_path, scratchpad: false };
}

export function formatPermDisplay(rawPerm) {
  const p = String(rawPerm || 'standard').toLowerCase();
  if (p === 'host_yolo' || p === 'full_yolo' || p === 'full-yolo') return 'full-yolo';
  return p === 'workspace_yolo' || p === 'yolo' ? 'yolo' : p === 'strict' ? 'strict' : 'standard';
}

export async function applyChatPermissionMode({ bridge, chatId, permMode, explicit = false, chatSnapshot = null, workspaceGrant = null, ui = null }) {
  if (!explicit) {
    if (chatSnapshot?.permission_mode_override) return formatPermDisplay(chatSnapshot.permission_mode_override);
    if (workspaceGrant?.mode === 'workspace_yolo') return 'yolo';
    const cur = (await bridge.request('GET', '/api/settings').catch(() => null))?.json?.settings?.default_permission_mode;
    return formatPermDisplay(cur);
  }
  if (permMode === 'host_yolo' || permMode === 'full_yolo' || permMode === 'full-yolo') {
    const pRes = await bridge.request('PATCH', `/api/chats/${encodeURIComponent(chatId)}`, { permission_mode_override: 'host_yolo' });
    if (!pRes.ok || pRes.json?.chat?.permission_mode_override !== 'host_yolo') {
      throw new Error('Running VOOL Desktop instance in memory is an older build that did not enforce --full-yolo. Quit & reopen VOOL Desktop (or pass --port 0) and retry.');
    }
    await bridge.request('POST', `/api/chats/${encodeURIComponent(chatId)}/workspace-grant`, { mode: 'workspace_yolo', allow_vault_delete: true }).catch(() => null);
    if (bridge.mode === 'attached' && ui) {
      ui.stderr.write(`${ui.errStyle.yellow('[PERM]')} Attached to live VOOL daemon: applied per-chat FULL YOLO override (preserving Desktop global default_permission_mode).\n`);
    }
    return 'full-yolo';
  }
  if (permMode === 'workspace_yolo' || permMode === 'yolo') {
    await bridge.request('PATCH', `/api/chats/${encodeURIComponent(chatId)}`, { permission_mode_override: 'workspace_yolo' }).catch(() => null);
    await bridge.request('POST', `/api/chats/${encodeURIComponent(chatId)}/workspace-grant`, { mode: 'workspace_yolo', allow_vault_delete: true });
    return 'yolo';
  }
  await bridge.request('DELETE', `/api/chats/${encodeURIComponent(chatId)}/workspace-grant`).catch(() => null);
  const nextOverride = permMode === 'strict' ? 'strict' : 'standard';
  const pRes = await bridge.request('PATCH', `/api/chats/${encodeURIComponent(chatId)}`, { permission_mode_override: nextOverride });
  if (!pRes.ok || pRes.json?.chat?.permission_mode_override !== nextOverride) {
    throw new Error(`Running VOOL Desktop instance in memory is an older build that did not enforce --${nextOverride}. Quit & reopen VOOL Desktop (or pass --port 0) and retry.`);
  }
  if (bridge.mode === 'attached' && ui) {
    ui.stderr.write(`${ui.errStyle.yellow('[PERM]')} Attached to live VOOL daemon: applied per-chat permission override (preserving Desktop global default_permission_mode).\n`);
  }
  return nextOverride;
}

export async function restoreResumedChatGovernance(bridge, restoreSpec) {
  if (!restoreSpec || !restoreSpec.needed || !restoreSpec.chatId) return;
  const cid = encodeURIComponent(restoreSpec.chatId);
  await bridge.request('PATCH', `/api/chats/${cid}`, { permission_mode_override: restoreSpec.prevOverride ?? null }).catch(() => null);
  if (restoreSpec.prevGrant?.mode) {
    await bridge.request('POST', `/api/chats/${cid}/workspace-grant`, {
      mode: restoreSpec.prevGrant.mode,
      allow_vault_delete: Boolean(restoreSpec.prevGrant.allow_vault_delete),
    }).catch(() => null);
  } else {
    await bridge.request('DELETE', `/api/chats/${cid}/workspace-grant`).catch(() => null);
  }
}

export async function createOrResumeCliChat({ bridge, args, cwd, env, ui, interactivePrompt }) {
  let chat = null, resumedExisting = false, priorGrant = null;
  if (args.resume) {
    if (typeof args.resume === 'string') {
      const r = await bridge.request('GET', `/api/chats/${encodeURIComponent(args.resume)}`);
      if (!r.ok || !r.json?.chat) {
        const err = new Error(`Cannot resume chat "${args.resume}": chat not found.`);
        err.code = 'resume_chat_not_found';
        throw err;
      }
      chat = r.json.chat;
      priorGrant = r.json.workspace_grant || null;
      resumedExisting = true;
    } else {
      const list = (await bridge.request('GET', '/api/chats')).json?.chats || [];
      const picked = list.find((c) => !c.archived) || list[0] || null;
      if (picked) {
        const r = await bridge.request('GET', `/api/chats/${encodeURIComponent(picked.id)}`);
        chat = r.json?.chat || picked;
        priorGrant = r.json?.workspace_grant || null;
        resumedExisting = true;
      }
    }
  }
  const prevOverride = resumedExisting ? (chat?.permission_mode_override ?? null) : null;
  const modePatch = await resolveModePatch(bridge, args.mode, args.model);
  if (!chat) {
    const body = {
      ...(modePatch.provider ? { provider: modePatch.provider } : {}),
      ...(modePatch.routing_mode ? { routing_mode: modePatch.routing_mode } : {}),
      ...(modePatch.selected_model ? { selected_model: modePatch.selected_model } : {}),
    };
    const created = await bridge.request('POST', '/api/chats', body);
    if (!created.ok || !created.json?.chat) throw new Error(created.json?.error || `Failed to create chat (HTTP ${created.status})`);
    chat = created.json.chat;
  } else if (Object.keys(modePatch).length > 0) {
    const upd = await bridge.request('PATCH', `/api/chats/${encodeURIComponent(chat.id)}`, modePatch);
    if (upd.ok && upd.json?.chat) chat = upd.json.chat;
  }

  const wsInfo = await bindGovernedCliWorkspace({
    bridge, chatId: chat.id, args, cwd, env, ui, interactivePrompt,
    resumedExisting, existingWorkspaceRoot: chat.workspace_root,
  });
  const perm = await applyChatPermissionMode({
    bridge, chatId: chat.id, permMode: args.permissionMode,
    explicit: Boolean(args.explicitPermissionFlag), chatSnapshot: chat, workspaceGrant: priorGrant, ui,
  });
  const refreshed = await bridge.request('GET', `/api/chats/${encodeURIComponent(chat.id)}`);
  const governanceRestore = {
    needed: Boolean(resumedExisting && args.explicitPermissionFlag && !args.cwd && !args.scratch),
    chatId: chat.id,
    prevOverride,
    prevGrant: priorGrant,
  };
  return { chat: refreshed.json?.chat || chat, wsInfo, permissionMode: perm, governanceRestore };
}
