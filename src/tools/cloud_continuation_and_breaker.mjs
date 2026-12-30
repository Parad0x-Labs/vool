/**
 * VOOL Goblin — KV-Cache-Preserving `output_token_limit` Tool-Enabled Continuation Engine (`< 400` LOC)
 *
 * Preserves `tools[]`, `BP1`/`BP2`, uncompacted in-turn `activeMessages`, and `resume_lane` on `Continue`
 * (`dropToolsOnForcedFinal: false`), while enforcing zero-history / zero-tools / zero-global-rules
 * defense-in-depth whenever `turn.disposition.sterile_cloud_consult` is truthy.
 */
import { isCloudProvider } from '../config.mjs';
import { nowIso } from '../db.mjs';
import { resolveEffectiveProviderBaseUrl, resolveResourceKey } from '../scheduler.mjs';

export async function executeContinueTruncatedToolTurn({
  executor,
  chatId,
  turnId,
  chatRuntime,
  onEvent = () => {},
}) {
  const { db, config } = executor;
  const chat = db.getChat(chatId);
  if (!chat) {
    const e = new Error('Chat not found.');
    e.statusCode = 404;
    throw e;
  }
  const turn = db.getTurn(turnId);
  if (!turn || turn.chat_id !== chatId) {
    const e = new Error('Turn not found for this chat.');
    e.statusCode = 404;
    throw e;
  }
  if (chatRuntime.isRunning(chatId)) {
    const e = new Error('Chat is already running.');
    e.statusCode = 409;
    throw e;
  }

  const pinnedProvider = turn.provider || chat.provider || 'ollama';
  const pinnedModel = turn.requested_model;
  const providerClient = chatRuntime.getProviderClient(pinnedProvider);
  const emit = chatRuntime.createTurnEventDispatcher ? chatRuntime.createTurnEventDispatcher(chatId, onEvent) : onEvent;
  const controller = new AbortController();
  const runState = chatRuntime.registerActiveRun(chatId, {
    turnId: turn.id,
    controller,
    phase: 'queued',
    lifecycleGeneration: turn.lifecycle_generation,
  });

  let slotLease = null;
  let finalSlotStatus = 'completed';
  try {
    const preSettings = db.getSettings();
    const pinnedCloudBaseUrl = resolveEffectiveProviderBaseUrl({
      provider: pinnedProvider,
      config,
      settings: preSettings,
      localOpenAiBaseUrl: chatRuntime.localOpenAi?.baseUrl || null,
    });
    const resourceKey = resolveResourceKey({
      provider: pinnedProvider,
      config,
      settings: preSettings,
      pinnedBaseUrl: pinnedCloudBaseUrl,
    });

    if (chatRuntime.scheduler) {
      try {
        slotLease = await chatRuntime.scheduler.acquireSlot({
          resourceKey,
          chatId,
          turnId: turn.id,
          kind: 'continuation',
          provider: pinnedProvider,
          model: pinnedModel,
          orderSeq: db.nextGlobalSendSeq(),
          signal: controller.signal,
          onQueued: ({ position }) => {
            runState.phase = 'queued';
            emit('turn_queued', {
              chat_id: chatId,
              turn_id: turn.id,
              kind: 'continuation',
              resource_key: resourceKey,
              position,
              provider: pinnedProvider,
              requested_model: pinnedModel,
            });
          },
        });
      } catch (waitErr) {
        if (waitErr?.name === 'AbortError' || runState.cancelled) {
          finalSlotStatus = 'cancelled';
          const saved = db.updateTurn(turn.id, {
            status: 'cancelled',
            error_code: 'cancelled_by_user',
            error_message: 'Continuation cancelled while queued.',
            completed_at: nowIso(),
          });
          emit('turn_cancelled', { turn: saved });
          return saved;
        }
        throw waitErr;
      }
    }

    if (!db.getChat(chatId)) {
      finalSlotStatus = 'cancelled';
      return null;
    }

    runState.phase = 'streaming';
    const settings = db.getSettings();
    const modelInfo = await chatRuntime.findModelInfo(pinnedModel, pinnedProvider);
    if (pinnedProvider === 'ollama' && typeof chatRuntime.ollama?.unloadOtherLoadedModels === 'function') {
      await chatRuntime.ollama.unloadOtherLoadedModels(pinnedModel);
    }
    const isSterile = Boolean(turn.disposition?.sterile_cloud_consult);
    const priorTurns = isSterile ? [] : db.listTurns(chatId).filter((t) => t.seq < turn.seq);
    const priorPartial = String(turn.assistant_text || '');
    const savedRawActive =
      !isSterile &&
      Array.isArray(turn.continuation_state?.activeMessages) &&
      turn.continuation_state.activeMessages.length > 0
        ? turn.continuation_state.activeMessages
        : null;
    const preservedWireHistory = isSterile
      ? []
      : Array.isArray(turn.disposition?.wire_tool_history)
        ? turn.disposition.wire_tool_history
        : [];
    const userMsgContent =
      !isSterile && typeof turn.disposition?.wire_user_text === 'string' && turn.disposition.wire_user_text
        ? turn.disposition.wire_user_text
        : turn.user_text;

    const prefixMessages = savedRawActive || [
      { role: 'user', content: userMsgContent },
      ...preservedWireHistory,
    ];
    const activeMessages = [
      ...prefixMessages,
      { role: 'assistant', content: priorPartial },
      {
        role: 'user',
        content:
          'Your previous response stopped mid-way because it reached the output token limit. Continue seamlessly from exactly where you left off without repeating earlier sections and without calling tools.',
      },
    ];
    const resumeLane =
      turn.disposition?.routed_lane ||
      [...(db.listProviderCallsForTurn?.(turn.id) || [])].reverse().find((c) => c?.routed_lane)?.routed_lane ||
      null;

    const postSlotMono = performance.now();
    const prevMetrics = turn.metrics || {};
    db.updateTurn(turn.id, { status: 'streaming', error_code: null, error_message: null });
    emit('turn_started', {
      turn_id: turn.id,
      chat_id: chatId,
      seq: turn.seq,
      provider: pinnedProvider,
      requested_model: pinnedModel,
      continuation_append: true,
      resource_key: resourceKey,
    });

    const restoredHybridMeta =
      turn.disposition?.routing_mode === 'vool_hybrid' || isSterile
        ? {
            routingMode: turn.disposition?.routing_mode || 'vool_hybrid',
            routeReason: turn.disposition?.hybrid_route_reason || 'hybrid_continuation',
            hybridRescuedFrom: turn.disposition?.hybrid_rescued_from || null,
            fallbackFromCloud: Boolean(turn.disposition?.hybrid_fallback_from_cloud),
            sterileConsult: isSterile,
            kyuBlocked: Boolean(turn.disposition?.kyu_blocked),
            kyuCleanEligible: Boolean(turn.disposition?.kyu_clean),
            canEscalateRescue: false,
          }
        : null;

    const finalTurn = await executor.runToolEnabledTurn({
      chat: db.getChat(chatId) || chat,
      turn: db.getTurn(turn.id) || turn,
      priorTurns,
      pinnedProvider,
      pinnedModel,
      pinnedCloudBaseUrl,
      providerClient,
      modelInfo,
      settings,
      runState,
      turnStartedAt: postSlotMono,
      onEvent: emit,
      hybridContext: restoredHybridMeta,
      resumeContext: {
        activeMessages,
        baseInitialUserMessage:
          !isSterile && turn.continuation_state?.baseInitialUserMessage
            ? turn.continuation_state.baseInitialUserMessage
            : { role: 'user', content: turn.user_text },
        pinnedCloudBaseUrl,
        step: 0,
        maxStepsOverride: 1,
        isExplicitStepGrant: true,
        forceTextOnlyNext: true,
        dropToolsOnForcedFinal: isSterile || !isCloudProvider(pinnedProvider),
        skipGlobalRules: isSterile,
        offeredToolsOverride: isSterile || !isCloudProvider(pinnedProvider) ? null : undefined,
        clientResumed: true,
        resumeLane,
        prependAssistantText: priorPartial,
        pendingRetryReason: 'output_token_limit_continuation',
        totalPromptTokens: Number(prevMetrics.prompt_eval_count || 0),
        totalEvalTokens: Number(prevMetrics.eval_count || 0),
        firstTtftMs: prevMetrics.first_segment_ttft_ms ?? prevMetrics.ttft_ms ?? null,
        thinkingSegments: Array.isArray(turn.disposition?.thinking_segments)
          ? turn.disposition.thinking_segments
          : [],
        timingState: {
          turn_created_epoch_ms: Date.parse(turn.created_at) || Date.now(),
          prior_active_work_ms: Number(prevMetrics.active_work_ms || prevMetrics.wall_ms || 0),
          approval_wait_ms: Number(prevMetrics.approval_wait_ms || 0),
          queue_wait_ms: Number(prevMetrics.queue_wait_ms || 0) + (slotLease ? slotLease.queueWaitMs : 0),
          segment_index: 2,
          segment_label: 'continuation',
          after_plan_id: null,
          first_segment_ttft_ms: prevMetrics.first_segment_ttft_ms ?? prevMetrics.ttft_ms ?? null,
          segment_started_mono_ms: postSlotMono,
          progress_notes: Array.isArray(turn.disposition?.progress_notes)
            ? turn.disposition.progress_notes
            : [],
        },
      },
    });
    finalSlotStatus = finalTurn?.status || 'completed';
    return finalTurn;
  } finally {
    chatRuntime.releaseActiveRun(chatId, runState);
    slotLease?.release(finalSlotStatus);
  }
}
