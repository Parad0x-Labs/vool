/**
 * GOBLIN-LAB-002 Feature Flags — ALL DEFAULT OFF!
 * Preserves 100% byte-identical behavior to frozen Foundation 007 unless explicitly opted in.
 */

function parseBoolFlag(overrideVal, envVal) {
  if (overrideVal !== undefined) return Boolean(overrideVal);
  if (envVal === undefined || envVal === null) return false;
  const norm = String(envVal).trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on';
}

export function resolveLabFlags(overrides = {}) {
  return Object.freeze({
    continuity: parseBoolFlag(overrides.continuity, process.env.GOBLIN_LAB_CONTINUITY),
    selfAwareness: parseBoolFlag(overrides.selfAwareness, process.env.GOBLIN_LAB_SELF_AWARENESS),
    evidenceLedger: parseBoolFlag(overrides.evidenceLedger, process.env.GOBLIN_LAB_EVIDENCE_LEDGER),
    appearanceTool: parseBoolFlag(overrides.appearanceTool, process.env.GOBLIN_LAB_APPEARANCE_TOOL),
  });
}
