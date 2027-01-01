import { buildRestartLifecycleDispositionJson, newId } from './db_settings_schema.mjs';

export const EXECUTION_UNCERTAIN_RESTART_MSG =
  'Application restarted while an approved operation was executing. Side effects may have partially or fully committed; inspect workspace state before retrying.';

export function reconcileBootCrashRecovery({ db, restartRecoverySummary, ts }) {
  const affectedChatIds = new Set();

  const strandedStreaming = db
    .prepare("SELECT id, chat_id, lifecycle_generation, disposition_json FROM turns WHERE status = 'streaming'")
    .all();
  for (const st of strandedStreaming) {
    affectedChatIds.add(st.chat_id);
    restartRecoverySummary.interrupted_turns.push({ turn_id: st.id, chat_id: st.chat_id });
  }
  db.prepare(
    `UPDATE turns
     SET status = 'failed',
         error_code = COALESCE(error_code, 'server_restarted'),
         error_message = COALESCE(error_message, 'Generation interrupted before completion (server restarted).'),
         completed_at = COALESCE(completed_at, ?)
     WHERE status = 'streaming'`,
  ).run(ts);
  for (const st of strandedStreaming) {
    const stPlans = db
      .prepare('SELECT id, action, status, effect_id, operands_json, proposed_payload_json FROM operation_plans WHERE turn_id = ? ORDER BY rowid ASC')
      .all(st.id);
    const nextStJson = buildRestartLifecycleDispositionJson(st.disposition_json, stPlans, 'server_restarted', [
      'committed',
      'approved_once',
      'approved_workspace',
      'executing',
      'uncertain',
    ]);
    if (nextStJson) db.prepare('UPDATE turns SET disposition_json = ? WHERE id = ?').run(nextStJson, st.id);
  }
  for (const st of strandedStreaming) {
    db.prepare(
      `INSERT INTO chat_lifecycle_events (id, chat_id, turn_id, event_type, lifecycle_generation, details_json, created_at)
       VALUES (?, ?, ?, 'turn_reconciled_interrupted', ?, ?, ?)`,
    ).run(
      newId('lcevt'),
      st.chat_id,
      st.id,
      Number(st.lifecycle_generation || 1),
      JSON.stringify({ reason: 'server_restarted' }),
      ts,
    );
  }

  const strandedExecuting = db
    .prepare("SELECT id, chat_id, turn_id, call_id, action, lifecycle_generation FROM operation_plans WHERE status = 'executing'")
    .all();
  for (const sp of strandedExecuting) {
    affectedChatIds.add(sp.chat_id);
    restartRecoverySummary.uncertain_plans.push({ plan_id: sp.id, chat_id: sp.chat_id, turn_id: sp.turn_id });
    const uncertainResult = {
      ok: false,
      error_code: 'server_restarted_during_effect',
      uncertain_side_effect: true,
      file_modified: null,
      message:
        'Server restarted while this approved operation was executing. Side effects may have partially or fully committed; inspect workspace before retrying (never replayed automatically).',
    };
    db.prepare(
      `UPDATE operation_plans
       SET status = 'uncertain',
           decision_at = COALESCE(decision_at, ?),
           result_json = ?
       WHERE id = ? AND status = 'executing'`,
    ).run(ts, JSON.stringify(uncertainResult), sp.id);
    db.prepare(
      `UPDATE tool_calls
       SET status = 'failed',
           error_code = 'server_restarted_during_effect',
           observation_json = ?
       WHERE id = ?`,
    ).run(JSON.stringify(uncertainResult), sp.call_id);
    db.prepare(
      `INSERT INTO chat_lifecycle_events (id, chat_id, turn_id, plan_id, event_type, lifecycle_generation, details_json, created_at)
       VALUES (?, ?, ?, ?, 'plan_reconciled_uncertain', ?, ?, ?)`,
    ).run(
      newId('lcevt'),
      sp.chat_id,
      sp.turn_id,
      sp.id,
      Number(sp.lifecycle_generation || 1),
      JSON.stringify({ action: sp.action, reason: 'server_restarted_during_effect' }),
      ts,
    );
  }

  for (const cid of affectedChatIds) {
    const queuedCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM chat_queue_items WHERE chat_id = ? AND status = 'queued'")
      .get(cid)?.cnt;
    if (Number(queuedCount || 0) > 0) {
      db.prepare('UPDATE chats SET queue_paused = 1 WHERE id = ?').run(cid);
      restartRecoverySummary.paused_chats_after_restart.push(cid);
      db.prepare(
        `INSERT INTO chat_lifecycle_events (id, chat_id, event_type, details_json, created_at)
         VALUES (?, ?, 'queue_paused_after_restart', ?, ?)`,
      ).run(
        newId('lcevt'),
        cid,
        JSON.stringify({ reason: 'interrupted_predecessor_on_restart', queued_count: Number(queuedCount) }),
        ts,
      );
    }
  }

  const orphanedPending = db
    .prepare(
      `SELECT p.id, p.chat_id, p.turn_id, p.call_id, p.action, p.lifecycle_generation, t.status AS turn_status
       FROM operation_plans p
       JOIN turns t ON t.id = p.turn_id
       WHERE p.status = 'pending' AND t.status IN ('cancelled', 'completed', 'failed', 'partial')`,
    )
    .all();
  for (const op of orphanedPending) {
    const cancelResult = {
      ok: false,
      cancelled_by_user: op.turn_status === 'cancelled',
      file_modified: false,
      error_code: 'turn_already_terminal',
      message: `Pending plan invalidated on restart because owner turn is already ${op.turn_status}.`,
    };
    db.prepare(
      `UPDATE operation_plans
       SET status = 'cancelled',
           decision_at = COALESCE(decision_at, ?),
           result_json = COALESCE(result_json, ?)
       WHERE id = ? AND status = 'pending'`,
    ).run(ts, JSON.stringify(cancelResult), op.id);
    db.prepare(
      `UPDATE tool_calls
       SET status = 'cancelled',
           permission_decision = 'cancelled_by_user',
           error_code = 'turn_already_terminal',
           observation_json = ?
       WHERE id = ? AND status = 'waiting_approval'`,
    ).run(JSON.stringify(cancelResult), op.call_id);
  }

  const expiredBootPlans = db
    .prepare(
      `SELECT id, chat_id, turn_id, call_id FROM operation_plans
       WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < ?`,
    )
    .all(ts);
  const expResJson = JSON.stringify({
    ok: false,
    error_code: 'plan_expired',
    file_modified: false,
    message: 'Approval plan expired before decision.',
  });
  for (const ep of expiredBootPlans) {
    db.prepare(
      `UPDATE operation_plans SET status = 'expired', decision_at = COALESCE(decision_at, ?), result_json = COALESCE(result_json, ?) WHERE id = ? AND status = 'pending'`,
    ).run(ts, expResJson, ep.id);
    db.prepare(
      `UPDATE tool_calls SET status = 'failed', error_code = 'plan_expired', observation_json = ? WHERE id = ? AND status = 'waiting_approval'`,
    ).run(expResJson, ep.call_id);
  }

  // Issue #63: Reconcile waiting_approval turns whose active executing plan became 'uncertain' on restart
  // BEFORE interruptedRows and plan_expired so they never show a contradictory 'plan_expired' banner.
  const uncertainRows = db
    .prepare(
      `SELECT id, disposition_json FROM turns
       WHERE status = 'waiting_approval'
         AND NOT EXISTS (
           SELECT 1 FROM operation_plans p WHERE p.turn_id = turns.id AND p.status IN ('pending', 'executing')
         )
         AND EXISTS (
           SELECT 1 FROM operation_plans p WHERE p.turn_id = turns.id AND p.status = 'uncertain'
         )`,
    )
    .all();
  for (const ut of uncertainRows) {
    const planRows = db
      .prepare('SELECT id, action, status, effect_id, operands_json, proposed_payload_json FROM operation_plans WHERE turn_id = ? ORDER BY rowid ASC')
      .all(ut.id);
    const nextDispJson = buildRestartLifecycleDispositionJson(
      ut.disposition_json,
      planRows,
      'execution_uncertain_on_restart',
      ['uncertain', 'committed', 'approved_once', 'approved_workspace', 'denied', 'cancelled'],
    );
    db.prepare(
      `UPDATE turns SET status = 'failed', error_code = 'execution_uncertain_on_restart',
         error_message = COALESCE(error_message, ?),
         disposition_json = ?, completed_at = COALESCE(completed_at, ?)
       WHERE id = ? AND status = 'waiting_approval'`,
    ).run(EXECUTION_UNCERTAIN_RESTART_MSG, nextDispJson, ts, ut.id);
  }

  const interruptedRows = db
    .prepare(
      `SELECT id, disposition_json FROM turns
       WHERE status = 'waiting_approval'
         AND NOT EXISTS (
           SELECT 1 FROM operation_plans p WHERE p.turn_id = turns.id AND p.status IN ('pending', 'executing')
         )
         AND EXISTS (
           SELECT 1 FROM operation_plans p WHERE p.turn_id = turns.id AND p.status IN ('approved_once', 'approved_workspace', 'committed')
         )
         AND NOT EXISTS (
           SELECT 1 FROM operation_plans p WHERE p.turn_id = turns.id AND p.status = 'expired'
         )`,
    )
    .all();
  for (const it of interruptedRows) {
    const planRows = db
      .prepare('SELECT id, action, status, effect_id, operands_json, proposed_payload_json FROM operation_plans WHERE turn_id = ? ORDER BY rowid ASC')
      .all(it.id);
    const nextDispJson = buildRestartLifecycleDispositionJson(it.disposition_json, planRows, 'interrupted_on_restart');
    db.prepare(
      `UPDATE turns SET status = 'failed', error_code = 'interrupted_on_restart',
         error_message = COALESCE(error_message, 'Turn interrupted by application restart after approved operation completed. Check workspace state before retrying.'),
         disposition_json = ?, completed_at = COALESCE(completed_at, ?)
       WHERE id = ? AND status = 'waiting_approval'`,
    ).run(nextDispJson, ts, it.id);
  }

  db.prepare(
    `UPDATE turns
     SET status = 'failed', error_code = 'plan_expired',
         error_message = COALESCE(error_message, 'Pending approval plan expired before decision.'),
         completed_at = COALESCE(completed_at, ?)
     WHERE status = 'waiting_approval'
       AND NOT EXISTS (
         SELECT 1 FROM operation_plans p WHERE p.turn_id = turns.id AND p.status IN ('pending', 'executing')
       )`,
  ).run(ts);
}
