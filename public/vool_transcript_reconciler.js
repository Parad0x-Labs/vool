/**
 * Incremental `<article data-turn-id>` transcript DOM reconciler
 * and synchronous optimistic user-bubble correlation helpers (Issue #65).
 *
 * Strict CSP invariants: zero unsafe HTML/script injection APIs and zero inline style attributes.
 * Kept self-contained (`<= 400` LOC, zero cross-imports) for both browser ESM and VM test harness.
 */

export function fnv1aHash32(input) {
  const str = String(input ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

const isSafeKey = (k) =>
  typeof k === 'string' && k.length > 0 && k !== '__proto__' && k !== 'constructor' && k !== 'prototype';

export function computeTurnRenderDigest(turn, ctx = {}) {
  if (!turn || typeof turn !== 'object') return 'null';
  const tid = String(turn.id || '');
  const atts = (ctx.attachmentsByTurn && ctx.attachmentsByTurn[tid]) || [];
  const basePlans = (ctx.plansByTurn && ctx.plansByTurn[tid]) || [];
  const extraPending = Array.isArray(ctx.pendingPlans)
    ? ctx.pendingPlans.filter((p) => p && String(p.turn_id || '') === tid && !basePlans.some((bp) => bp.id === p.id))
    : [];
  const plans = extraPending.length > 0 ? [...basePlans, ...extraPending] : basePlans;
  const calls = (ctx.toolCallsByTurn && ctx.toolCallsByTurn[tid]) || [];
  const disp = turn.disposition || {};
  const segs = Array.isArray(disp.thinking_segments) ? disp.thinking_segments : [];
  const notes = Array.isArray(disp.progress_notes) ? disp.progress_notes : [];
  const cont = disp.continuity || null;
  const execSum = disp.execution_summary || null;

  const attSig = atts.map((a) => `${a.id}:${a.filename}:${a.size_bytes}`).join(',');
  const planSig = plans
    .map((p) => {
      const ui = (ctx.planUiState && ctx.planUiState[p.id]) || null;
      const liveOut = (ctx.liveShellOutputs && ctx.liveShellOutputs[p.id]) || '';
      const isPending = Boolean(ctx.pendingPlanIds && ctx.pendingPlanIds.has(p.id));
      return `${p.id}:${p.status}:${p.decision_at || ''}:${isPending ? 1 : 0}:${ui ? `${ui.phase}:${ui.decision || ''}` : ''}:${fnv1aHash32(p.result_json || '')}:${liveOut.length}:${fnv1aHash32(liveOut)}`;
    })
    .join(',');
  const callSig = calls
    .map((c) => `${c.id}:${c.status}:${c.error_code || ''}:${c.permission_decision || ''}:${fnv1aHash32(c.observation_json || '')}`)
    .join(',');
  const segSig = segs.map((s) => `${s.segment_index}:${s.label || ''}:${(s.text || '').length}:${fnv1aHash32(s.text || '')}`).join(',');
  const noteSig = notes.map((n) => `${n.call_index}:${fnv1aHash32(n.text || '')}`).join(',');

  const rawParts = [
    tid, turn.client_request_id || '', turn.optimistic ? 'opt1' : 'opt0', turn.seq ?? '',
    turn.status || '', turn.live_phase_label || '', turn.provider || '', turn.requested_model || '',
    turn.reported_model || '', turn.resolved_model || '', turn.model_digest || '', turn.created_at || '', turn.completed_at || '',
    turn.updated_at || '', turn.error_code || '', turn.error_message || '', turn.truncated ? '1' : '0',
    turn.budget?.dropped_turns ?? 0, turn.budget?.input_tokens ?? 0,
    (turn.user_text || '').length, fnv1aHash32(turn.user_text || ''),
    (turn.assistant_text || '').length, fnv1aHash32(turn.assistant_text || ''),
    (turn.thinking_text || '').length, fnv1aHash32(turn.thinking_text || ''),
    fnv1aHash32(JSON.stringify(turn.metrics || null)), fnv1aHash32(JSON.stringify(execSum)),
    cont ? `${cont.tier1_count || 0}:${cont.tier2_count || 0}:${cont.tier2_lookup_ms || 0}:${cont.followup_surfaced_id || ''}` : '',
    disp.sterile_cloud_consult ? '1' : '0', disp.cloud_memory_prompt_dismissed ? '1' : '0',
    fnv1aHash32(JSON.stringify(disp.hybrid_route || null)),
    ctx.feedback ?? turn.feedback ?? '', ctx.feedbackReason ?? turn.feedback_reason ?? '',
    ctx.feedbackSavedBadge ? '1' : '0', ctx.isLatestCompleted ? '1' : '0', ctx.chatRunning ? '1' : '0',
    ctx.design || '', ctx.disclosure || '', ctx.showThinking ? '1' : '0', ctx.permissionMode || '',
    ctx.cloudMemoryPolicy || '', ctx.cloudPromptDismissed ? '1' : '0', ctx.dismissedCloudConsent ? '1' : '0',
    ctx.assistantName || '', ctx.workspaceRoot || '', ctx.uiLanguage || '', ctx.voolSparkState || '',
    ctx.inspected ? '1' : '0', ctx.mixedModels ? '1' : '0', ctx.actionPinConfigured ? '1' : '0',
    ctx.everydayMenuOpen ? (ctx.everydayMenuDropup ? 'up' : 'dn') : '0',
    ctx.everydayDrawerState || (ctx.everydayDrawerOpen ? '1' : '0'),
    attSig, planSig, callSig, segSig, noteSig,
  ];
  return `${tid}|${turn.status || ''}|${(turn.assistant_text || '').length}|${fnv1aHash32(rawParts.join('\u001f'))}`;
}

export function computeTurnDigestFromAppState(turn, state, env = {}) {
  return computeTurnRenderDigest(turn, {
    attachmentsByTurn: state.attachmentsByTurn, plansByTurn: state.plansByTurn,
    pendingPlans: state.pendingPlans, pendingPlanIds: env.pendingPlanIds,
    planUiState: state.planUiState, toolCallsByTurn: state.toolCallsByTurn,
    liveShellOutputs: state.liveShellOutputs,
    feedback: state.turnFeedback?.[turn.id] ?? turn.feedback ?? '',
    feedbackReason: state.turnFeedbackReason?.[turn.id] ?? turn.feedback_reason ?? '',
    feedbackSavedBadge: Boolean(state.turnFeedbackSavedBadge?.[turn.id]),
    isLatestCompleted: Boolean(env.latestChatTurn && env.latestChatTurn.id === turn.id && turn.status === 'completed'),
    chatRunning: Boolean(env.chatRunning), design: state.design, disclosure: state.disclosure,
    showThinking: state.settings?.show_thinking !== false && state.disclosure !== 'everyday',
    permissionMode: state.activeChat?.permission_mode_override || state.settings?.default_permission_mode || 'standard',
    cloudMemoryPolicy: state.settings?.cloud_memory_policy || 'exclude_all',
    cloudPromptDismissed: Boolean(state.settings?.cloud_memory_prompt_dismissed),
    dismissedCloudConsent: Boolean(state.dismissedCloudConsentTurns?.[turn.id]),
    assistantName: state.configuredIdentity?.assistant_name || '',
    workspaceRoot: state.workspaceTree?.workspace_root || '',
    uiLanguage: env.uiLang || '', voolSparkState: env.sparkState || '',
    inspected: state.inspectedTurnId === turn.id,
    mixedModels: Boolean(env.mixedModels),
    actionPinConfigured: Boolean(state.actionPinConfigured),
    everydayMenuOpen: state.everydayOpenMenuTurnId === turn.id,
    everydayMenuDropup: Boolean(state.everydayMenuDropup),
    everydayDrawerState: `${state.everydayOpenDrawers?.has(`${turn.id}:thinking`) ? 1 : 0}:${state.everydayOpenDrawers?.has(`${turn.id}:receipt`) ? 1 : 0}`,
  });
}

export function createOptimisticTurnRecord({ clientRequestId, chatId, seq, userText, provider, requestedModel, createdAt }) {
  return {
    id: clientRequestId, client_request_id: clientRequestId, chat_id: chatId, seq, user_text: userText,
    assistant_text: '', thinking_text: '', provider: provider || 'ollama', requested_model: requestedModel || null,
    resolved_model: null, status: 'streaming', live_phase_label: 'Sending…', optimistic: true,
    created_at: createdAt || new Date().toISOString(), disposition: { thinking_segments: [] },
  };
}

export function adoptServerTurnIdInState({
  turns,
  optimisticMap,
  chatId,
  clientRequestId,
  serverTurnId,
  attachmentsByTurn,
  expandedThinkingKeys,
  container,
}) {
  if (!serverTurnId || !isSafeKey(String(serverTurnId))) return false;
  const chatOpt = optimisticMap instanceof Map && chatId ? optimisticMap.get(chatId) : null;
  let matchedClientReqId = clientRequestId || null;
  if (!matchedClientReqId && chatOpt instanceof Map && chatOpt.size === 1) {
    matchedClientReqId = chatOpt.keys().next().value || null;
  }
  if (!matchedClientReqId || !isSafeKey(String(matchedClientReqId))) return false;

  const optEntry = chatOpt instanceof Map ? chatOpt.get(matchedClientReqId) : null;
  if (optEntry) optEntry.adoptedTurnId = serverTurnId;

  let adopted = false;
  if (Array.isArray(turns)) {
    const serverIdx = turns.findIndex((t) => t && t.id === serverTurnId && !t.optimistic);
    const optIdx = turns.findIndex(
      (t) => t && (t.id === matchedClientReqId || t.client_request_id === matchedClientReqId),
    );
    if (serverIdx !== -1 && optIdx !== -1 && serverIdx !== optIdx) {
      turns[serverIdx].client_request_id = matchedClientReqId;
      turns.splice(optIdx, 1);
      adopted = true;
    } else if (optIdx !== -1) {
      const optTurn = turns[optIdx];
      optTurn.id = serverTurnId;
      optTurn.client_request_id = matchedClientReqId;
      optTurn.optimistic = false;
      if (optTurn.live_phase_label === 'Sending…') optTurn.live_phase_label = 'Prefilling…';
      adopted = true;
    }
  }

  if (
    attachmentsByTurn &&
    Object.hasOwn(attachmentsByTurn, matchedClientReqId) &&
    matchedClientReqId !== serverTurnId
  ) {
    if (!Object.hasOwn(attachmentsByTurn, serverTurnId)) {
      attachmentsByTurn[serverTurnId] = attachmentsByTurn[matchedClientReqId];
    }
    delete attachmentsByTurn[matchedClientReqId];
  }

  if (expandedThinkingKeys && typeof expandedThinkingKeys.delete === 'function' && matchedClientReqId !== serverTurnId) {
    for (const k of [...expandedThinkingKeys]) {
      if (String(k).startsWith(`${matchedClientReqId}:`)) {
        expandedThinkingKeys.delete(k);
        expandedThinkingKeys.add(`${serverTurnId}:${String(k).slice(matchedClientReqId.length + 1)}`);
      }
    }
  }

  if (container && Array.isArray(container.children)) {
    for (const child of container.children) {
      if (
        child?.tagName === 'ARTICLE' &&
        (child.dataset?.clientMsgId === matchedClientReqId || child.dataset?.turnId === matchedClientReqId)
      ) {
        child.dataset.turnId = String(serverTurnId);
        child.dataset.clientMsgId = matchedClientReqId;
      }
    }
  } else if (container && typeof container.querySelectorAll === 'function') {
    for (const child of container.querySelectorAll('article.turn-group')) {
      if (child.dataset?.clientMsgId === matchedClientReqId || child.dataset?.turnId === matchedClientReqId) {
        child.dataset.turnId = String(serverTurnId);
        child.dataset.clientMsgId = matchedClientReqId;
      }
    }
  }
  return adopted;
}

export function mergeInFlightOptimisticTurns({ serverTurns, optimisticMap, chatId }) {
  const base = Array.isArray(serverTurns) ? serverTurns.slice() : [];
  const chatOpt = optimisticMap instanceof Map && chatId ? optimisticMap.get(chatId) : null;
  if (!(chatOpt instanceof Map) || chatOpt.size === 0) return base;
  for (const [reqId, entry] of [...chatOpt.entries()]) {
    if (!entry || !entry.turn) continue;
    const adoptedId = entry.adoptedTurnId || null;
    const existingServer = adoptedId
      ? base.find((t) => t && t.id === adoptedId)
      : base.find((t) => t && (t.id === reqId || t.client_request_id === reqId));
    if (existingServer) {
      existingServer.client_request_id = reqId;
      chatOpt.delete(reqId);
    } else {
      base.push({
        ...entry.turn,
        id: adoptedId || reqId,
        client_request_id: reqId,
        seq: entry.turn.seq || base.length + 1,
      });
    }
  }
  if (chatOpt.size === 0) optimisticMap.delete(chatId);
  return base;
}

export function removeOptimisticTurnFromState({ turns, optimisticMap, chatId, clientRequestId, attachmentsByTurn }) {
  const chatOpt = optimisticMap instanceof Map && chatId ? optimisticMap.get(chatId) : null;
  const adoptedId = chatOpt instanceof Map ? chatOpt.get(clientRequestId)?.adoptedTurnId || null : null;
  if (chatOpt instanceof Map) {
    chatOpt.delete(clientRequestId);
    if (chatOpt.size === 0) optimisticMap.delete(chatId);
  }
  if (attachmentsByTurn && isSafeKey(String(clientRequestId)) && Object.hasOwn(attachmentsByTurn, clientRequestId)) {
    delete attachmentsByTurn[clientRequestId];
  }
  if (!Array.isArray(turns)) return false;
  let removed = false;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i];
    if (
      t &&
      (t.id === clientRequestId ||
        t.client_request_id === clientRequestId ||
        (adoptedId && t.id === adoptedId && t.optimistic))
    ) {
      turns.splice(i, 1);
      removed = true;
    }
  }
  return removed;
}

