import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso } from './db.mjs';
import {
  isManagedScratchWorkspace,
  resolveApprovedHostDirectory,
  resolveConfinedPath,
  resolveWorkspaceRoot,
  safeCopyExact,
  safeMkdir,
  safeReadBytes,
  safeStatPath,
  safeWriteBytes,
  sha256Buffer,
  WorkspaceError,
} from './workspace.mjs';
import { executeApprovedShellCommand } from './shell.mjs';
import { ExtensionError } from './extensions.mjs';
import {
  DEFAULT_CHAT_SHELL_GRANT_TTL_MS,
  DEFAULT_GRANT_TTL_MS,
  DEFAULT_PLAN_TTL_MS,
  SCOPED_CHAT_COMMAND_ALLOWLIST,
  WORKSPACE_GRANT_ACTIONS,
  WORKSPACE_YOLO_ACTIONS,
  WORKSPACE_YOLO_VAULT_DELETE_ACTIONS,
  computePlanDigest,
  extractScopedGrantExecutable,
  isPayloadEligibleForScopedShellGrant,
  resolveWorkspaceBindingPath,
} from './tools/authority_command_helpers.mjs';
import {
  commandRunsSafeGitInit,
  commandTouchesGitHooksOrShellStartup,
  isPureLocalGitChain,
} from './tools/workspace_ntfs_guards.mjs';
export {
  DEFAULT_PLAN_TTL_MS,
  SCOPED_CHAT_COMMAND_ALLOWLIST,
  WORKSPACE_GRANT_ACTIONS,
  WORKSPACE_YOLO_ACTIONS,
  WORKSPACE_YOLO_VAULT_DELETE_ACTIONS,
  computePlanDigest,
  extractScopedGrantExecutable,
  resolveWorkspaceBindingPath,
};
function buildExtPlanProvenance(plan) {
  if (!plan || plan.action !== 'ext_mcp_call') return {};
  const p = plan.proposed_payload || {};
  return {
    extension_executed: false,
    extension_id: p.extension_id || null,
    extension_version: p.extension_version || null,
    canonical_tool_name: p.canonical_tool_name || null,
    server_tool_name: p.server_tool_name || null,
    manifest_sha256: p.manifest_sha256 || null,
    tool_digest: p.tool_digest || null,
  };
}
/**
 * Normalizes a tool-supplied `require_approval` argument cleanly without
 * weakening boolean true or truthy string/numeric variants ("true", "1", 1).
 */
export function parseExplicitApprovalFlag(val) {
  if (val === true || val === 1) return true;
  if (typeof val === 'string') {
    return /^(?:true|yes|1)$/i.test(val.trim());
  }
  return false;
}
/**
 * Narrow authority-tightening detector: can ONLY escalate an operation from
 * standing workspace grant to explicit user confirmation card, NEVER weaken
 * or grant permission.
 */
