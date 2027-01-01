import { safeSliceChars, safeSliceTailChars } from '../text_slicing.mjs';

export function isProvisionalGreetingTitle(title) {
  const cleaned = String(title || '').trim();
  if (!cleaned || cleaned === 'New chat') return true;
  if (cleaned.length <= 4) return true;
  return /^(?:hi+|hey+|hello+|yo+|gm(?:\s+gm)*|good\s+morning|test(?:ing)?|sup|hola|labas|sveiki)[!?.:,\s]*$/i.test(cleaned);
}

export function deriveDeterministicTitle(userText, maxChars = 48) {
  const cleaned = String(userText || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`#>*_\[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'New chat';
  if (cleaned.length <= maxChars) return safeSliceChars(cleaned, maxChars);
  const sliced = safeSliceChars(cleaned, maxChars);
  const lastSpace = sliced.lastIndexOf(' ');
  return (lastSpace >= Math.floor(maxChars * 0.5) ? safeSliceChars(sliced, lastSpace) : sliced).trim() + '…';
}

export const NON_AUTHORITY_SNAPSHOT_KEYS = [
  'temperature',
  'max_output_tokens',
  'context_cap_override',
  'think_mode',
  'keep_alive',
  'system_prompt',
  'max_tool_steps',
  'openrouter_base_url',
  'vool_cloud_base_url',
  'local_openai_base_url',
];

export function applyLiveTurnBufferEvent(liveTurnsByChat, db, chatId, eventName, payload) {
  if (!chatId) return;
  if (eventName === 'turn_queued') {
    const existing = liveTurnsByChat.get(chatId);
    const next = existing
      ? {
          ...existing,
          status: 'queued',
          phase: 'queued',
          live_phase_label: payload.position ? `Queued (#${payload.position})` : 'Queued…',
          queue_position: payload.position ?? null,
          resource_key: payload.resource_key || existing.resource_key || null,
        }
      : {
          id: payload.turn_id || 'queued',
          chat_id: chatId,
          seq: payload.seq || null,
          lifecycle_generation: payload.lifecycle_generation ?? db.getChatLifecycleGeneration(chatId),
          user_text: payload.user_text || '',
          assistant_text: '',
          thinking_text: '',
          thinking_segments: [],
          provider: payload.provider || 'ollama',
          requested_model: payload.requested_model || null,
          status: 'queued',
          phase: 'queued',
          live_phase_label: payload.position ? `Queued (#${payload.position})` : 'Queued…',
          queue_position: payload.position ?? null,
          resource_key: payload.resource_key || null,
          live_shell_outputs: {},
        };
    liveTurnsByChat.set(chatId, next);
    return;
  }
  if (eventName === 'turn_started') {
    const prev = liveTurnsByChat.get(chatId);
    const dbTurn = payload.turn_id ? db.getTurn(payload.turn_id) : null;
    liveTurnsByChat.set(chatId, {
      id: payload.turn_id,
      chat_id: chatId,
      client_request_id: payload.client_request_id || prev?.client_request_id || null,
      seq: payload.seq ?? dbTurn?.seq ?? prev?.seq ?? null,
      lifecycle_generation: payload.lifecycle_generation ?? dbTurn?.lifecycle_generation ?? db.getChatLifecycleGeneration(chatId),
      user_text: dbTurn?.user_text ?? prev?.user_text ?? '',
      assistant_text: payload.continuation_append ? dbTurn?.assistant_text || prev?.assistant_text || '' : '',
      thinking_text: payload.continuation_append ? dbTurn?.thinking_text || prev?.thinking_text || '' : '',
      thinking_segments: payload.continuation_append ? dbTurn?.disposition?.thinking_segments || prev?.thinking_segments || [] : [],
      provider: payload.provider || dbTurn?.provider || 'ollama',
      requested_model: payload.requested_model || dbTurn?.requested_model || null,
      model_digest: payload.model_digest || dbTurn?.model_digest || null,
      status: 'streaming',
      phase: 'streaming',
      live_phase_label: 'Prefilling…',
      queue_position: null,
      resource_key: payload.resource_key || prev?.resource_key || null,
      live_shell_outputs: prev?.live_shell_outputs || {},
    });
    return;
  }
  let cur = liveTurnsByChat.get(chatId);
  if (!cur && payload.turn_id) {
    const dbTurn = db.getTurn(payload.turn_id);
    if (dbTurn) {
      cur = {
        id: dbTurn.id,
        chat_id: chatId,
        seq: dbTurn.seq,
        lifecycle_generation: dbTurn.lifecycle_generation,
        user_text: dbTurn.user_text,
        assistant_text: dbTurn.assistant_text || '',
        thinking_text: dbTurn.thinking_text || '',
        thinking_segments: Array.isArray(dbTurn.disposition?.thinking_segments)
          ? dbTurn.disposition.thinking_segments.map((s) => ({ ...s }))
          : [],
        provider: dbTurn.provider || 'ollama',
        requested_model: dbTurn.requested_model,
        model_digest: dbTurn.model_digest,
        status: dbTurn.status,
        phase: 'streaming',
        live_phase_label: 'Streaming…',
        queue_position: null,
        resource_key: null,
        live_shell_outputs: {},
      };
      liveTurnsByChat.set(chatId, cur);
    }
  }
  if (!cur) return;

  if (eventName === 'phase_change') {
    cur.phase = payload.phase || cur.phase;
    cur.live_phase_label =
      payload.phase === 'prefill'
        ? 'Prefilling…'
        : payload.phase === 'tool'
          ? 'Running tool…'
          : payload.phase === 'rate_limit_backoff'
            ? `Rate-limited (429) — retry #${payload.attempt || 1}…`
            : cur.live_phase_label;
  } else if (eventName === 'tool_call_started') {
    cur.phase = 'tool';
    cur.live_phase_label = `Running ${payload.tool_name || 'tool'}…`;
  } else if (eventName === 'thinking_segment_start') {
    cur.thinking_segments.push({
      segment_index: payload.segment_index || cur.thinking_segments.length + 1,
      label: payload.label || 'Resumed reasoning',
      after_plan_id: payload.after_plan_id || null,
      text: '',
    });
  } else if (eventName === 'thinking_delta') {
    const txt = payload.text || '';
    cur.thinking_text = (cur.thinking_text || '') + txt;
    cur.live_phase_label = 'Reasoning live…';
    const segIdx = payload.segment_index || 1;
    let seg = cur.thinking_segments.find((s) => s.segment_index === segIdx);
    if (!seg) {
      seg = {
        segment_index: segIdx,
        label: segIdx === 1 ? 'Initial reasoning' : 'Resumed reasoning',
        after_plan_id: payload.after_plan_id || null,
        text: '',
      };
      cur.thinking_segments.push(seg);
    }
    seg.text += txt;
  } else if (eventName === 'progress_note') {
    if (payload.text) {
      cur.progress_notes = Array.isArray(cur.progress_notes) ? cur.progress_notes : [];
      cur.progress_notes.push({
        call_index: payload.call_index || cur.progress_notes.length + 1,
        text: safeSliceChars(String(payload.text), 600),
      });
      if (cur.progress_notes.length > 16) cur.progress_notes = cur.progress_notes.slice(-16);
    }
  } else if (eventName === 'assistant_reset') {
    cur.assistant_text = '';
  } else if (eventName === 'content_delta') {
    cur.assistant_text = (cur.assistant_text || '') + (payload.text || '');
    cur.live_phase_label = 'Streaming…';
  } else if (eventName === 'shell_output') {
    if (payload.plan_id && payload.text) {
      const prevOut = cur.live_shell_outputs[payload.plan_id] || '';
      cur.live_shell_outputs[payload.plan_id] = safeSliceTailChars(`${prevOut}${payload.text}`, 4000);
    }
  } else if (eventName === 'approval_required') {
    cur.status = 'waiting_approval';
    cur.phase = 'waiting_approval';
    cur.live_phase_label = null;
    liveTurnsByChat.delete(chatId);
  } else if (eventName === 'approval_resolved') {
    cur.status = 'streaming';
    cur.phase = 'streaming';
    cur.live_phase_label = payload.plan?.status === 'denied' ? 'Denied — finishing response…' : 'Approved — continuing…';
  } else if (
    eventName === 'turn_done' ||
    eventName === 'turn_cancelled' ||
    eventName === 'turn_error' ||
    eventName === 'turn_needs_continuation'
  ) {
    liveTurnsByChat.delete(chatId);
  }
}