export function reconcileTranscriptContainer({
  container,
  topNodes = [],
  turns = [],
  bottomNodes = [],
  emptyNodes = [],
  buildTurnNode,
  computeDigest,
  isInteractingWithNode = () => false,
}) {
  if (!container) return;
  const hasRealReplace = typeof container.replaceChild === 'function';
  const rawChildren = Array.from(container.children || container.childNodes || []);
  const existingByTurnId = new Map();
  const existingByClientId = new Map();

  for (const child of rawChildren) {
    const isTurnArticle =
      String(child?.tagName || '').toUpperCase() === 'ARTICLE' &&
      Boolean(child?.dataset?.turnId || child?.dataset?.clientMsgId);
    if (isTurnArticle) {
      if (child.dataset?.turnId) existingByTurnId.set(String(child.dataset.turnId), child);
      if (child.dataset?.clientMsgId) existingByClientId.set(String(child.dataset.clientMsgId), child);
    } else {
      container.removeChild(child);
    }
  }

  const desiredOrder = [];
  for (const n of topNodes) {
    if (n) {
      if (n.dataset) n.dataset.transcriptChrome = 'top';
      desiredOrder.push(n);
    }
  }

  if (!turns || turns.length === 0) {
    for (const art of new Set([...existingByTurnId.values(), ...existingByClientId.values()])) {
      if (art.parentNode === container) container.removeChild(art);
    }
    for (const n of emptyNodes) {
      if (n) {
        if (n.dataset) n.dataset.transcriptChrome = 'empty';
        desiredOrder.push(n);
      }
    }
  } else {
    const keptArticles = new Set();
    for (let idx = 0; idx < turns.length; idx += 1) {
      const turn = turns[idx];
      const tid = String(turn.id || '');
      const cid = turn.client_request_id ? String(turn.client_request_id) : '';
      const digest = computeDigest(turn, idx);
      let existing = existingByTurnId.get(tid) || (cid ? existingByClientId.get(cid) : null) || null;
      if (existing && keptArticles.has(existing)) existing = null;

      if (existing && existing.dataset?.renderDigest === digest) {
        existing.dataset.turnId = tid;
        if (cid) existing.dataset.clientMsgId = cid;
        keptArticles.add(existing);
        desiredOrder.push(existing);
      } else if (existing && isInteractingWithNode(existing, turn)) {
        existing.dataset.turnId = tid;
        if (cid) existing.dataset.clientMsgId = cid;
        keptArticles.add(existing);
        desiredOrder.push(existing);
      } else {
        const fresh = buildTurnNode(turn);
        if (fresh.dataset) {
          fresh.dataset.turnId = tid;
          if (cid) fresh.dataset.clientMsgId = cid;
          fresh.dataset.renderDigest = digest;
        }
        if (hasRealReplace && existing && existing.parentNode === container) {
          container.replaceChild(fresh, existing);
        }
        keptArticles.add(fresh);
        desiredOrder.push(fresh);
      }
    }
    for (const art of new Set([...existingByTurnId.values(), ...existingByClientId.values()])) {
      if (!keptArticles.has(art) && (hasRealReplace ? art.parentNode === container : true)) {
        container.removeChild(art);
      }
    }
    for (const n of bottomNodes) {
      if (n) {
        if (n.dataset) n.dataset.transcriptChrome = 'bottom';
        desiredOrder.push(n);
      }
    }
  }

  const cur = Array.from(container.children || container.childNodes || []);
  let prefixMatch = true;
  if (cur.length <= desiredOrder.length) {
    for (let i = 0; i < cur.length; i += 1) {
      if (cur[i] !== desiredOrder[i]) {
        prefixMatch = false;
        break;
      }
    }
  } else {
    prefixMatch = false;
  }
  if (prefixMatch) {
    for (let i = cur.length; i < desiredOrder.length; i += 1) {
      container.appendChild(desiredOrder[i]);
    }
    return;
  }

  if (hasRealReplace) {
    for (let i = 0; i < desiredOrder.length; i += 1) {
      const liveList = container.children || container.childNodes;
      const atIdx = liveList[i] || null;
      const want = desiredOrder[i];
      if (atIdx !== want) {
        if (atIdx) container.insertBefore(want, atIdx);
        else container.appendChild(want);
      }
    }
    let liveList = container.children || container.childNodes;
    while (liveList.length > desiredOrder.length) {
      container.removeChild(liveList[liveList.length - 1]);
      liveList = container.children || container.childNodes;
    }
  } else {
    let firstDiff = 0;
    const minLen = Math.min(cur.length, desiredOrder.length);
    while (firstDiff < minLen && cur[firstDiff] === desiredOrder[firstDiff]) {
      firstDiff += 1;
    }
    for (let i = cur.length - 1; i >= firstDiff; i -= 1) {
      container.removeChild(cur[i]);
    }
    for (let i = firstDiff; i < desiredOrder.length; i += 1) {
      container.appendChild(desiredOrder[i]);
    }
  }
}