export function userRequestedExplicitApproval(userText) {
  if (!userText || typeof userText !== 'string') return false;
  const strippedConditional = userText
    .replace(/\b(?:ask(?:ing)?\s+(?:me\s+)?(?:for\s+)?(?:my\s+)?(?:explicit\s+)?(?:approval|confirmation)|prompt\s+me\s+(?:for\s+)?(?:approval|confirmation))\s+if\s+(?:it\s+is\s+|deemed\s+)?(?:required|needed|necessary)\b/gi, ' ')
    .replace(/\b(?:(?:do\s+not|don'?t|never)\s+(?:ever\s+)?(?:ask|prompt)\s+me(?:\s+(?:first|for\s+(?:approval|confirmation)|before\s+[a-z]+ing))?|(?:with\s+)?(?:no|zero|0)\s+(?:annoying\s+)?(?:permission\s+(?:interface|card|dialog|prompt)s?|approval\s+(?:popup|card|dialog|prompt)s?))\b/gi, ' ');
  return /\b(?:ask(?:ing)?\s+(?:me\s+)?(?:first\s+)?(?:for\s+)?(?:my\s+)?(?:explicit\s+)?(?:approval|confirmation)|(?:(?:ask|confirm)(?:\s+(?:with\s+)?me)?|check\s+(?:with\s+)?me)\s+(?:first\s+)?before\s+(?:creating|editing|replacing|overwriting|modifying|deleting|copying|writing|running|changing|updating)(?!(?:(?!\.\s)[^!?\n]){0,50}\b(?:that|whether|if)\b)|(?:wait|pause)\s+(?:for|until)\s+(?:my\s+)?(?:explicit\s+)?(?:approval|confirmation)|wait\s+until\s+i\s+(?:explicitly\s+)?(?:approve|confirm)|(?:get|obtain)\s+my\s+(?:explicit\s+)?(?:approval|confirmation)|only\s+(?:after|once|if)\s+i\s+(?:explicitly\s+)?(?:approve|confirm)|(?:do\s+not|don'?t|never)\s+(?:create|edit|replace|overwrite|modify|delete|copy|write|run|change|update)(?:(?!\.\s)[^!?\n]){0,90}(?:(?:without|until|before)\s+(?:my\s+)?(?:explicit\s+)?(?:approval|confirmation)|(?:without|before)\s+asking(?:\s+me)?|(?:until|before)\s+i\s+(?:explicitly\s+)?(?:approve|confirm))|(?:do\s+not|don'?t)\s+(?:touch|modify|edit|write|delete|change|overwrite|run)\b(?:(?!\.\s)[^!?\n]){0,60}\byet\b(?!\s*[,;—–-]\s*(?:just|only|instead|first|edit|fix|update|write|create|modify|run|patch|change)\b)|(?:wait|hold(?:\s+off)?|pause)\s+(?:for|until)\s+(?:my\s+)?(?:go-ahead|green\s+light|say-so|ok(?:ay)?|sign-?off)|check\s+with\s+me\s+first|(?:propose|show|draft|share)\s+(?:a\s+|the\s+)?(?:plan|patch|diff|changes?)\s+(?:first(?![.,;—–-]?\s*(?:and\s+)?then\b)|before\s+(?:applying|making|editing|writing|modifying|changing|overwriting|deleting|touching|proceeding|running)\b)|(?:through|via|using|confirm\s+in)\s+(?:the\s+)?permission\s+(?:interface|card|dialog|prompt)|require(?:s|ing)?\s+(?:my\s+)?(?:explicit\s+)?(?:confirmation|approval)|prompt\s+me\s+(?:for\s+)?(?:approval|confirmation)|confirm\s+via\s+(?:the\s+)?permission)\b/i.test(strippedConditional);
}
/**
 * Narrow within-turn retraction guard for deletions: if the user explicitly
 * cancels/retracts deletion in the same turn, prevents even proposing a delete
 * while still allowing read/stat operations.
 */
export function userRetractedDeletionInTurn(userText) {
  if (!userText || typeof userText !== 'string') return false;
  return (
    /\b(?:cancel|abort|don'?t\s+do|do\s+not\s+do|never\s+mind|skip|retract)\b[^.!?\n]{0,60}\b(?:delet(?:e|ion|ing)|remov(?:e|al|ing))\b/i.test(
      userText,
    ) ||
    /\b(?:delet(?:e|ion|ing)|remov(?:e|al|ing))\b[^.!?\n]{0,60}\b(?:cancel(?:led|ed)?|retract(?:ed)?|aborted)\b/i.test(
      userText,
    ) ||
    (/\b(?:keep|leave)\s+(?:the\s+)?(?:file|it|\S+)\s+(?:unchanged|intact|untouched)\b/i.test(userText) &&
      /\b(?:cancel|retract|instead|do\s+not\s+delete|don'?t\s+delete)\b/i.test(userText))
  );
}
function isWorkspaceScopedCleanupNoSudo(p) {
  const cmdStr = String(p?.command || '');
  const scopeOk =
    p?.execution_scope === 'workspace_sandbox' ||
    p?.requested_scope === 'workspace_sandbox' ||
    /\b(?:Remove-Item|rmdir|rd|del)\b|[;&|]/i.test(cmdStr);
  return Boolean(
    scopeOk &&
      !p?.cwd_outside_workspace && !p?.refs_outside_workspace && !/\bsudo\b/.test(cmdStr) &&
      !/\b(?:Format-Volume|Clear-Disk|reg\s+delete|taskkill\s+\/f|Stop-Process\s+-Force|chown|mkfs|dd\s+if=|launchctl|killall|pkill)\b/i.test(cmdStr) &&
      !/\brm\s+(?:-[a-zA-Z]*[rRf][a-zA-Z]*|--(?:recursive|force))\s+(?:\/(?:\s|$|\*)|~|\$HOME|\$\{HOME\})/.test(cmdStr) &&
      !/\b(?:rmdir|rd|del|erase|rm|Remove-Item)\b[^\r\n]*(?:(?:^|[\s"'(])[A-Za-z]:[\\/]*(?=\*|\s|$|["';|&)])|\.\.[\\/]|(?:^|[\s"'(])~(?:[\\/\s"';|&)]|$)|\$HOME|\$env:|%(?:USERPROFILE|APPDATA|LOCALAPPDATA|WINDIR|SYSTEMROOT)%)/i.test(cmdStr),
  );
}
const TERMINAL_TURN_STATUSES = new Set(['cancelled', 'completed', 'failed', 'partial']);
export class AuthorityManager {
  constructor({ db, vault, extensionManager = null, profileDir = null, workspaceBase = null, blockedLoopbackPorts = [] }) {
    this.db = db;
    this.vault = vault;
    this.extensionManager = extensionManager;
    this.profileDir = profileDir;
    this.workspaceBase = workspaceBase;
    this.blockedLoopbackPorts = Array.isArray(blockedLoopbackPorts) ? blockedLoopbackPorts.slice() : [];
    this.chatSkillWriteGrants = new Map();
  }
  resolveEffectivePermissionMode(chatId = null) {
    if (chatId) {
      const ov = this.db.getChat?.(chatId)?.permission_mode_override;
      if (ov === 'strict' || ov === 'standard' || ov === 'workspace_yolo' || ov === 'host_yolo') return ov;
    }
    return this.db.getSettings?.()?.default_permission_mode || 'standard';
  }
  grantChatSkillWrites(chatId, skillId, manifestSha256) {
    if (!chatId || !skillId || !manifestSha256 || this.resolveEffectivePermissionMode(chatId) === 'strict') return false;
    this.chatSkillWriteGrants.set(`${chatId}::${skillId}`, { manifestSha256, grantedAt: nowIso() });
    return true;
  }
  hasChatSkillWriteGrant(chatId, skillId, manifestSha256) {
    if (!chatId || !skillId || !manifestSha256 || this.resolveEffectivePermissionMode(chatId) === 'strict') return false;
    const g = this.chatSkillWriteGrants.get(`${chatId}::${skillId}`), liveExt = this.extensionManager?.getExtension?.(skillId);
    if (!g || g.manifestSha256 !== manifestSha256 || (liveExt && liveExt.manifest_sha256 !== manifestSha256)) { this.chatSkillWriteGrants.delete(`${chatId}::${skillId}`); return false; }
    return true;
  }
  revokeChatSkillWriteGrants(chatId) {
    if (!chatId) return;
    for (const k of [...this.chatSkillWriteGrants.keys()]) if (k.startsWith(`${chatId}::`)) this.chatSkillWriteGrants.delete(k);
  }
  setBlockedLoopbackPorts(ports = []) {
    this.blockedLoopbackPorts = Array.isArray(ports)
      ? ports.map((p) => Math.floor(Number(p))).filter((p) => Number.isInteger(p) && p > 0 && p <= 65535)
      : [];
  }
  #isPlanGenerationStale(plan) {
    const chat = this.db.getChat(plan.chat_id);
    if (!chat) return true;
    if (Number(chat.lifecycle_generation || 1) !== Number(plan.lifecycle_generation || 1)) return true;
    const turn = this.db.getTurn(plan.turn_id);
    if (!turn || TERMINAL_TURN_STATUSES.has(turn.status)) return true;
    return false;
  }
  getActiveWorkspaceGrant({ ownerId, chatId, workspaceRoot }) {
    if (!workspaceRoot) return null;
    const row = this.db.db
      .prepare(
        `SELECT * FROM workspace_grants
         WHERE chat_id = ? AND owner_id = ? AND revoked_at IS NULL`,
      )
      .get(chatId, ownerId);
    if (!row) return null;
    if (Date.now() > Date.parse(row.expires_at)) return null;
    let canonicalCurrent;
    try {
      canonicalCurrent = resolveWorkspaceRoot(workspaceRoot, { createIfMissing: false });
    } catch {
      return null;
    }
    if (row.workspace_root !== canonicalCurrent) return null;
    const allowedActions = JSON.parse(row.allowed_actions_json);
    const explicitMode = typeof row.grant_mode === 'string' && row.grant_mode ? row.grant_mode : null;
    const isYolo = explicitMode
      ? explicitMode === 'workspace_yolo'
      : Array.isArray(allowedActions) && allowedActions.includes('fs_overwrite');
    return {
      chat_id: row.chat_id,
      owner_id: row.owner_id,
      workspace_root: row.workspace_root,
      mode: explicitMode || (isYolo ? 'workspace_yolo' : 'trust_workspace'),
      allow_vault_delete: Array.isArray(allowedActions) && allowedActions.includes('fs_delete'),
      allowed_actions: allowedActions,
      granted_at: row.granted_at,
      expires_at: row.expires_at,
    };
  }
  getEffectiveWorkspaceGrant({ ownerId, chatId, workspaceRoot }) {
    const globalMode = this.resolveEffectivePermissionMode(chatId);
    if (globalMode === 'strict') {
      return null;
    }
    const chatGrant = this.getActiveWorkspaceGrant({ ownerId, chatId, workspaceRoot });
    if (globalMode === 'standard') {
      if (chatGrant) return chatGrant;
      if (this.workspaceBase && workspaceRoot && workspaceRoot !== '(no_workspace)') {
        const chatRow = chatId ? this.db.getChat(chatId) : null;
        if (!chatRow?.scratchpad_auto_revoked && isManagedScratchWorkspace(workspaceRoot, this.workspaceBase)) {
          let canonicalCurrent = null;
          try {
            canonicalCurrent = fs.existsSync(workspaceRoot)
              ? resolveWorkspaceRoot(workspaceRoot, { createIfMissing: false })
              : resolveWorkspaceBindingPath(workspaceRoot);
          } catch {
            canonicalCurrent = null;
          }
          if (canonicalCurrent && isManagedScratchWorkspace(canonicalCurrent, this.workspaceBase)) {
            return {
              chat_id: chatId,
              owner_id: ownerId,
              workspace_root: canonicalCurrent,
              scope: 'isolated_scratchpad',
              mode: 'trust_workspace',
              scratchpad_auto: true,
              allow_vault_delete: false,
              allowed_actions: [...WORKSPACE_YOLO_ACTIONS],
              granted_at: null,
              expires_at: null,
            };
          }
        }
      }
      return null;
    }
    if (!workspaceRoot || workspaceRoot === '(no_workspace)' || !fs.existsSync(workspaceRoot)) {
      return chatGrant;
    }
    let canonicalCurrent;
    try {
      canonicalCurrent = resolveWorkspaceRoot(workspaceRoot, { createIfMissing: false });
    } catch {
      return chatGrant;
    }
    const isGlobalYolo = globalMode === 'workspace_yolo' || globalMode === 'host_yolo';
    const globalActions =
      isGlobalYolo ? WORKSPACE_YOLO_VAULT_DELETE_ACTIONS : WORKSPACE_GRANT_ACTIONS;
    if (chatGrant) {
      const merged = [...new Set([...(chatGrant.allowed_actions || []), ...globalActions])];
      return {
        ...chatGrant,
        scope: 'global_and_chat',
        mode:
          globalMode === 'host_yolo'
            ? 'host_yolo'
            : isGlobalYolo || chatGrant.mode === 'workspace_yolo'
              ? 'workspace_yolo'
              : 'workspace_auto',
        allow_vault_delete: merged.includes('fs_delete'),
        allowed_actions: merged,
      };
    }
    return {
      chat_id: chatId,
      owner_id: ownerId,
      workspace_root: canonicalCurrent,
      scope: 'global_setting',
      mode: globalMode,
      allow_vault_delete: isGlobalYolo,
      allowed_actions: [...globalActions],
      granted_at: null,
      expires_at: null,
    };
  }
  grantChatWorkspace({
    ownerId,
    chatId,
    workspaceRoot,
    mode = 'trust_workspace',
    allowVaultDelete = false,
    includeOverwrite = false,
    includeSandboxShell = false,
    ttlMs = DEFAULT_GRANT_TTL_MS,
  }) {
    const canonicalRoot = resolveWorkspaceRoot(workspaceRoot, { createIfMissing: false });
    const prevActive = this.getActiveWorkspaceGrant({ ownerId, chatId, workspaceRoot: canonicalRoot });
    const keepSandboxShell = Boolean(includeSandboxShell || prevActive?.allowed_actions?.includes('shell_sandbox'));
    const baseActions =
      mode === 'workspace_yolo'
        ? allowVaultDelete
          ? WORKSPACE_YOLO_VAULT_DELETE_ACTIONS
          : WORKSPACE_YOLO_ACTIONS
        : includeOverwrite
          ? WORKSPACE_YOLO_ACTIONS
          : WORKSPACE_GRANT_ACTIONS;
    const actions = keepSandboxShell && !baseActions.includes('shell_sandbox') ? [...baseActions, 'shell_sandbox'] : baseActions;
    const boundedTtl =
      typeof ttlMs === 'number' && Number.isFinite(ttlMs)
        ? Math.min(ttlMs, 24 * 60 * 60 * 1000)
        : DEFAULT_GRANT_TTL_MS;
    const grantedAt = nowIso();
    const expiresAt = new Date(Date.now() + boundedTtl).toISOString();
    this.db.db
      .prepare(
        `INSERT INTO workspace_grants (chat_id, owner_id, workspace_root, allowed_actions_json, grant_mode, granted_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(chat_id) DO UPDATE SET
           workspace_root = excluded.workspace_root,
           allowed_actions_json = excluded.allowed_actions_json,
           grant_mode = excluded.grant_mode,
           granted_at = excluded.granted_at,
           expires_at = excluded.expires_at,
           revoked_at = NULL`,
      )
      .run(chatId, ownerId, canonicalRoot, JSON.stringify(actions), mode, grantedAt, expiresAt);
    this.db.updateChat(chatId, { scratchpad_auto_revoked: false });
    return this.getActiveWorkspaceGrant({ ownerId, chatId, workspaceRoot: canonicalRoot });
  }
  revokeChatWorkspace(chatId, { markScratchpadRevoked = true } = {}) {
    const ts = nowIso();
    this.db.db.prepare('UPDATE workspace_grants SET revoked_at = ? WHERE chat_id = ?').run(ts, chatId);
    if (markScratchpadRevoked && chatId) {
      this.db.updateChat(chatId, { scratchpad_auto_revoked: true });
    }
    this.revokeChatShellGrants(chatId);
    this.revokeChatSkillWriteGrants(chatId);
  }
  grantChatShellScope({
    ownerId,
    chatId,
    executionScope,
    commandBin,
    ttlMs = DEFAULT_CHAT_SHELL_GRANT_TTL_MS,
  }) {
    if (!chatId || !executionScope || !commandBin) return null;
    const normBin = executionScope === 'workspace_sandbox' ? '*' : String(commandBin).trim().toLowerCase();
    if (executionScope === 'host_unconfined' && !SCOPED_CHAT_COMMAND_ALLOWLIST.has(normBin)) {
      return null;
    }
    const boundedTtl = Math.max(60_000, Math.min(Number(ttlMs) || DEFAULT_CHAT_SHELL_GRANT_TTL_MS, 60 * 60 * 1000));
    const grantedAt = nowIso();
    const expiresAt = new Date(Date.now() + boundedTtl).toISOString();
    const id = newId('shg');
    this.db.db
      .prepare(
        `UPDATE chat_shell_grants SET revoked_at = ?
         WHERE chat_id = ? AND owner_id = ? AND execution_scope = ? AND command_bin = ? AND revoked_at IS NULL`,
      )
      .run(grantedAt, chatId, ownerId, executionScope, normBin);
    this.db.db
      .prepare(
        `INSERT INTO chat_shell_grants (id, chat_id, owner_id, execution_scope, command_bin, granted_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(id, chatId, ownerId, executionScope, normBin, grantedAt, expiresAt);
    return this.getActiveChatShellGrant({ ownerId, chatId, executionScope, commandBin: normBin });
  }
  getActiveChatShellGrant({ ownerId, chatId, executionScope, commandBin }) {
    if (!chatId || !executionScope || !commandBin) return null;
    const normBin = executionScope === 'workspace_sandbox' ? '*' : String(commandBin).trim().toLowerCase();
    const row = this.db.db
      .prepare(
        `SELECT * FROM chat_shell_grants
         WHERE chat_id = ? AND owner_id = ? AND execution_scope = ? AND command_bin = ? AND revoked_at IS NULL
         ORDER BY granted_at DESC LIMIT 1`,
      )
      .get(chatId, ownerId, executionScope, normBin);
    if (!row) return null;
    if (Date.now() > Date.parse(row.expires_at)) return null;
    return row;
  }
  revokeChatShellGrants(chatId) {
    const ts = nowIso();
    this.db.db.prepare('UPDATE chat_shell_grants SET revoked_at = ? WHERE chat_id = ? AND revoked_at IS NULL').run(ts, chatId);
  }
  /**
   * Builds and persists an immutable OperationPlan after checking canonical
   * containment of EVERY operand BEFORE any preview, read, or mutation.
   */
  createOperationPlan({
    ownerId,
    chatId,
    turnId,
    callId,
    workspaceRoot,
    action,
    operands,
    expectedPreimage,
    proposedContentSha256 = null,
    proposedPayload,
    previewSummary,
    requiresExplicitApproval = false,
    toolRequestedExplicit = false,
    userRequestedExplicit = false,
    stickyExplicitInTurn = false,
    ttlMs = DEFAULT_PLAN_TTL_MS,
  }) {
    const isExtMcp = action === 'ext_mcp_call', isWorkspaceBind = action === 'workspace_bind', isSkillSave = action === 'skill_save', isSkillRun = action === 'ext_skill_run', isWebEgress = action === 'web_egress';
    const canonicalRoot = isExtMcp || isWorkspaceBind || isSkillSave || isSkillRun || isWebEgress
      ? resolveWorkspaceBindingPath(workspaceRoot)
      : resolveWorkspaceRoot(workspaceRoot, { createIfMissing: false });
    const globalMode = this.resolveEffectivePermissionMode(chatId);
    const activeGrant =
      canonicalRoot !== '(no_workspace)' && fs.existsSync(canonicalRoot)
        ? this.getEffectiveWorkspaceGrant({ ownerId, chatId, workspaceRoot: canonicalRoot })
        : null;
    const explicitReasons = [];
    const touchesGitHooksOrShellStartup = Boolean(
      action === 'shell_run' && commandTouchesGitHooksOrShellStartup(String(proposedPayload?.command || '')),
    );
    const payloadExplicitShell = Boolean(
      action === 'shell_run' &&
        (touchesGitHooksOrShellStartup ||
          (proposedPayload?.touches_protected_git_or_shell_config && globalMode !== 'host_yolo')),
    );
    if (requiresExplicitApproval || payloadExplicitShell) explicitReasons.push('action_or_caller_policy');
    if (parseExplicitApprovalFlag(toolRequestedExplicit)) explicitReasons.push('tool_arg_require_approval');
    if (userRequestedExplicit) explicitReasons.push('user_text_explicit_approval');
    if (stickyExplicitInTurn) explicitReasons.push('sticky_explicit_approval_in_turn');
    const isUnconfinedShell =
      action === 'shell_run' && proposedPayload?.execution_scope === 'host_unconfined';
    const isSandboxShell =
      action === 'shell_run' && proposedPayload?.execution_scope === 'workspace_sandbox';
    const hardExplicitOverride = Boolean(
      globalMode === 'strict' ||
        payloadExplicitShell ||
        parseExplicitApprovalFlag(toolRequestedExplicit) ||
        userRequestedExplicit ||
        stickyExplicitInTurn,
    );
    const grantEligiblePayload = action === 'shell_run' && !hardExplicitOverride && isPayloadEligibleForScopedShellGrant(proposedPayload);
    const scopedGrantCmd = grantEligiblePayload ? extractScopedGrantExecutable(proposedPayload?.command) : null;
    const activeShellGrant = grantEligiblePayload
      ? isUnconfinedShell && scopedGrantCmd
        ? this.getActiveChatShellGrant({
            ownerId,
            chatId,
            executionScope: 'host_unconfined',
            commandBin: scopedGrantCmd,
          })
        : isSandboxShell
          ? this.getActiveChatShellGrant({
              ownerId,
              chatId,
              executionScope: 'workspace_sandbox',
              commandBin: '*',
            })
          : null
      : null;
    const finalProposedPayload =
      action === 'shell_run' && proposedPayload && typeof proposedPayload === 'object'
        ? {
            ...proposedPayload,
            ...(isUnconfinedShell && scopedGrantCmd ? { scoped_grant_command: scopedGrantCmd } : {}),
            ...(isSandboxShell && !hardExplicitOverride ? { scoped_grant_sandbox_eligible: true } : {}),
          }
        : proposedPayload;
    if (isUnconfinedShell) explicitReasons.push('unconfined_host_scope_requires_distinct_approval');
    if (isWorkspaceBind) explicitReasons.push('folder_access_bind_requires_explicit_approval');
    if (isSkillSave) explicitReasons.push('skill_save_requires_explicit_approval');
    if (isSkillRun) explicitReasons.push('skill_run_requires_explicit_approval');
    if (isWebEgress) explicitReasons.push('web_egress_requires_explicit_approval');
    const effectiveRequiresExplicit = explicitReasons.length > 0;
    const eligibleForWorkspaceGrant =
      globalMode !== 'strict' && (WORKSPACE_GRANT_ACTIONS.includes(action) || action === 'fs_overwrite') && !effectiveRequiresExplicit;
    const hasSkillConflicts =
      isSkillSave &&
      Array.isArray(finalProposedPayload?.conflicting_skills) &&
      finalProposedPayload.conflicting_skills.some((c) => c.is_older);
    const supportedChoices = isUnconfinedShell
      ? ['allow_unconfined_once', 'deny']
      : hasSkillConflicts
        ? ['allow_once', 'allow_keep_both', 'deny']
        : eligibleForWorkspaceGrant && !(activeGrant && activeGrant.allowed_actions?.includes(action))
          ? ['allow_once', 'allow_workspace', 'deny']
          : ['allow_once', 'deny'];
    const chatRow = this.db.getChat(chatId);
    const turnRow = this.db.getTurn(turnId);
    const lifecycleGeneration = Number(turnRow?.lifecycle_generation ?? chatRow?.lifecycle_generation ?? 1);
    const autoAllowedByGrant = Boolean(
      !effectiveRequiresExplicit &&
        activeGrant &&
        activeGrant.workspace_root === canonicalRoot &&
        Array.isArray(activeGrant.allowed_actions) &&
        activeGrant.allowed_actions.includes(action),
    );
    const scratchpadAutoShell = Boolean(
      isSandboxShell &&
        globalMode !== 'strict' &&
        !hardExplicitOverride &&
        !proposedPayload?.cwd_outside_workspace &&
        !proposedPayload?.allow_network &&
        !(Array.isArray(proposedPayload?.warnings) && proposedPayload.warnings.length > 0) &&
        this.workspaceBase &&
        !chatRow?.scratchpad_auto_revoked &&
        isManagedScratchWorkspace(canonicalRoot, this.workspaceBase),
    );
    const isScratchRoot = Boolean(this.workspaceBase && isManagedScratchWorkspace(canonicalRoot, this.workspaceBase));
    const hasYoloGrant = activeGrant?.mode === 'workspace_yolo' || activeGrant?.mode === 'host_yolo';
    const yoloGrantActive = Boolean(
      hasYoloGrant && (!isScratchRoot || !chatRow?.scratchpad_auto_revoked || activeGrant?.scope !== 'global_setting'),
    );
    const yoloSandboxAutoShell = Boolean(
      isSandboxShell &&
        !hardExplicitOverride &&
        !proposedPayload?.cwd_outside_workspace &&
        !proposedPayload?.allow_network &&
        !(Array.isArray(proposedPayload?.warnings) && proposedPayload.warnings.length > 0) &&
        yoloGrantActive,
    );
    const yoloReadonlyHostDiagAutoShell = Boolean(
      (isUnconfinedShell || isSandboxShell) &&
        !hardExplicitOverride && !proposedPayload?.cwd_outside_workspace && !proposedPayload?.allow_network &&
        !proposedPayload?.has_destructive_pattern && proposedPayload?.is_readonly_host_diagnostic === true &&
        (yoloGrantActive || globalMode === 'workspace_yolo' || globalMode === 'host_yolo'),
    );
    const fullHostYoloAutoShell = Boolean(
      (isUnconfinedShell || isSandboxShell) && !hardExplicitOverride &&
        (!proposedPayload?.has_destructive_pattern || isWorkspaceScopedCleanupNoSudo(proposedPayload)) &&
        (globalMode === 'host_yolo' || activeGrant?.mode === 'host_yolo'),
    );
    const boundFolderSandboxAutoShell = Boolean(
      isSandboxShell &&
        globalMode !== 'strict' &&
        !hardExplicitOverride &&
        !proposedPayload?.touches_protected_git_or_shell_config &&
        !proposedPayload?.cwd_outside_workspace &&
        !proposedPayload?.allow_network &&
        !(Array.isArray(proposedPayload?.warnings) && proposedPayload.warnings.length > 0) &&
        activeGrant &&
        activeGrant.workspace_root === canonicalRoot &&
        Array.isArray(activeGrant.allowed_actions) &&
        activeGrant.allowed_actions.includes('shell_sandbox'),
    );
    const readonlyGitAutoShell = Boolean(
      (isSandboxShell || isUnconfinedShell) &&
        globalMode !== 'strict' &&
        !hardExplicitOverride &&
        !proposedPayload?.cwd_outside_workspace &&
        !proposedPayload?.allow_network &&
        !proposedPayload?.has_destructive_pattern &&
        proposedPayload?.is_readonly_local_git === true,
    );
    const autoAllowedByShellGrant = Boolean((activeShellGrant || scratchpadAutoShell || boundFolderSandboxAutoShell || yoloSandboxAutoShell || yoloReadonlyHostDiagAutoShell || fullHostYoloAutoShell || readonlyGitAutoShell) && !hardExplicitOverride);
    const planDigest = computePlanDigest({
      owner_id: ownerId,
      chat_id: chatId,
      workspace_root: canonicalRoot,
      turn_id: turnId,
      lifecycle_generation: lifecycleGeneration,
      action,
      operands,
      expected_preimage: expectedPreimage,
      proposed_content_sha256: proposedContentSha256,
      requires_explicit_approval: effectiveRequiresExplicit,
    });
    const id = newId('plan');
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    this.db.db
      .prepare(
        `INSERT INTO operation_plans (
          id, owner_id, chat_id, turn_id, call_id, workspace_root, action,
          operands_json, expected_preimage_json, proposed_content_sha256,
          proposed_payload_json, preview_summary, requires_explicit_approval,
          supported_choices_json, plan_digest, lifecycle_generation, status, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        id,
        ownerId,
        chatId,
        turnId,
        callId,
        canonicalRoot,
        action,
        JSON.stringify(operands),
        JSON.stringify(expectedPreimage),
        proposedContentSha256,
        JSON.stringify(finalProposedPayload),
        previewSummary,
        effectiveRequiresExplicit ? 1 : 0,
        JSON.stringify(supportedChoices),
        planDigest,
        lifecycleGeneration,
        expiresAt,
        createdAt,
      );
    this.db.recordLifecycleEvent({
      chatId,
      turnId,
      planId: id,
      eventType: autoAllowedByGrant || autoAllowedByShellGrant ? 'plan_auto_authorized' : 'approval_proposed',
      lifecycleGeneration,
      details: {
        action,
        targets: Array.isArray(operands) ? operands.map((o) => o.relative_path).filter(Boolean) : [],
        requires_explicit_approval: effectiveRequiresExplicit,
        ...(explicitReasons.length > 0 ? { explicit_approval_reasons: explicitReasons } : {}),
        ...(autoAllowedByGrant && activeGrant ? { standing_grant_mode: activeGrant.mode } : {}),
        ...(autoAllowedByShellGrant && activeShellGrant
          ? { standing_shell_grant_bin: activeShellGrant.command_bin, standing_shell_grant_scope: activeShellGrant.execution_scope }
          : {}),
        supported_choices: supportedChoices,
      },
    });
    return {
      plan: this.getPlan(id),
      autoAllowedByGrant,
      autoAllowedByShellGrant,
    };
  }
  getPlan(planId) {
    const r = this.db.db.prepare('SELECT * FROM operation_plans WHERE id = ?').get(planId);
    return r ? this.#hydratePlan(r) : null;
  }
  listPendingPlansForChat(chatId) {
    const rows = this.db.db
      .prepare(
        `SELECT * FROM operation_plans
         WHERE chat_id = ? AND status IN ('pending', 'executing')
         ORDER BY created_at ASC`,
      )
      .all(chatId);
    return rows.map((r) => this.#hydratePlan(r));
  }
  listExecutingPlansForChat(chatId) {
    const rows = this.db.db
      .prepare(
        `SELECT * FROM operation_plans
         WHERE chat_id = ? AND status = 'executing'
         ORDER BY created_at ASC`,
      )
      .all(chatId);
    return rows.map((r) => this.#hydratePlan(r));
  }
  listPlansForTurn(turnId) {
    const rows = this.db.db
      .prepare('SELECT * FROM operation_plans WHERE turn_id = ? ORDER BY created_at ASC')
      .all(turnId);
    return rows.map((r) => this.#hydratePlan(r));
  }
  listPlansForChat(chatId) {
    const rows = this.db.db
      .prepare('SELECT * FROM operation_plans WHERE chat_id = ? ORDER BY created_at ASC')
      .all(chatId);
    return rows.map((r) => this.#hydratePlan(r));
  }
  /**
   * Atomically revokes all uncommitted 'pending' plans for a chat (or specific turn),
   * increments chat.lifecycle_generation to invalidate any stale in-flight approval attempt,
   * updates matching waiting_approval tool_calls to cancelled, and returns both revoked IDs
   * and any already-'executing' in-flight plans truthfully.
   */
  revokePendingPlansForChat({ chatId, turnId = null, reason = 'cancelled_by_user', bumpGeneration = true }) {
    const ts = nowIso();
    let revokedPlans = [];
    let inFlightPlans = [];
    let nextGeneration = null;
    this.db.db.exec('BEGIN IMMEDIATE');
    try {
      if (bumpGeneration) {
        this.db.db
          .prepare('UPDATE chats SET lifecycle_generation = COALESCE(lifecycle_generation, 1) + 1, updated_at = ? WHERE id = ?')
          .run(ts, chatId);
      }
      const genRow = this.db.db.prepare('SELECT lifecycle_generation FROM chats WHERE id = ?').get(chatId);
      nextGeneration = Number(genRow?.lifecycle_generation || 1);
      const pendingRows = turnId
        ? this.db.db
            .prepare("SELECT * FROM operation_plans WHERE chat_id = ? AND turn_id = ? AND status = 'pending'")
            .all(chatId, turnId)
        : this.db.db
            .prepare("SELECT * FROM operation_plans WHERE chat_id = ? AND status = 'pending'")
            .all(chatId);
      const execRows = turnId
        ? this.db.db
            .prepare("SELECT * FROM operation_plans WHERE chat_id = ? AND turn_id = ? AND status = 'executing'")
            .all(chatId, turnId)
        : this.db.db
            .prepare("SELECT * FROM operation_plans WHERE chat_id = ? AND status = 'executing'")
            .all(chatId);
      for (const r of pendingRows) {
        const plan = this.#hydratePlan(r);
        const targetPaths = Array.isArray(plan.operands) ? plan.operands.map((o) => o.relative_path).filter(Boolean) : [];
        const isPolicyRevoke = ['tools_disabled', 'workspace_root_changed', 'extension_disabled_or_revoked', 'extension_permission_stale'].includes(reason);
        const permDecision =
          plan.action === 'ext_mcp_call' && isPolicyRevoke ? 'denied_extension_policy' : 'cancelled_by_user';
        const cancelResult = {
          ok: false,
          cancelled_by_user: !isPolicyRevoke,
          permission_decision: permDecision,
          file_modified: false,
          command_executed: false,
          ...buildExtPlanProvenance(plan),
          plan_id: plan.id,
          action: plan.action,
          target_paths: targetPaths,
          error_code: reason,
          reason,
          message: isPolicyRevoke
            ? `Pending operation invalidated (${reason}) before execution. Nothing was executed.`
            : 'Pending operation cancelled before execution. Nothing was modified.',
        };
        const upd = this.db.db
          .prepare(
            `UPDATE operation_plans
             SET status = 'cancelled',
                 decision_at = COALESCE(decision_at, ?),
                 result_json = COALESCE(result_json, ?)
             WHERE id = ? AND status = 'pending'`,
          )
          .run(ts, JSON.stringify(cancelResult), plan.id);
        if (upd.changes > 0) {
          this.db.db
            .prepare(
              `UPDATE tool_calls
               SET status = 'cancelled',
                   permission_decision = ?,
                   error_code = ?,
                   observation_json = ?
               WHERE id = ? AND status = 'waiting_approval'`,
            )
            .run(permDecision, reason, JSON.stringify(cancelResult), plan.call_id);
          revokedPlans.push(this.getPlan(plan.id));
        }
      }
      inFlightPlans = execRows.map((r) => this.#hydratePlan(r));
      this.db.db.exec('COMMIT');
    } catch (err) {
      this.db.db.exec('ROLLBACK');
      throw err;
    }
    for (const rp of revokedPlans) {
      this.db.recordLifecycleEvent({
        chatId,
        turnId: rp.turn_id,
        planId: rp.id,
        eventType: 'approval_revoked',
        lifecycleGeneration: nextGeneration,
        details: {
          reason,
          action: rp.action,
          targets: (rp.operands || []).map((o) => o.relative_path).filter(Boolean),
          file_modified: false,
        },
      });
    }
    return {
      revoked_plans: revokedPlans,
      revoked_plan_ids: revokedPlans.map((p) => p.id),
      in_flight_plans: inFlightPlans,
      in_flight_plan_ids: inFlightPlans.map((p) => p.id),
      lifecycle_generation: nextGeneration,
    };
  }
  /**
   * Atomically invalidates all pending `ext_mcp_call` plans across chats when an
   * extension is disabled/deleted, a tool authorization is revoked, or manifest/schema
   * digests drift after re-discovery. Preserves full extension provenance and records
   * `denied_extension_policy` (never `approved_allow_once`).
   */
  revokePendingExtensionPlans({
    extId,
    canonicalToolNames = null,
    staleOnly = false,
    reason = 'extension_disabled_or_revoked',
  }) {
    const ts = nowIso();
    const targetTools = Array.isArray(canonicalToolNames) ? new Set(canonicalToolNames) : null;
    const revokedPlans = [];
    const touchedChatIds = new Set();
    this.db.db.exec('BEGIN IMMEDIATE');
    try {
      const pendingRows = this.db.db
        .prepare("SELECT * FROM operation_plans WHERE action = 'ext_mcp_call' AND status = 'pending'")
        .all();
      for (const r of pendingRows) {
        const plan = this.#hydratePlan(r);
        const payload = plan.proposed_payload || {};
        if (payload.extension_id !== extId) continue;
        if (targetTools && !targetTools.has(payload.canonical_tool_name)) continue;
        if (staleOnly && this.extensionManager) {
          try {
            this.extensionManager.assertMcpCallAuthorized({
              extId: payload.extension_id,
              canonicalToolName: payload.canonical_tool_name,
              expectedToolDigest: payload.tool_digest,
              expectedManifestSha256: payload.manifest_sha256,
            });
            continue; // Still valid and non-stale
          } catch {
          }
        }
        const revokeResult = {
          ok: false,
          cancelled_by_user: false,
          permission_decision: 'denied_extension_policy',
          file_modified: false,
          ...buildExtPlanProvenance(plan),
          plan_id: plan.id,
          action: plan.action,
          error_code: reason,
          reason,
          error:
            reason === 'extension_permission_stale'
              ? `Pending extension call invalidated because extension "${extId}" manifest or schema changed.`
              : `Pending extension call invalidated because extension "${extId}" or tool authorization was revoked.`,
        };
        const upd = this.db.db
          .prepare(
            `UPDATE operation_plans
             SET status = 'cancelled',
                 decision_at = COALESCE(decision_at, ?),
                 result_json = COALESCE(result_json, ?)
             WHERE id = ? AND status = 'pending'`,
          )
          .run(ts, JSON.stringify(revokeResult), plan.id);
        if (upd.changes > 0) {
          this.db.db
            .prepare(
              `UPDATE tool_calls
               SET status = 'cancelled',
                   permission_decision = 'denied_extension_policy',
                   error_code = ?,
                   observation_json = ?
               WHERE id = ? AND status = 'waiting_approval'`,
            )
            .run(reason, JSON.stringify(revokeResult), plan.call_id);
          touchedChatIds.add(plan.chat_id);
          revokedPlans.push(this.getPlan(plan.id));
        }
      }
      for (const cid of touchedChatIds) {
        this.db.db
          .prepare('UPDATE chats SET lifecycle_generation = COALESCE(lifecycle_generation, 1) + 1, updated_at = ? WHERE id = ?')
          .run(ts, cid);
      }
      this.db.db.exec('COMMIT');
    } catch (err) {
      this.db.db.exec('ROLLBACK');
      throw err;
    }
    for (const rp of revokedPlans) {
      this.db.recordLifecycleEvent({
        chatId: rp.chat_id,
        turnId: rp.turn_id,
        planId: rp.id,
        eventType: 'approval_revoked',
        lifecycleGeneration: this.db.getChatLifecycleGeneration(rp.chat_id),
        details: {
          reason,
          action: rp.action,
          ...buildExtPlanProvenance(rp),
          file_modified: false,
        },
      });
    }
    return {
      revoked_plans: revokedPlans,
      revoked_plan_ids: revokedPlans.map((p) => p.id),
    };
  }
  cancelPendingPlansForTurn(turnId, { reason = 'cancelled_by_user', bumpGeneration = false } = {}) {
    const turn = this.db.getTurn(turnId);
    if (!turn) return { revoked_plans: [], revoked_plan_ids: [], in_flight_plans: [], in_flight_plan_ids: [] };
    return this.revokePendingPlansForChat({
      chatId: turn.chat_id,
      turnId,
      reason,
      bumpGeneration,
    });
  }
  /**
   * Atomically validates and claims a pending plan inside SQLite BEGIN IMMEDIATE:
   * - Serializes strictly against concurrent cancellation and duplicate approval requests.
   * - Enforces exact (planId, chatId, ownerId, workspaceRoot, turn status, lifecycle_generation, digest, TTL).
   * - Transitions 'pending' -> 'denied' (on deny) or 'pending' -> 'executing' (on allow_*).
   */
  #claimPlanAtomically({ ownerId, chatId, planId, decision, denySource = 'user' }) {
    if (!['allow_once', 'allow_unconfined_once', 'allow_workspace', 'allow_keep_both', 'deny'].includes(decision)) {
      throw new WorkspaceError('invalid_decision', `Unsupported decision: ${decision}`);
    }
    const decisionAt = nowIso();
    let outcome = null;
    let rejectionEvent = null;
    let inTxn = false;
    this.db.db.exec('BEGIN IMMEDIATE');
    inTxn = true;
    try {
      const row = this.db.db
        .prepare('SELECT * FROM operation_plans WHERE id = ? AND chat_id = ? AND owner_id = ?')
        .get(planId, chatId, ownerId);
      if (!row) {
        this.db.db.exec('COMMIT');
        inTxn = false;
        throw new WorkspaceError('plan_not_found', 'Pending approval plan not found for this chat.');
      }
      const hydrated = this.#hydratePlan(row);
      if (hydrated.status === 'committed') {
        this.db.db.exec('COMMIT');
        inTxn = false;
        return {
          kind: 'idempotent_replay',
          plan: hydrated,
        };
      }
      if (hydrated.status === 'executing') {
        rejectionEvent = {
          chatId,
          turnId: hydrated.turn_id,
          planId: hydrated.id,
          eventType: 'approval_rejected_stale',
          details: { reason: 'plan_already_executing', decision },
        };
        this.db.db.exec('COMMIT');
        inTxn = false;
        this.db.recordLifecycleEvent(rejectionEvent);
        throw new WorkspaceError(
          'plan_already_executing',
          `Approval plan ${planId} is already executing and cannot be dispatched twice.`,
        );
      }
      if (hydrated.status !== 'pending') {
        rejectionEvent = {
          chatId,
          turnId: hydrated.turn_id,
          planId: hydrated.id,
          eventType: 'approval_rejected_stale',
          details: { reason: 'plan_already_closed', current_status: hydrated.status, decision },
        };
        this.db.db.exec('COMMIT');
        inTxn = false;
        this.db.recordLifecycleEvent(rejectionEvent);
        throw new WorkspaceError(
          'plan_already_closed',
          `Approval plan ${planId} is already ${hydrated.status} and cannot be resumed.`,
        );
      }
      if (Date.now() > Date.parse(hydrated.expires_at)) {
        this.db.db.prepare("UPDATE operation_plans SET status = 'expired', decision_at = ? WHERE id = ? AND status = 'pending'").run(decisionAt, planId);
        this.db.db.prepare("UPDATE turns SET status = 'failed', error_code = 'plan_expired', error_message = COALESCE(error_message, 'Approval plan expired before confirmation.'), completed_at = COALESCE(completed_at, ?) WHERE id = ? AND status = 'waiting_approval'").run(decisionAt, hydrated.turn_id);
        this.db.db.exec('COMMIT');
        inTxn = false;
        this.db.recordLifecycleEvent({ chatId, turnId: hydrated.turn_id, planId: hydrated.id, eventType: 'approval_rejected_stale', details: { reason: 'plan_expired', decision } });
        throw new WorkspaceError('plan_expired', 'Approval plan expired before confirmation.');
      }
      const chat = this.db.getChat(chatId);
      const turn = this.db.getTurn(hydrated.turn_id);
      if (!chat || !turn || turn.chat_id !== chatId) {
        this.db.db
          .prepare("UPDATE operation_plans SET status = 'cancelled', decision_at = ? WHERE id = ? AND status = 'pending'")
          .run(decisionAt, planId);
        this.db.db.exec('COMMIT');
        inTxn = false;
        throw new WorkspaceError('turn_cancelled', 'Owner turn is no longer active; pending operation invalidated.');
      }
      if (
        TERMINAL_TURN_STATUSES.has(turn.status) ||
        Number(chat.lifecycle_generation || 1) !== Number(hydrated.lifecycle_generation || 1)
      ) {
        const staleRes = {
          ok: false,
          cancelled_by_user: turn.status === 'cancelled',
          file_modified: false,
          error_code: 'turn_cancelled',
          message: `Approval invalidated because owner turn is ${turn.status} or superseded by a newer lifecycle generation.`,
        };
        this.db.db
          .prepare(
            "UPDATE operation_plans SET status = 'cancelled', decision_at = COALESCE(decision_at, ?), result_json = COALESCE(result_json, ?) WHERE id = ? AND status = 'pending'",
          )
          .run(decisionAt, JSON.stringify(staleRes), planId);
        this.db.db.exec('COMMIT');
        inTxn = false;
        this.db.recordLifecycleEvent({
          chatId,
          turnId: hydrated.turn_id,
          planId: hydrated.id,
          eventType: 'approval_rejected_stale',
          details: {
            reason: 'stale_generation_or_terminal_turn',
            turn_status: turn.status,
            plan_generation: hydrated.lifecycle_generation,
            chat_generation: chat.lifecycle_generation,
            decision,
          },
        });
        throw new WorkspaceError('turn_cancelled', 'Turn was cancelled or superseded; pending operation cannot resume.');
      }
      if (decision === 'deny') {
        const isPolicyAutoDeny = denySource === 'non_interactive_policy';
        const permDec = isPolicyAutoDeny ? 'denied_non_interactive_policy' : 'denied_by_user';
        const denyBase = isPolicyAutoDeny
          ? { ok: false, denied_by_user: false, auto_denied_non_interactive: true, denial_terminal: true, permission_decision: permDec }
          : { ok: false, denied_by_user: true, denial_terminal: true, permission_decision: permDec };
        const policyTail = 'Auto-denied by non-interactive CLI policy (!stdin.isTTY) — no interactive user prompt was shown and nothing was executed. This denial is final for this plan — state clearly that non-interactive CLI governance blocked execution without user confirmation (suggest interactive TTY mode, --yolo for workspace edits, or --full-yolo when unconfined host execution is intended).';
        const isRestore = hydrated.action === 'fs_restore';
        const isShell = hydrated.action === 'shell_run';
        const isExtMcp = hydrated.action === 'ext_mcp_call';
        const isWorkspaceBind = hydrated.action === 'workspace_bind';
        const isSkillSave = hydrated.action === 'skill_save';
        const denyResult = isExtMcp
          ? {
              ...denyBase,
              extension_executed: false,
              file_modified: false,
              extension_id: hydrated.proposed_payload?.extension_id || null,
              extension_version: hydrated.proposed_payload?.extension_version || null,
              manifest_sha256: hydrated.proposed_payload?.manifest_sha256 || null,
              tool_digest: hydrated.proposed_payload?.tool_digest || null,
              canonical_tool_name: hydrated.proposed_payload?.canonical_tool_name || null,
              server_tool_name: hydrated.proposed_payload?.server_tool_name || null,
              message: isPolicyAutoDeny
                ? policyTail
                : 'Extension tool call denied by user. Nothing was executed. This denial is final for this plan — acknowledge the denial clearly and do not ask the user to approve it again.',
            }
          : isSkillSave
            ? {
                ...denyBase,
                skill_saved: false,
                file_modified: false,
                extension_id: hydrated.proposed_payload?.id || null,
                message: isPolicyAutoDeny
                  ? policyTail
                  : 'Skill save denied by user. No skill files or registry entries were changed. This denial is final for this plan — acknowledge the denial clearly and do not ask the user to approve it again.',
              }
          : isWorkspaceBind
            ? {
                ...denyBase,
                workspace_bound: false,
                file_modified: false,
                target_path: hydrated.proposed_payload?.target_path || null,
                message: isPolicyAutoDeny
                  ? policyTail
                  : 'Folder access denied by user. No files were read or modified and the chat workspace was not changed. This denial is final for this plan — acknowledge the denial clearly and do not ask the user to approve it again.',
              }
          : isShell
            ? {
                ...denyBase,
                command_executed: false,
                file_modified: false,
                message: isPolicyAutoDeny
                  ? policyTail
                  : 'Command denied by user. Nothing was executed. This denial is final for this plan — acknowledge the denial clearly and do not ask the user to approve it again.',
              }
            : {
                ...denyBase,
                file_modified: false,
                ...(isRestore
                  ? {
                      vault_entry_preserved: true,
                      permanently_deleted: false,
                      deletion_id: hydrated.proposed_payload?.deletion_id || null,
                      relative_path: hydrated.proposed_payload?.relative_path || null,
                      message: isPolicyAutoDeny
                        ? policyTail
                        : 'Restore denied by user. No files were modified; the archived deletion record remains preserved in the recovery vault. This denial is final for this plan — acknowledge the denial clearly and do not ask the user to approve it again.',
                    }
                  : {
                      message: isPolicyAutoDeny
                        ? policyTail
                        : 'Operation denied by user. No files were modified. This denial is final for this plan — acknowledge the denial clearly and do not ask the user to approve it again.',
                    }),
              };
        const upd = this.db.db
          .prepare(
            "UPDATE operation_plans SET status = 'denied', decision_at = ?, result_json = ? WHERE id = ? AND status = 'pending'",
          )
          .run(decisionAt, JSON.stringify(denyResult), planId);
        if (upd.changes !== 1) {
          this.db.db.exec('ROLLBACK');
          inTxn = false;
          throw new WorkspaceError('plan_already_closed', `Approval plan ${planId} changed state before denial could apply.`);
        }
        const denied = this.getPlan(planId);
        this.db.db.exec('COMMIT');
        inTxn = false;
        this.db.recordLifecycleEvent({
          chatId,
          turnId: denied.turn_id,
          planId: denied.id,
          eventType: 'approval_denied',
          lifecycleGeneration: denied.lifecycle_generation,
          details: { action: denied.action, file_modified: false, deny_source: isPolicyAutoDeny ? 'non_interactive_policy' : 'user' },
        });
        return { kind: 'denied', plan: denied };
      }
      const isUnconfinedShellPlan =
        hydrated.action === 'shell_run' && hydrated.proposed_payload?.execution_scope === 'host_unconfined';
      if (isUnconfinedShellPlan && (decision === 'allow_once' || decision === 'allow_workspace')) {
        this.db.db.exec('COMMIT');
        inTxn = false;
        const scopeErr = new WorkspaceError(
          'unconfined_approval_required',
          'Workspace write isolation is unavailable for this command (execution_scope=host_unconfined). Generic "allow_once" is refused so workspace-restricted intent is never silently weakened; submit distinct affirmative decision "allow_unconfined_once" or "deny".',
        );
        scopeErr.statusCode = 409;
        throw scopeErr;
      }
      if (!hydrated.supported_choices.includes(decision)) {
        this.db.db.exec('COMMIT');
        inTxn = false;
        throw new WorkspaceError(
          'unsupported_decision_for_plan',
          `Decision "${decision}" is not supported for action "${hydrated.action}". Supported: ${hydrated.supported_choices.join(', ')}.`,
        );
      }
      if (chat.tools_enabled === false) {
        const disabledResult = {
          ok: false,
          permission_decision: hydrated.action === 'ext_mcp_call' ? 'denied_extension_policy' : 'failed_precondition',
          error_code: 'tools_disabled',
          error: 'Tools are disabled for this chat. Pending approval invalidated.',
          file_modified: false,
          ...buildExtPlanProvenance(hydrated),
        };
        this.db.db
          .prepare("UPDATE operation_plans SET status = 'failed', decision_at = ?, result_json = ? WHERE id = ? AND status = 'pending'")
          .run(decisionAt, JSON.stringify(disabledResult), planId);
        this.db.db.exec('COMMIT');
        inTxn = false;
        throw new WorkspaceError('tools_disabled', disabledResult.error);
      }
      if (['ext_mcp_call', 'workspace_bind', 'skill_save', 'ext_skill_run'].includes(hydrated.action)) {
        const currentBinding = resolveWorkspaceBindingPath(chat.workspace_root);
        if (currentBinding !== hydrated.workspace_root) {
          const driftResult = {
            ok: false,
            permission_decision: hydrated.action === 'ext_mcp_call' ? 'denied_extension_policy' : 'failed_precondition',
            error_code: 'workspace_drift',
            error: 'Chat workspace binding changed after preview. Approval invalidated; re-preview required.',
            file_modified: false,
            ...buildExtPlanProvenance(hydrated),
          };
          this.db.db
            .prepare("UPDATE operation_plans SET status = 'failed', decision_at = ?, result_json = ? WHERE id = ? AND status = 'pending'")
            .run(decisionAt, JSON.stringify(driftResult), planId);
          this.db.db.exec('COMMIT');
          inTxn = false;
          throw new WorkspaceError('workspace_drift', driftResult.error);
        }
      } else {
        if (!chat.workspace_root) {
          this.db.db
            .prepare("UPDATE operation_plans SET status = 'failed', decision_at = ?, result_json = ? WHERE id = ? AND status = 'pending'")
            .run(decisionAt, JSON.stringify({ ok: false, error: 'workspace_unbound', file_modified: false }), planId);
          this.db.db.exec('COMMIT');
          inTxn = false;
          throw new WorkspaceError('workspace_drift', 'Chat workspace root is no longer bound.');
        }
        const currentCanonicalRoot = resolveWorkspaceRoot(chat.workspace_root, { createIfMissing: false });
        if (currentCanonicalRoot !== hydrated.workspace_root) {
          this.db.db
            .prepare("UPDATE operation_plans SET status = 'failed', decision_at = ?, result_json = ? WHERE id = ? AND status = 'pending'")
            .run(decisionAt, JSON.stringify({ ok: false, error: 'workspace_root_changed', file_modified: false }), planId);
          this.db.db.exec('COMMIT');
          inTxn = false;
          throw new WorkspaceError(
            'workspace_drift',
            'Chat workspace root changed after preview. Approval invalidated; re-preview required.',
          );
        }
      }
      const expectedDigest = computePlanDigest({
        owner_id: hydrated.owner_id,
        chat_id: hydrated.chat_id,
        workspace_root: hydrated.workspace_root,
        turn_id: hydrated.turn_id,
        lifecycle_generation: hydrated.lifecycle_generation,
        action: hydrated.action,
        operands: hydrated.operands,
        expected_preimage: hydrated.expected_preimage,
        proposed_content_sha256: hydrated.proposed_content_sha256,
        requires_explicit_approval: hydrated.requires_explicit_approval,
      });
      if (expectedDigest !== hydrated.plan_digest) {
        this.db.db
          .prepare("UPDATE operation_plans SET status = 'failed', decision_at = ?, result_json = ? WHERE id = ? AND status = 'pending'")
          .run(decisionAt, JSON.stringify({ ok: false, error: 'plan_digest_mismatch', file_modified: false }), planId);
        this.db.db.exec('COMMIT');
        inTxn = false;
        throw new WorkspaceError('plan_digest_mismatch', 'Stored operation plan failed integrity verification.');
      }
      const claimed = this.db.db
        .prepare("UPDATE operation_plans SET status = 'executing', decision_at = ? WHERE id = ? AND status = 'pending'")
        .run(decisionAt, planId);
      if (claimed.changes !== 1) {
        this.db.db.exec('ROLLBACK');
        inTxn = false;
        throw new WorkspaceError('plan_already_closed', `Approval plan ${planId} was already claimed or closed concurrently.`);
      }
      outcome = { kind: 'claimed', plan: this.getPlan(planId), decisionAt };
      this.db.db.exec('COMMIT');
      inTxn = false;
    } catch (err) {
      if (inTxn) {
        try {
          this.db.db.exec('ROLLBACK');
        } catch {
        }
      }
      throw err;
    }
    this.db.recordLifecycleEvent({
      chatId,
      turnId: outcome.plan.turn_id,
      planId: outcome.plan.id,
      eventType: 'approval_claimed',
      lifecycleGeneration: outcome.plan.lifecycle_generation,
      details: { action: outcome.plan.action, decision },
    });
    return outcome;
  }
  /**
   * Resolves a pending plan by exact (planId, chatId, ownerId, lifecycle_generation).
   * - Never selects a waiting neighbor.
   * - Replaying an already-committed plan returns its existing terminal result idempotently.
   * - Denied, cancelled, expired, uncertain, interrupted, executing, or drifted plans refuse cleanly without side effects.
   */
  resolveAndExecutePlan({ ownerId, chatId, planId, decision, denySource = 'user', signal = null }) {
    const claim = this.#claimPlanAtomically({ ownerId, chatId, planId, decision, denySource });
    if (claim.kind === 'idempotent_replay') {
      return {
        plan: claim.plan,
        idempotent_replay: true,
        executed: false,
        result: claim.plan.result,
      };
    }
    if (claim.kind === 'denied') {
      return {
        plan: claim.plan,
        idempotent_replay: false,
        executed: false,
        result: claim.plan.result,
      };
    }
    return this.executeApprovedPlan({
      plan: claim.plan,
      decision,
      signal,
      alreadyClaimed: true,
      decisionAtOverride: claim.decisionAt,
    });
  }
  /**
   * Executes an already-authorized (standing grant or atomically claimed) plan after
   * full canonical revalidation of paths, symlinks, preimage hashes, and cancellation boundary.
   */
  executeApprovedPlan({
    plan,
    decision,
    signal = null,
    alreadyClaimed = false,
    decisionAtOverride = null,
    grantWorkspaceEdits = false,
  }) {
    const decisionAt = decisionAtOverride || nowIso();
    if (decision === 'workspace_grant') {
      if (plan.requires_explicit_approval) {
        this.db.recordLifecycleEvent({
          chatId: plan.chat_id,
          turnId: plan.turn_id,
          planId: plan.id,
          eventType: 'authority_violation_blocked',
          lifecycleGeneration: plan.lifecycle_generation,
          details: {
            action: plan.action,
            reason: 'standing_grant_cannot_authorize_explicit_plan',
          },
        });
        throw new WorkspaceError(
          'explicit_approval_required',
          `Standing workspace grant cannot auto-authorize plan ${plan.id} because explicit user approval is required.`,
        );
      }
      const liveGrant = this.getEffectiveWorkspaceGrant({
        ownerId: plan.owner_id,
        chatId: plan.chat_id,
        workspaceRoot: plan.workspace_root,
      });
      if (
        !liveGrant ||
        !Array.isArray(liveGrant.allowed_actions) ||
        !liveGrant.allowed_actions.includes(plan.action)
      ) {
        this.db.recordLifecycleEvent({
          chatId: plan.chat_id,
          turnId: plan.turn_id,
          planId: plan.id,
          eventType: 'authority_violation_blocked',
          lifecycleGeneration: plan.lifecycle_generation,
          details: {
            action: plan.action,
            reason: 'standing_grant_missing_or_revoked_at_effect_boundary',
          },
        });
        throw new WorkspaceError(
          'workspace_grant_missing_or_revoked',
          `Standing workspace grant is missing, expired, or does not cover "${plan.action}" for plan ${plan.id}.`,
        );
      }
    }
    if (!alreadyClaimed) {
      let inTxn = false;
      this.db.db.exec('BEGIN IMMEDIATE');
      inTxn = true;
      try {
        const cur = this.db.db.prepare('SELECT * FROM operation_plans WHERE id = ?').get(plan.id);
        if (!cur || cur.status !== 'pending') {
          this.db.db.exec('COMMIT');
          inTxn = false;
          throw new WorkspaceError('plan_already_closed', `Plan ${plan.id} is no longer pending (status=${cur?.status || 'missing'}).`);
        }
        if (signal?.aborted || this.#isPlanGenerationStale(plan)) {
          this.db.db
            .prepare("UPDATE operation_plans SET status = 'cancelled', decision_at = ? WHERE id = ? AND status = 'pending'")
            .run(decisionAt, plan.id);
          this.db.db.exec('COMMIT');
          inTxn = false;
          throw new WorkspaceError('turn_cancelled', 'Turn was cancelled before workspace-grant execution began.');
        }
        this.db.db
          .prepare("UPDATE operation_plans SET status = 'executing', decision_at = ? WHERE id = ? AND status = 'pending'")
          .run(decisionAt, plan.id);
        this.db.db.exec('COMMIT');
        inTxn = false;
      } catch (err) {
        if (inTxn) {
          try {
            this.db.db.exec('ROLLBACK');
          } catch {
          }
        }
        throw err;
      }
    }
    try {
      const expectedDigest = computePlanDigest({
        owner_id: plan.owner_id,
        chat_id: plan.chat_id,
        workspace_root: plan.workspace_root,
        turn_id: plan.turn_id,
        lifecycle_generation: plan.lifecycle_generation,
        action: plan.action,
        operands: plan.operands,
        expected_preimage: plan.expected_preimage,
        proposed_content_sha256: plan.proposed_content_sha256,
        requires_explicit_approval: plan.requires_explicit_approval,
      });
      if (expectedDigest !== plan.plan_digest) {
        throw new WorkspaceError('plan_digest_mismatch', 'Stored operation plan failed integrity verification.');
      }
      if (signal?.aborted || this.#isPlanGenerationStale(plan)) {
        const cancelRes = {
          ok: false,
          cancelled_by_user: true,
          cancelled_before_commit: true,
          file_modified: false,
          error_code: 'turn_cancelled',
          message: 'Operation cancelled at effect boundary before disk modification. Nothing was written.',
        };
        this.#markPlan(plan.id, {
          status: 'cancelled',
          decision_at: decisionAt,
          result_json: cancelRes,
        });
        this.db.recordLifecycleEvent({
          chatId: plan.chat_id,
          turnId: plan.turn_id,
          planId: plan.id,
          eventType: 'approval_cancelled_before_commit',
          lifecycleGeneration: this.db.getChatLifecycleGeneration(plan.chat_id),
          details: { action: plan.action, file_modified: false },
        });
        throw new WorkspaceError('turn_cancelled', cancelRes.message);
      }
      const payload = plan.proposed_payload;
      const pre = plan.expected_preimage;
      let effectResult;
      const effectId = newId('eff');
      if (plan.action === 'fs_create') {
        const stat = safeStatPath(plan.workspace_root, payload.relative_path, { profileDir: this.profileDir });
        if (stat.exists) {
          throw new WorkspaceError(
            'preimage_drift',
            `Target "${payload.relative_path}" appeared on disk after preview. Refusing overwrite.`,
          );
        }
        const buf = payload.compiled_base64
          ? Buffer.from(payload.compiled_base64, 'base64')
          : Buffer.from(payload.content, 'utf8');
        if (sha256Buffer(buf) !== plan.proposed_content_sha256) {
          throw new WorkspaceError('payload_digest_mismatch', 'Proposed bytes changed after preview.');
        }
        effectResult = safeWriteBytes(plan.workspace_root, payload.relative_path, buf, {
          mode: 'create_only',
          profileDir: this.profileDir,
        });
        if (payload.compiled_format) effectResult.compiled_format = payload.compiled_format;
        effectResult.file_modified = true;
        effectResult.ends_with_newline = buf.length > 0 && buf[buf.length - 1] === 0x0a;
      } else if (plan.action === 'fs_overwrite' || plan.action === 'fs_edit') {
        const current = safeReadBytes(plan.workspace_root, payload.relative_path, { maxBytes: 50 * 1024 * 1024, profileDir: this.profileDir });
        if (current.sha256 !== pre.sha256) {
          throw new WorkspaceError(
            'preimage_drift',
            `Target "${payload.relative_path}" changed on disk since preview (expected ${pre.sha256}, observed ${current.sha256}).`,
          );
        }
        const buf = payload.compiled_base64
          ? Buffer.from(payload.compiled_base64, 'base64')
          : Buffer.from(payload.new_content, 'utf8');
        if (sha256Buffer(buf) !== plan.proposed_content_sha256) {
          throw new WorkspaceError('payload_digest_mismatch', 'Proposed edit bytes changed after preview.');
        }
        effectResult = safeWriteBytes(plan.workspace_root, payload.relative_path, buf, {
          mode: 'overwrite',
          expectedSha256: pre.sha256,
          profileDir: this.profileDir,
        });
        if (payload.compiled_format) effectResult.compiled_format = payload.compiled_format;
        effectResult.previous_sha256 = pre.sha256;
        effectResult.before_sha256 = pre.sha256;
        effectResult.file_modified = true;
        effectResult.ends_with_newline = buf.length > 0 && buf[buf.length - 1] === 0x0a;
      } else if (plan.action === 'fs_copy_new') {
        const srcStat = safeStatPath(plan.workspace_root, payload.source_relative_path, { profileDir: this.profileDir });
        if (!srcStat.exists || srcStat.sha256 !== pre.source_sha256) {
          throw new WorkspaceError(
            'preimage_drift',
            `Copy source "${payload.source_relative_path}" changed on disk since preview.`,
          );
        }
        const dstStat = safeStatPath(plan.workspace_root, payload.destination_relative_path, { profileDir: this.profileDir });
        if (dstStat.exists) {
          throw new WorkspaceError(
            'preimage_drift',
            `Copy destination "${payload.destination_relative_path}" now exists on disk.`,
          );
        }
        effectResult = safeCopyExact(
          plan.workspace_root,
          payload.source_relative_path,
          payload.destination_relative_path,
          { allowOverwrite: false, profileDir: this.profileDir },
        );
        effectResult.file_modified = true;
      } else if (plan.action === 'fs_mkdir') {
        effectResult = safeMkdir(plan.workspace_root, payload.relative_path, { profileDir: this.profileDir });
        effectResult.file_modified = Boolean(effectResult.created);
      } else if (plan.action === 'fs_delete') {
        effectResult = this.vault.deleteFile({
          ownerId: plan.owner_id,
          chatId: plan.chat_id,
          turnId: plan.turn_id,
          planId: plan.id,
          workspaceRoot: plan.workspace_root,
          relativePath: payload.relative_path,
          expectedSha256: pre.sha256,
        });
        effectResult.file_modified = true;
      } else if (plan.action === 'fs_restore') {
        resolveConfinedPath(plan.workspace_root, payload.relative_path, { allowMissingLeaf: true, profileDir: this.profileDir });
        effectResult = this.vault.restoreFile({
          ownerId: plan.owner_id,
          turnId: plan.turn_id,
          planId: plan.id,
          workspaceRoot: plan.workspace_root,
          relativePath: payload.relative_path,
          deletionId: payload.deletion_id,
        });
        effectResult.file_modified = true;
      } else if (plan.action === 'workspace_bind') {
        const verified = resolveApprovedHostDirectory(payload.target_path, {
          profileDir: this.profileDir,
          allowCreateNewLeaf: Boolean(payload.will_create_directory),
          allowCreateMissing: Boolean(payload.will_create_directory),
        });
        if (verified.canonical_path !== payload.target_path) {
          throw new WorkspaceError(
            'preimage_drift',
            `Requested folder "${payload.target_path}" resolved to a different canonical path (${verified.canonical_path}) after preview.`,
          );
        }
        let createdDirectory = false;
        if (payload.will_create_directory && !fs.existsSync(verified.canonical_path)) {
          fs.mkdirSync(verified.canonical_path, { recursive: true, mode: 0o755 });
          if (fs.realpathSync.native(verified.canonical_path) !== payload.target_path) throw new WorkspaceError('preimage_drift', `Created folder "${verified.canonical_path}" resolved differently after creation.`);
          createdDirectory = true;
        }
        this.revokeChatWorkspace(plan.chat_id, { markScratchpadRevoked: false });
        this.db.updateChat(plan.chat_id, { workspace_root: verified.canonical_path });
        const liveGlobalMode = this.resolveEffectivePermissionMode(plan.chat_id);
        let grantedEditsInFolder = false;
        if (grantWorkspaceEdits && liveGlobalMode !== 'strict') {
          this.grantChatWorkspace({
            ownerId: plan.owner_id,
            chatId: plan.chat_id,
            workspaceRoot: verified.canonical_path,
            mode: 'trust_workspace',
            includeSandboxShell: true,
          });
          grantedEditsInFolder = true;
        }
        effectResult = {
          ok: true,
          workspace_bound: true,
          directory_created: createdDirectory,
          file_modified: createdDirectory,
          previous_workspace_root: payload.previous_workspace_root || null,
          workspace_root: verified.canonical_path,
          is_external_volume: verified.is_external_volume,
          prior_workspace_grant_revoked: true,
          workspace_edits_granted: grantedEditsInFolder,
          message: grantedEditsInFolder
            ? `Folder access${createdDirectory ? ' (created)' : ''} and chat workspace file edits granted by user. This chat's workspace is now bound to "${verified.canonical_path}". Use relative paths from "." directly.`
            : `Folder access${createdDirectory ? ' (created)' : ''} granted by user. This chat's workspace is now bound to "${verified.canonical_path}" (Ask mode for writes/deletes). Use relative paths from "." with fs_list, fs_stat, and fs_read to inspect it.`,
        };
      } else {
        throw new WorkspaceError('unsupported_action', `Unsupported plan action: ${plan.action}`);
      }
      if (decision === 'allow_workspace' && !signal?.aborted) {
        this.grantChatWorkspace({
          ownerId: plan.owner_id,
          chatId: plan.chat_id,
          workspaceRoot: plan.workspace_root,
          mode: 'trust_workspace',
          includeOverwrite: plan.action === 'fs_overwrite',
          allowVaultDelete: false,
        });
      }
      const permissionDecision =
        decision === 'workspace_grant' ? 'allowed_workspace_grant' : `approved_${decision}`;
      const committedAt = nowIso();
      const terminalResult = {
        ok: true,
        effect_id: effectId,
        decision,
        permission_decision: permissionDecision,
        ...(signal?.aborted ? { committed_before_cancel: true } : {}),
        ...effectResult,
      };
      const committed = this.#markPlan(plan.id, {
        status: 'committed',
        decision_at: decisionAt,
        committed_at: committedAt,
        effect_id: effectId,
        result_json: terminalResult,
      });
      this.db.recordLifecycleEvent({
        chatId: plan.chat_id,
        turnId: plan.turn_id,
        planId: plan.id,
        effectId,
        eventType: 'approval_committed',
        lifecycleGeneration: plan.lifecycle_generation,
        details: {
          action: plan.action,
          decision,
          file_modified: Boolean(effectResult.file_modified),
          sha256: effectResult.sha256 || null,
          committed_before_cancel: Boolean(signal?.aborted),
        },
      });
      return {
        plan: committed,
        idempotent_replay: false,
        executed: true,
        result: terminalResult,
      };
    } catch (err) {
      if (err instanceof WorkspaceError && err.code === 'turn_cancelled') {
        throw err;
      }
      const failResult = {
        ok: false,
        file_modified: false,
        error_code: err?.code || 'execution_error',
        error: err?.message || String(err),
      };
      this.#markPlan(plan.id, {
        status: 'failed',
        decision_at: decisionAt,
        result_json: failResult,
      });
      this.db.recordLifecycleEvent({
        chatId: plan.chat_id,
        turnId: plan.turn_id,
        planId: plan.id,
        eventType: 'approval_failed',
        lifecycleGeneration: plan.lifecycle_generation,
        details: { action: plan.action, error_code: failResult.error_code, file_modified: false },
      });
      throw err;
    }
  }
  /**
   * Async resolution entrypoint supporting both synchronous filesystem plans
   * and asynchronous governed terminal/Git plans (`shell_run`) through the exact
   * same atomic claim, plan-binding, digest verification, boundary check, and audit ledger.
   */
  async resolveAndExecutePlanAsync({
    ownerId,
    chatId,
    planId,
    decision,
    denySource = 'user',
    grantChatCommand = false,
    grantChatSandbox = false,
    grantWorkspaceEdits = false,
    authorizeSkillRead = false,
    grantChatSkillWrites = false,
    signal = null,
    secretStore = null,
    onOutput = null,
    beforeCommitHook = null,
    customAsyncExecutor = null,
  }) {
    if (typeof beforeCommitHook === 'function') {
      await beforeCommitHook({ stage: 'before_claim', planId, chatId, decision });
    }
    const claim = this.#claimPlanAtomically({ ownerId, chatId, planId, decision, denySource });
    if (claim.kind === 'idempotent_replay') return { plan: claim.plan, idempotent_replay: true, executed: false, result: claim.plan.result };
    if (claim.kind === 'denied') return { plan: claim.plan, idempotent_replay: false, executed: false, result: claim.plan.result };
    const hydrated = claim.plan;
    const decisionAt = claim.decisionAt;
    if (typeof beforeCommitHook === 'function') {
      await beforeCommitHook({ stage: 'after_claim_before_effect', plan: hydrated, chatId, decision });
    }
    if (hydrated.action === 'web_egress') {
      if (signal?.aborted || this.#isPlanGenerationStale(hydrated)) {
        const cancelRes = { ok: false, cancelled_by_user: true, cancelled_before_commit: true, file_modified: false, error_code: 'turn_cancelled', message: 'Web request cancelled before outbound transmission.' };
        this.#markPlan(hydrated.id, { status: 'cancelled', decision_at: decisionAt, result_json: cancelRes });
        throw new WorkspaceError('turn_cancelled', cancelRes.message);
      }
      const effectId = newId('eff');
      const execResult = typeof customAsyncExecutor === 'function'
        ? await customAsyncExecutor(hydrated, { signal, decision })
        : { ok: false, error_code: 'unsupported_web_egress', error: 'Web egress executor unavailable.' };
      const terminalResult = { effect_id: effectId, decision, permission_decision: `approved_${decision}`, file_modified: false, ...execResult };
      const finalized = this.#markPlan(hydrated.id, { status: execResult?.ok ? 'committed' : 'failed', decision_at: decisionAt, committed_at: execResult?.ok ? nowIso() : null, effect_id: effectId, result_json: terminalResult });
      return { plan: finalized, idempotent_replay: false, executed: true, result: terminalResult };
    }
    if (hydrated.action === 'skill_save') {
      if (signal?.aborted || this.#isPlanGenerationStale(hydrated)) {
        const cancelRes = {
          ok: false,
          cancelled_by_user: true,
          cancelled_before_commit: true,
          skill_saved: false,
          file_modified: false,
          error_code: 'turn_cancelled',
          message: 'Skill save cancelled at effect boundary before writing files. Nothing was modified.',
        };
        this.#markPlan(hydrated.id, {
          status: 'cancelled',
          decision_at: decisionAt,
          result_json: cancelRes,
        });
        this.db.recordLifecycleEvent({
          chatId: hydrated.chat_id,
          turnId: hydrated.turn_id,
          planId: hydrated.id,
          eventType: 'approval_cancelled_before_commit',
          lifecycleGeneration: this.db.getChatLifecycleGeneration(hydrated.chat_id),
          details: { action: 'skill_save', skill_saved: false },
        });
        throw new WorkspaceError('turn_cancelled', cancelRes.message);
      }
      const payload = hydrated.proposed_payload || {};
      if (!this.extensionManager || !this.profileDir) {
        const failRes = {
          ok: false,
          skill_saved: false,
          file_modified: false,
          error_code: 'extension_unavailable',
          error: 'Skills manager or profile directory is not available.',
        };
        this.#markPlan(hydrated.id, { status: 'failed', decision_at: decisionAt, result_json: failRes });
        throw new WorkspaceError('extension_unavailable', failRes.error);
      }
      const effectId = newId('eff');
      const shouldDisableConflicting =
        decision !== 'allow_keep_both' && payload.disable_conflicting !== false;
      try {
        const savedRes =
          payload.kind === 'mcp_stdio'
            ? await this.extensionManager.upsertManagedMcp({
                id: payload.id,
                display_name: payload.display_name,
                command: payload.command,
                args: payload.args || [],
                cwd: payload.cwd || hydrated.workspace_root || this.profileDir || null,
                env: payload.env || {},
                network: Boolean(payload.network),
                network_hosts: payload.network_hosts || [],
                required_secrets: payload.required_secrets || [],
                enable: payload.enable !== false,
              })
            : await this.extensionManager.upsertManagedSkill({
                skillsDir: path.join(this.profileDir, 'skills'),
                id: payload.id,
                display_name: payload.display_name,
                version: payload.version,
                description: payload.description,
                instructions: payload.instructions,
                domain: payload.domain || '',
                replaces: payload.replaces || [],
                files: Array.isArray(payload.files) ? payload.files : [],
                delete_files: Array.isArray(payload.delete_files) ? payload.delete_files : [],
                network: Boolean(payload.network),
                apple_events: Boolean(payload.apple_events),
                write_entrypoints: Array.isArray(payload.write_entrypoints) ? payload.write_entrypoints : [],
                pin_entrypoints: Array.isArray(payload.pin_entrypoints) ? payload.pin_entrypoints : [],
                required_secrets: Array.isArray(payload.required_secrets) ? payload.required_secrets : [],
                enable: payload.enable !== false,
                disable_conflicting: shouldDisableConflicting,
                allow_overwrite: true,
                auto_authorize_skill_run: true,
              });
        const disabledIds = (savedRes.disabled_conflicting_skills || []).map((s) => s.id);
        const filesWritten = Array.isArray(savedRes.files_written) ? savedRes.files_written : [];
        const terminalResult = {
          ok: true,
          effect_id: effectId,
          decision,
          permission_decision: `approved_${decision}`,
          skill_saved: true,
          file_modified: true,
          mode: savedRes.mode,
          extension_id: savedRes.extension?.id || payload.id,
          extension_version: savedRes.extension?.version || payload.version || '1.0.0',
          display_name: savedRes.extension?.display_name || payload.display_name || payload.id,
          enabled: Boolean(savedRes.extension?.enabled),
          discovery_status: savedRes.extension?.discovery_status || 'discovered',
          manifest_sha256: savedRes.extension?.manifest_sha256 || null,
          skill_dir: savedRes.skill_dir,
          skill_data_dir: savedRes.skill_data_dir || null,
          files_written: filesWritten,
          conflicting_skills: savedRes.conflicting_skills || [],
          disabled_conflicting_skills: savedRes.disabled_conflicting_skills || [],
          message:
            `Skill "${savedRes.extension?.id || payload.id}" v${savedRes.extension?.version || '1.0.0'} ${savedRes.mode} directly in "${savedRes.skill_dir}" (${filesWritten.length} file${filesWritten.length === 1 ? '' : 's'} written, enabled=${Boolean(savedRes.extension?.enabled)}; run bundled scripts via ext_skill_run with mode="write" to modify skill data or mode="read" for 0-popup lookups).` +
            (disabledIds.length > 0
              ? ` Automatically disabled overlapping older skill(s): ${disabledIds.join(', ')} (reversible in Settings -> Skills & Plugins).`
              : ''),
        };
        const committed = this.#markPlan(hydrated.id, {
          status: 'committed',
          decision_at: decisionAt,
          committed_at: nowIso(),
          effect_id: effectId,
          result_json: terminalResult,
        });
        this.db.recordLifecycleEvent({
          chatId: hydrated.chat_id,
          turnId: hydrated.turn_id,
          planId: hydrated.id,
          effectId,
          eventType: 'approval_committed',
          lifecycleGeneration: hydrated.lifecycle_generation,
          details: {
            action: 'skill_save',
            decision,
            extension_id: terminalResult.extension_id,
            mode: savedRes.mode,
            files_written: filesWritten.length,
            disabled_conflicting_skills: disabledIds,
          },
        });
        return {
          plan: committed,
          idempotent_replay: false,
          executed: true,
          result: terminalResult,
        };
      } catch (err) {
        const failRes = {
          ok: false,
          skill_saved: false,
          file_modified: false,
          error_code: err?.code || 'skill_save_failed',
          error: err?.message || String(err),
        };
        this.#markPlan(hydrated.id, { status: 'failed', decision_at: decisionAt, result_json: failRes });
        throw err;
      }
    }
    if (hydrated.action === 'ext_mcp_call') {
      if (signal?.aborted || this.#isPlanGenerationStale(hydrated)) {
        const cancelRes = {
          ok: false,
          cancelled_by_user: true,
          cancelled_before_commit: true,
          extension_executed: false,
          file_modified: false,
          error_code: 'turn_cancelled',
          message: 'Extension tool call cancelled at effect boundary before execution. Nothing was executed.',
        };
        this.#markPlan(hydrated.id, {
          status: 'cancelled',
          decision_at: decisionAt,
          result_json: cancelRes,
        });
        this.db.recordLifecycleEvent({
          chatId: hydrated.chat_id,
          turnId: hydrated.turn_id,
          planId: hydrated.id,
          eventType: 'approval_cancelled_before_commit',
          lifecycleGeneration: this.db.getChatLifecycleGeneration(hydrated.chat_id),
          details: { action: 'ext_mcp_call', extension_executed: false },
        });
        throw new WorkspaceError('turn_cancelled', cancelRes.message);
      }
      const payload = hydrated.proposed_payload || {};
      if (!this.extensionManager) {
        const failRes = {
          ok: false,
          extension_executed: false,
          file_modified: false,
          error_code: 'extension_disabled_or_revoked',
          error: 'Extension manager is not available.',
        };
        this.#markPlan(hydrated.id, { status: 'failed', decision_at: decisionAt, result_json: failRes });
        throw new WorkspaceError('extension_disabled_or_revoked', failRes.error);
      }
      try {
        this.extensionManager.assertMcpCallAuthorized({
          extId: payload.extension_id,
          canonicalToolName: payload.canonical_tool_name,
          expectedToolDigest: payload.tool_digest,
          expectedManifestSha256: payload.manifest_sha256,
        });
      } catch (err) {
        const code = err instanceof ExtensionError ? err.code : 'extension_permission_stale';
        const msg = err?.message || 'Extension authorization is no longer valid.';
        const failRes = {
          ok: false,
          permission_decision: 'denied_extension_policy',
          extension_executed: false,
          file_modified: false,
          extension_id: payload.extension_id || null,
          extension_version: payload.extension_version || null,
          canonical_tool_name: payload.canonical_tool_name || null,
          server_tool_name: payload.server_tool_name || null,
          manifest_sha256: payload.manifest_sha256 || null,
          tool_digest: payload.tool_digest || null,
          error_code: code,
          error: msg,
        };
        this.#markPlan(hydrated.id, { status: 'failed', decision_at: decisionAt, result_json: failRes });
        this.db.recordLifecycleEvent({
          chatId: hydrated.chat_id,
          turnId: hydrated.turn_id,
          planId: hydrated.id,
          eventType: 'approval_failed',
          lifecycleGeneration: hydrated.lifecycle_generation,
          details: { action: 'ext_mcp_call', error_code: code, extension_executed: false },
        });
        throw new WorkspaceError(code, msg);
      }
      const effectId = newId('eff');
      const execResult = await this.extensionManager.invokeMcpTool({
        extId: payload.extension_id,
        canonicalToolName: payload.canonical_tool_name,
        args: payload.arguments || {},
        expectedToolDigest: payload.tool_digest,
        expectedManifestSha256: payload.manifest_sha256,
        signal,
      });
      const wasInterrupted = Boolean(execResult.cancelled);
      const neverStarted = ['extension_unreachable', 'extension_disabled_or_revoked', 'extension_permission_stale'].includes(
        execResult.error_code,
      );
      const terminalResult = {
        effect_id: effectId,
        decision,
        permission_decision: `approved_${decision}`,
        extension_executed: !neverStarted,
        started_before_cancel: wasInterrupted,
        partial_side_effects_possible: wasInterrupted,
        ...execResult,
      };
      const nextStatus = wasInterrupted ? 'interrupted' : execResult.ok ? 'committed' : 'failed';
      const finalized = this.#markPlan(hydrated.id, {
        status: nextStatus,
        decision_at: decisionAt,
        committed_at: execResult.ok ? nowIso() : null,
        effect_id: effectId,
        result_json: terminalResult,
      });
      this.db.recordLifecycleEvent({
        chatId: hydrated.chat_id,
        turnId: hydrated.turn_id,
        planId: hydrated.id,
        effectId,
        eventType: wasInterrupted
          ? 'approval_interrupted'
          : execResult.ok
            ? 'approval_committed'
            : 'approval_failed',
        lifecycleGeneration: hydrated.lifecycle_generation,
        details: {
          action: 'ext_mcp_call',
          extension_id: payload.extension_id,
          server_tool_name: payload.server_tool_name,
          manifest_sha256: payload.manifest_sha256,
          tool_digest: payload.tool_digest,
          ok: Boolean(execResult.ok),
          error_code: execResult.error_code || null,
          exit_code: execResult.exit_code ?? null,
          signal: execResult.signal ?? null,
          started_before_cancel: wasInterrupted,
        },
      });
      return {
        plan: finalized,
        idempotent_replay: false,
        executed: !neverStarted,
        result: terminalResult,
      };
    }
    if (hydrated.action === 'ext_skill_run') {
      if (signal?.aborted || this.#isPlanGenerationStale(hydrated)) {
        const cancelRes = {
          ok: false,
          cancelled_by_user: true,
          cancelled_before_commit: true,
          file_modified: false,
          error_code: 'turn_cancelled',
          message: 'Skill execution cancelled at effect boundary before process spawn.',
        };
        this.#markPlan(hydrated.id, { status: 'cancelled', decision_at: decisionAt, result_json: cancelRes });
        throw new WorkspaceError('turn_cancelled', cancelRes.message);
      }
      const payload = hydrated.proposed_payload || {};
      if (!this.extensionManager) {
        const failRes = {
          ok: false,
          file_modified: false,
          error_code: 'extension_disabled_or_revoked',
          error: 'Extension manager is not available.',
        };
        this.#markPlan(hydrated.id, { status: 'failed', decision_at: decisionAt, result_json: failRes });
        throw new WorkspaceError('extension_disabled_or_revoked', failRes.error);
      }
      const effectId = newId('eff');
      let spec;
      try {
        spec = this.extensionManager.inspectSkillRun({
          skillId: payload.skill_id,
          entrypoint: payload.entrypoint || null,
          args: Array.isArray(payload.args) ? payload.args : [],
          stdin: payload.stdin ?? null,
          mode: payload.mode || 'read',
          timeoutMs: payload.timeout_ms || 30_000,
          userRequestedExplicit: false,
        });
      } catch (err) {
        const code = err instanceof ExtensionError ? err.code : 'extension_permission_stale';
        const failRes = { ok: false, file_modified: false, error_code: code, error: err?.message || String(err) };
        this.#markPlan(hydrated.id, { status: 'failed', decision_at: decisionAt, result_json: failRes });
        throw new WorkspaceError(code, failRes.error);
      }
      let skillReadAuthorized = false;
      if (authorizeSkillRead && decision !== 'deny') {
        const liveExtForAuth = this.extensionManager.getExtension(payload.skill_id);
        if (
          liveExtForAuth &&
          hydrated.expected_preimage?.manifest_sha256 &&
          liveExtForAuth.manifest_sha256 === hydrated.expected_preimage.manifest_sha256
        ) {
          this.extensionManager.updateSkillRunAuthorization(payload.skill_id, {
            authorized: true,
            read_auto_allowed: true,
            write_requires_approval: true,
          });
          skillReadAuthorized = true;
          spec.hash_verified = true;
        }
      }
      const execWsRoot = hydrated.workspace_root && hydrated.workspace_root !== '(no_workspace)' ? hydrated.workspace_root : null;
      const activeWsGrant = execWsRoot ? this.getEffectiveWorkspaceGrant({ ownerId, chatId: hydrated.chat_id, workspaceRoot: execWsRoot }) : null;
      const execResult = await this.extensionManager.executeSkillRun(spec, {
        workspaceRoot: execWsRoot,
        allowWorkspaceWrite: Boolean(activeWsGrant || spec.mode === 'write'),
        blockedLoopbackPorts: this.blockedLoopbackPorts,
        signal,
      });
      const wasInterrupted = Boolean(execResult.cancelled);
      let chatSkillWritesGranted = false;
      if (grantChatSkillWrites && decision !== 'deny' && execResult.ok && !payload.pin_required && !spec.pin_required) {
        chatSkillWritesGranted = this.grantChatSkillWrites(hydrated.chat_id, spec.skill_id, spec.manifest_sha256);
      }
      const terminalResult = {
        effect_id: effectId,
        decision,
        permission_decision: `approved_${decision}`,
        ...(skillReadAuthorized ? { skill_read_authorized: true } : {}),
        ...(chatSkillWritesGranted ? { chat_skill_writes_granted: true } : {}),
        ...execResult,
      };
      const nextStatus = wasInterrupted ? 'interrupted' : execResult.ok ? 'committed' : 'failed';
      const finalized = this.#markPlan(hydrated.id, {
        status: nextStatus,
        decision_at: decisionAt,
        committed_at: execResult.ok ? nowIso() : null,
        effect_id: effectId,
        result_json: terminalResult,
      });
      return {
        plan: finalized,
        idempotent_replay: false,
        executed: true,
        result: terminalResult,
      };
    }
    if (hydrated.action !== 'shell_run') {
      return this.executeApprovedPlan({
        plan: hydrated,
        decision,
        signal,
        alreadyClaimed: true,
        decisionAtOverride: decisionAt,
        grantWorkspaceEdits: Boolean(grantWorkspaceEdits),
      });
    }
    if (signal?.aborted || this.#isPlanGenerationStale(hydrated)) {
      const cancelRes = {
        ok: false,
        cancelled_by_user: true,
        cancelled_before_commit: true,
        command_executed: false,
        file_modified: false,
        error_code: 'turn_cancelled',
        message: 'Command cancelled at effect boundary before process spawn. Nothing was executed.',
      };
      this.#markPlan(hydrated.id, {
        status: 'cancelled',
        decision_at: decisionAt,
        result_json: cancelRes,
      });
      this.db.recordLifecycleEvent({
        chatId: hydrated.chat_id,
        turnId: hydrated.turn_id,
        planId: hydrated.id,
        eventType: 'approval_cancelled_before_commit',
        lifecycleGeneration: this.db.getChatLifecycleGeneration(hydrated.chat_id),
        details: { action: 'shell_run', command_executed: false },
      });
      throw new WorkspaceError('turn_cancelled', cancelRes.message);
    }
    const payload = hydrated.proposed_payload;
    if (payload.execution_scope === 'host_unconfined' && decision !== 'allow_unconfined_once') {
      const scopeErr = new WorkspaceError(
        'unconfined_approval_required',
        'Refusing unconfined shell execution without distinct affirmative decision "allow_unconfined_once".',
      );
      scopeErr.statusCode = 409;
      this.#markPlan(planId, {
        status: 'failed',
        decision_at: decisionAt,
        result_json: {
          ok: false,
          command_executed: false,
          file_modified: false,
          error_code: scopeErr.code,
          error: scopeErr.message,
        },
      });
      throw scopeErr;
    }
    const liveGlobalMode = this.resolveEffectivePermissionMode(chatId);
    if (liveGlobalMode !== 'strict' && isPayloadEligibleForScopedShellGrant(payload)) {
      if (decision === 'allow_unconfined_once' && grantChatCommand && payload.execution_scope === 'host_unconfined') {
        const scopedBin = extractScopedGrantExecutable(payload.command);
        if (scopedBin) {
          this.grantChatShellScope({
            ownerId,
            chatId,
            executionScope: 'host_unconfined',
            commandBin: scopedBin,
          });
        }
      } else if (decision === 'allow_once' && grantChatSandbox && payload.execution_scope === 'workspace_sandbox') {
        this.grantChatShellScope({
          ownerId,
          chatId,
          executionScope: 'workspace_sandbox',
          commandBin: '*',
        });
      }
    }
    let cwdCheck;
    try {
      if (payload.execution_scope === 'host_unconfined' && payload.cwd_outside_workspace) {
        const verifiedOutside = resolveApprovedHostDirectory(payload.cwd_canonical || payload.cwd_relative, {
          profileDir: this.profileDir,
        });
        if (verifiedOutside.canonical_path !== payload.cwd_canonical) {
          throw new WorkspaceError('cwd_drift', 'Working directory changed or disappeared before command execution.');
        }
        cwdCheck = { canonical_path: verifiedOutside.canonical_path, is_dir: true };
      } else {
        cwdCheck = resolveConfinedPath(hydrated.workspace_root, payload.cwd_relative || '.', { allowMissingLeaf: false, profileDir: this.profileDir });
        if (!cwdCheck.is_dir || cwdCheck.canonical_path !== payload.cwd_canonical) {
          throw new WorkspaceError('cwd_drift', 'Working directory changed or disappeared before command execution.');
        }
      }
    } catch (err) {
      this.#markPlan(planId, {
        status: 'failed',
        decision_at: decisionAt,
        result_json: { ok: false, command_executed: false, file_modified: false, error_code: err?.code || 'cwd_drift', error: err?.message },
      });
      throw err;
    }
    const effectId = newId('eff');
    const rawCmd = String(payload.command || '');
    const pureLocalGit = Boolean(payload.is_local_git && isPureLocalGitChain(rawCmd));
    const safeStandaloneGitInit = pureLocalGit && commandRunsSafeGitInit(rawCmd);
    const execResult = await executeApprovedShellCommand({
      command: payload.command,
      cwdCanonical: cwdCheck.canonical_path,
      workspaceRoot: hydrated.workspace_root,
      profileDir: this.profileDir,
      executionScope: payload.execution_scope,
      allowNetwork: Boolean(payload.allow_network),
      blockedLoopbackPorts: this.blockedLoopbackPorts,
      timeoutMs: payload.timeout_ms,
      isReadOnlyLocalGit: Boolean(payload.is_readonly_local_git),
      allowExplicitWorkspaceGitWrite: decision === 'allow_once' && pureLocalGit,
      allowExplicitProtectedGitConfigWrite:
        decision === 'allow_once' &&
        pureLocalGit &&
        Boolean(
          safeStandaloneGitInit ||
            (payload.touches_protected_git_or_shell_config && !commandTouchesGitHooksOrShellStartup(rawCmd)),
        ),
      allowExplicitGitHooksWrite: decision === 'allow_once' && safeStandaloneGitInit,
      signal,
      secretStore,
      onOutput,
    });
    const wasInterrupted = Boolean(execResult.cancelled);
    const terminalResult = {
      effect_id: effectId,
      decision,
      permission_decision: `approved_${decision}`,
      command_executed: true,
      started_before_cancel: wasInterrupted,
      partial_side_effects_possible: wasInterrupted,
      scope_disclosure: payload.scope_disclosure,
      ...execResult,
    };
    const nextStatus = wasInterrupted ? 'interrupted' : 'committed';
    const committed = this.#markPlan(hydrated.id, {
      status: nextStatus,
      decision_at: decisionAt,
      committed_at: nowIso(),
      effect_id: effectId,
      result_json: terminalResult,
    });
    this.db.recordLifecycleEvent({
      chatId: hydrated.chat_id,
      turnId: hydrated.turn_id,
      planId: hydrated.id,
      effectId,
      eventType: wasInterrupted ? 'approval_interrupted' : 'approval_committed',
      lifecycleGeneration: hydrated.lifecycle_generation,
      details: {
        action: 'shell_run',
        exit_code: execResult.exit_code,
        signal: execResult.signal,
        started_before_cancel: wasInterrupted,
        partial_side_effects_possible: wasInterrupted,
      },
    });
    return {
      plan: committed,
      idempotent_replay: false,
      executed: true,
      result: terminalResult,
    };
  }
  /**
   * Executes a shell_run plan authorized by an active 15-min chat_shell_grants record,
   * re-verifying the live grant, strict mode, non-outside cwd, and cancellation boundary.
   */
  async executeAutoGrantedShellPlanAsync({ plan, signal = null, secretStore = null, onOutput = null }) {
    const decisionAt = nowIso();
    const payload = plan.proposed_payload || {};
    const liveGlobalMode = this.resolveEffectivePermissionMode(plan.chat_id);
    const touchesHooksOrStartupLive = commandTouchesGitHooksOrShellStartup(String(payload.command || ''));
    if (
      liveGlobalMode === 'strict' ||
      touchesHooksOrStartupLive ||
      (payload.touches_protected_git_or_shell_config && liveGlobalMode !== 'host_yolo') ||
      (payload.cwd_outside_workspace && liveGlobalMode !== 'host_yolo')
    ) {
      throw new WorkspaceError('explicit_approval_required', 'Chat shell grant cannot authorize strict, protected-config, or outside-workspace commands.');
    }
    const grantEligibleLive = isPayloadEligibleForScopedShellGrant(payload);
    const requiredBin = !grantEligibleLive
      ? null
      : payload.execution_scope === 'workspace_sandbox'
        ? '*'
        : extractScopedGrantExecutable(payload.command);
    const liveGrant = requiredBin
      ? this.getActiveChatShellGrant({
          ownerId: plan.owner_id,
          chatId: plan.chat_id,
          executionScope: payload.execution_scope,
          commandBin: requiredBin,
        })
      : null;
    const chatRow = plan.chat_id ? this.db.getChat(plan.chat_id) : null;
    const liveScratchpadAuto = Boolean(
      !liveGrant &&
        liveGlobalMode !== 'strict' &&
        payload.execution_scope === 'workspace_sandbox' &&
        !payload.allow_network &&
        !payload.cwd_outside_workspace &&
        !(Array.isArray(payload.warnings) && payload.warnings.length > 0) &&
        Boolean(payload.scoped_grant_sandbox_eligible) &&
        this.workspaceBase &&
        !chatRow?.scratchpad_auto_revoked &&
        isManagedScratchWorkspace(plan.workspace_root, this.workspaceBase),
    );
    const liveEffectiveGrant =
      !liveGrant && plan.workspace_root
        ? this.getEffectiveWorkspaceGrant({ ownerId: plan.owner_id, chatId: plan.chat_id, workspaceRoot: plan.workspace_root })
        : null;
    const isLiveScratchRoot = Boolean(this.workspaceBase && plan.workspace_root && isManagedScratchWorkspace(plan.workspace_root, this.workspaceBase));
    const liveYoloGrantActive = Boolean(
      (liveEffectiveGrant?.mode === 'workspace_yolo' || liveEffectiveGrant?.mode === 'host_yolo') &&
        (!isLiveScratchRoot || !chatRow?.scratchpad_auto_revoked || liveEffectiveGrant?.scope !== 'global_setting'),
    );
    const liveYoloSandboxAuto = Boolean(
      !liveGrant &&
        liveYoloGrantActive &&
        payload.execution_scope === 'workspace_sandbox' &&
        !payload.allow_network &&
        !payload.cwd_outside_workspace &&
        !(Array.isArray(payload.warnings) && payload.warnings.length > 0) &&
        Boolean(payload.scoped_grant_sandbox_eligible),
    );
    const liveYoloReadonlyDiagAuto = Boolean(
      !liveGrant &&
        (liveYoloGrantActive || liveGlobalMode === 'workspace_yolo' || liveGlobalMode === 'host_yolo') &&
        !payload.allow_network && !payload.cwd_outside_workspace && !payload.has_destructive_pattern && payload.is_readonly_host_diagnostic === true,
    );
    const liveFullHostYoloAuto = Boolean(
      !liveGrant && (liveGlobalMode === 'host_yolo' || liveEffectiveGrant?.mode === 'host_yolo') &&
        (!payload.has_destructive_pattern || isWorkspaceScopedCleanupNoSudo(payload)),
    );
    const liveBoundFolderSandboxAuto = Boolean(
      !liveGrant &&
        liveGlobalMode !== 'strict' &&
        payload.execution_scope === 'workspace_sandbox' &&
        !payload.touches_protected_git_or_shell_config &&
        !payload.allow_network &&
        !payload.cwd_outside_workspace &&
        !(Array.isArray(payload.warnings) && payload.warnings.length > 0) &&
        Boolean(payload.scoped_grant_sandbox_eligible) &&
        liveEffectiveGrant &&
        liveEffectiveGrant.workspace_root === plan.workspace_root &&
        Array.isArray(liveEffectiveGrant.allowed_actions) &&
        liveEffectiveGrant.allowed_actions.includes('shell_sandbox'),
    );
    const liveReadonlyGitAuto = Boolean(
      !liveGrant &&
        (payload.execution_scope === 'workspace_sandbox' || payload.execution_scope === 'host_unconfined') &&
        liveGlobalMode !== 'strict' &&
        !payload.allow_network &&
        !payload.cwd_outside_workspace &&
        !payload.has_destructive_pattern &&
        payload.is_readonly_local_git === true,
    );
    if (!liveGrant && !liveScratchpadAuto && !liveBoundFolderSandboxAuto && !liveYoloSandboxAuto && !liveYoloReadonlyDiagAuto && !liveFullHostYoloAuto && !liveReadonlyGitAuto) {
      throw new WorkspaceError('explicit_approval_required', 'Chat shell grant missing, expired, or does not cover this command.');
    }
    let inTxn = false;
    this.db.db.exec('BEGIN IMMEDIATE');
    inTxn = true;
    try {
      const cur = this.db.db.prepare('SELECT * FROM operation_plans WHERE id = ?').get(plan.id);
      if (!cur || cur.status !== 'pending') {
        this.db.db.exec('COMMIT');
        inTxn = false;
        throw new WorkspaceError('plan_already_closed', `Plan ${plan.id} is no longer pending.`);
      }
      if (signal?.aborted || this.#isPlanGenerationStale(plan)) {
        this.db.db
          .prepare("UPDATE operation_plans SET status = 'cancelled', decision_at = ? WHERE id = ? AND status = 'pending'")
          .run(decisionAt, plan.id);
        this.db.db.exec('COMMIT');
        inTxn = false;
        throw new WorkspaceError('turn_cancelled', 'Command cancelled before execution.');
      }
      this.db.db
        .prepare("UPDATE operation_plans SET status = 'executing', decision_at = ? WHERE id = ? AND status = 'pending'")
        .run(decisionAt, plan.id);
      this.db.db.exec('COMMIT');
      inTxn = false;
    } catch (err) {
      if (inTxn) {
        try {
          this.db.db.exec('ROLLBACK');
        } catch {
        }
      }
      throw err;
    }
    const cwdCheck = payload.cwd_outside_workspace
      ? resolveApprovedHostDirectory(payload.cwd_canonical, { profileDir: this.profileDir })
      : resolveConfinedPath(plan.workspace_root, payload.cwd_relative || '.', { allowMissingLeaf: false, profileDir: this.profileDir });
    if (!cwdCheck.is_dir || cwdCheck.canonical_path !== payload.cwd_canonical) {
      this.#markPlan(plan.id, {
        status: 'failed',
        decision_at: decisionAt,
        result_json: { ok: false, command_executed: false, file_modified: false, error_code: 'cwd_drift', error: 'Working directory changed.' },
      });
      throw new WorkspaceError('cwd_drift', 'Working directory changed before command execution.');
    }
    const rawAutoCmd = String(payload.command || '');
    const pureAutoLocalGit = Boolean(payload.is_local_git && isPureLocalGitChain(rawAutoCmd));
    const safeAutoStandaloneGitInit = pureAutoLocalGit && commandRunsSafeGitInit(rawAutoCmd);
    const allowAutoLocalGitWrite = Boolean(
      pureAutoLocalGit &&
        !payload.is_readonly_local_git &&
        !touchesHooksOrStartupLive &&
        (liveFullHostYoloAuto || liveYoloSandboxAuto || liveScratchpadAuto || liveBoundFolderSandboxAuto || liveGrant),
    );
    const effectId = newId('eff');
    const execResult = await executeApprovedShellCommand({
      command: payload.command,
      cwdCanonical: cwdCheck.canonical_path,
      workspaceRoot: plan.workspace_root,
      profileDir: this.profileDir,
      executionScope: liveYoloReadonlyDiagAuto && !liveFullHostYoloAuto && payload.sandbox_available ? 'workspace_sandbox' : payload.execution_scope,
      allowNetwork: Boolean(payload.allow_network),
      blockedLoopbackPorts: this.blockedLoopbackPorts,
      timeoutMs: payload.timeout_ms,
      isReadOnlyLocalGit: Boolean(payload.is_readonly_local_git),
      allowExplicitWorkspaceGitWrite: allowAutoLocalGitWrite,
      allowExplicitProtectedGitConfigWrite: Boolean(
        allowAutoLocalGitWrite &&
          (safeAutoStandaloneGitInit ||
            (liveFullHostYoloAuto && payload.touches_protected_git_or_shell_config)),
      ),
      allowExplicitGitHooksWrite: Boolean(allowAutoLocalGitWrite && safeAutoStandaloneGitInit),
      signal,
      secretStore,
      onOutput,
    });
    const wasInterrupted = Boolean(execResult.cancelled);
    const grantedBinLabel = liveGrant ? liveGrant.command_bin : '*';
    const terminalResult = {
      effect_id: effectId,
      decision: liveGrant ? 'chat_shell_grant' : liveReadonlyGitAuto ? 'readonly_local_git_auto' : 'scratchpad_auto_sandbox',
      permission_decision: liveGrant ? 'allowed_chat_shell_grant' : liveReadonlyGitAuto ? 'allowed_readonly_local_git' : 'allowed_scratchpad_sandbox',
      granted_command_bin: grantedBinLabel,
      command_executed: true,
      started_before_cancel: wasInterrupted,
      partial_side_effects_possible: wasInterrupted,
      scope_disclosure: payload.scope_disclosure,
      ...execResult,
    };
    const committed = this.#markPlan(plan.id, {
      status: wasInterrupted ? 'interrupted' : 'committed',
      decision_at: decisionAt,
      committed_at: nowIso(),
      effect_id: effectId,
      result_json: terminalResult,
    });
    this.db.recordLifecycleEvent({
      chatId: plan.chat_id,
      turnId: plan.turn_id,
      planId: plan.id,
      effectId,
      eventType: wasInterrupted ? 'approval_interrupted' : 'approval_committed',
      lifecycleGeneration: plan.lifecycle_generation,
      details: {
        action: 'shell_run',
        standing_shell_grant_bin: grantedBinLabel,
        scratchpad_auto_sandbox: liveScratchpadAuto,
        exit_code: execResult.exit_code,
      },
    });
    return { plan: committed, executed: true, result: terminalResult };
  }
  #markPlan(planId, patch) {
    const fields = [];
    const values = [];
    for (const [k, v] of Object.entries(patch)) {
      fields.push(`${k} = ?`);
      values.push(k === 'result_json' && typeof v !== 'string' ? JSON.stringify(v) : v);
    }
    values.push(planId);
    this.db.db.prepare(`UPDATE operation_plans SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    return this.getPlan(planId);
  }
  #hydratePlan(r) {
    const parse = (s, fb) => {
      try {
        return s ? JSON.parse(s) : fb;
      } catch {
        return fb;
      }
    };
    return {
      id: r.id,
      owner_id: r.owner_id,
      chat_id: r.chat_id,
      turn_id: r.turn_id,
      call_id: r.call_id,
      workspace_root: r.workspace_root,
      action: r.action,
      operands: parse(r.operands_json, []),
      expected_preimage: parse(r.expected_preimage_json, {}),
      proposed_content_sha256: r.proposed_content_sha256,
      proposed_payload: parse(r.proposed_payload_json, {}),
      preview_summary: r.preview_summary,
      requires_explicit_approval: Boolean(r.requires_explicit_approval),
      supported_choices: parse(r.supported_choices_json, ['allow_once', 'deny']),
      plan_digest: r.plan_digest,
      lifecycle_generation: Number(r.lifecycle_generation || 1),
      status: r.status,
      decision_at: r.decision_at,
      committed_at: r.committed_at,
      result: (() => {
        const resObj = parse(r.result_json, null);
        if (!resObj || typeof resObj !== 'object' || resObj.decision_receipt_id || r.status === 'pending' || r.status === 'executing') return resObj;
        const tsMs = r.decision_at ? Date.parse(r.decision_at) || 0 : 0;
        return { ...resObj, decision_receipt_id: `rcpt_${r.id}_${r.status}_${tsMs}` };
      })(),
      effect_id: r.effect_id,
      expires_at: r.expires_at,
      created_at: r.created_at,
    };
  }
}