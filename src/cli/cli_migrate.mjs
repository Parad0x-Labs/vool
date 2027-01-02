/**
 * VOOL CLI v1.2 — `vool migrate` Dry-Run Preview & 1-Command Agent Importer (`<= 280` LOC)
 */
import path from 'node:path';
import { sanitizeTerminalText } from './cli_ansi_ui.mjs';
import { normalizeMigrationSources } from '../tools/agent_migrator_scanner.mjs';

function buildExactApplyCommand(args, sources) {
  const parts = ['vool', 'migrate'];
  const srcArg =
    sources.length === 4
      ? 'all'
      : sources.join(' ');
  parts.push(srcArg);
  if (args.fromDir) {
    const raw = String(args.fromDir);
    parts.push('--from', /\s/.test(raw) ? JSON.stringify(raw) : raw);
  }
  if (args.profileDir) {
    const raw = String(args.profileDir);
    parts.push('--profile-dir', /\s/.test(raw) ? JSON.stringify(raw) : raw);
  }
  if (args.includeQuarantinedDisabled) {
    parts.push('--include-quarantined-disabled');
  }
  parts.push('--apply');
  return parts.join(' ');
}

export async function runVoolMigrateCommand({ bridge, args, ui, cwd = process.cwd() }) {
  const s = ui.style;
  const es = ui.errStyle;
  const clean = (v) => sanitizeTerminalText(v ?? '', { singleLine: true });

  let sources;
  try {
    sources = normalizeMigrationSources(args.subArgs && args.subArgs.length > 0 ? args.subArgs : null);
  } catch (err) {
    const msg = clean(err?.message || 'Invalid migration source.');
    if (args.json) ui.emitJsonl({ type: 'migrate_error', ok: false, error_code: err?.code || 'invalid_migration_source', error: msg });
    else ui.stderr.write(`${es.red('[ERROR]')} ${msg}\n`);
    return 2;
  }

  const fromDir = args.fromDir ? path.resolve(cwd || process.cwd(), String(args.fromDir)) : null;
  const isApply = Boolean(args.apply);
  const endpoint = isApply ? '/api/migrate/apply' : '/api/migrate/scan';
  const payload = {
    sources,
    ...(fromDir ? { from_dir: fromDir } : {}),
    ...(isApply ? { include_quarantined_disabled: Boolean(args.includeQuarantinedDisabled) } : {}),
  };

  const res = await bridge.request('POST', endpoint, payload);
  if (!res.ok || !res.json?.ok) {
    const msg = clean(res.json?.error || `Migration request failed (HTTP ${res.status})`);
    if (args.json) ui.emitJsonl({ type: 'migrate_error', ok: false, status: res.status, error: msg });
    else ui.stderr.write(`${es.red('[ERROR]')} ${msg}\n`);
    return 1;
  }

  const data = res.json;
  if (args.json) {
    ui.emitJsonl({
      type: isApply ? 'migrate_apply' : 'migrate_scan',
      ...data,
      ...(!isApply ? { apply_command: buildExactApplyCommand(args, sources) } : {}),
    });
    return 0;
  }

  const c = data.counts || {};
  const detected = Array.isArray(data.detected_sources) && data.detected_sources.length > 0
    ? data.detected_sources.join(', ')
    : 'none detected';

  if (!isApply) {
    ui.stdout.write(`${s.bold('VOOL Migrate — Dry-Run Security & Cost Preview')} ${s.dim('(0 disk / DB / Keychain changes made)')}\n`);
    ui.stdout.write(`  Detected Sources:   ${s.cyan(clean(detected))}\n`);
    ui.stdout.write(`  KYU Local Memories: ${s.bold(String(c.memories_found || 0))} fact(s) + ${s.bold(String(c.rules_found || 0))} global rule(s) ${s.dim('(cloud egress: exclude_all)')}\n`);
    ui.stdout.write(`  Clean Skills:       ${s.green(String(c.clean_skills_found || 0))} ready to install\n`);
    ui.stdout.write(`  Quarantined Skills: ${c.quarantined_skills_found > 0 ? s.yellow(`${c.quarantined_skills_found} flagged & blocked`) : s.dim('0 risky skills')}\n`);
    ui.stdout.write(`  MCP Servers:        ${s.bold(String(c.clean_mcps_found || 0))} server(s) ${s.dim('(approval_mode: ask)')}\n`);
    ui.stdout.write(`  Keychain Vaulting:  ${s.bold(String(c.keys_found || 0))} plaintext key(s) ready to move into OS Keychain\n`);

    const quarantined = (data.skills || []).filter((sk) => sk.quarantined);
    if (quarantined.length > 0) {
      ui.stdout.write(`\n${s.yellow('Quarantined Skills (blocked from silent execution):')}\n`);
      for (const q of quarantined) {
        ui.stdout.write(`  ${s.yellow('⚠')} ${s.bold(clean(q.display_name || q.id))} [${clean(q.source)}]: ${clean((q.quarantine_reasons || []).join(' | '))}\n`);
      }
    }

    const keys = data.vault_keys || [];
    if (keys.length > 0) {
      ui.stdout.write(`\n${s.cyan('Plaintext Keys Detected (masked preview):')}\n`);
      for (const k of keys) {
        ui.stdout.write(`  • ${s.bold(clean(k.env_name))} (${clean(k.source)}/${clean(k.origin)}) → ${clean(k.masked_preview)}\n`);
      }
    }

    if (data.receipt?.summary_text) {
      ui.stdout.write(`\n${s.dim('Preview Receipt:')}\n  ${clean(data.receipt.summary_text)}\n`);
    }
    const applyCmd = buildExactApplyCommand(args, sources);
    ui.stdout.write(`\n${s.bold('Run to apply:')} ${s.green(clean(applyCmd))}\n`);
    return 0;
  }

  ui.stdout.write(`${s.green('✓')} ${s.bold('VOOL Migration Complete')}${data.idempotent_noop ? ` ${s.dim('(idempotent: all items already imported)')}` : ''}\n`);
  ui.stdout.write(`  Sources:            ${s.cyan(clean(detected))}\n`);
  ui.stdout.write(`  KYU Memories:       ${s.bold(String(c.memories_imported || 0))} imported (${c.rules_imported || 0} rules) · cloud_memory_policy=${clean(data.cloud_memory_policy || 'exclude_all')}\n`);
  ui.stdout.write(`  Clean Skills:       ${s.green(String(c.clean_skills_imported || 0))} installed\n`);
  ui.stdout.write(`  MCP Servers:        ${s.bold(String(c.mcps_imported || 0))} registered (approval_mode: ask)\n`);
  ui.stdout.write(`  Vaulted Keys:       ${s.bold(String(c.keys_vaulted || 0))} moved into OS Keychain\n`);
  ui.stdout.write(`  Quarantined Skills: ${c.skills_quarantined > 0 ? s.yellow(String(c.skills_quarantined)) : '0'}${c.duplicates_skipped > 0 ? ` · ${c.duplicates_skipped} duplicate(s) skipped` : ''}\n`);
  if (data.receipt?.summary_text) {
    ui.stdout.write(`\n${s.bold('Shareable Security & Cost Receipt:')}\n${clean(data.receipt.summary_text)}\n`);
  }
  return 0;
}
