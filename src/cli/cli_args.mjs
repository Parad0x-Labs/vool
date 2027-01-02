/**
 * VOOL CLI v1.2 — Zero-Dependency Flag, Subcommand & Help Parser (`< 400` LOC)
 */
import { APP_VERSION } from '../config.mjs';

export const KNOWN_SUBCOMMANDS = new Set([
  'chat',
  'web',
  'setup',
  'spark',
  'gift',
  'gear',
  'migrate',
  'status',
  'doctor',
  'help',
  'version',
]);

const MODE_ALIASES = Object.freeze({
  mind: 'mind',
  cloud: 'mind',
  vool_cloud: 'mind',
  hybrid: 'hybrid',
  vool_hybrid: 'hybrid',
  local: 'local',
  ollama: 'local',
  byok: 'byok',
  openrouter: 'byok',
});

const KNOWN_CLI_FLAGS = new Set([
  '--', '-h', '--help', '-v', '--version', '--json', '--jsonl', '--no-color', '--scratch',
  '--yes-workspace', '--yolo', '--full-yolo', '--strict', '--standard', '--pull', '--accept-terms',
  '--portable', '--use-os-appdata', '--no-open', '--no-wait', '--print-url', '-q', '--query', '--prompt', '--cwd', '--mode',
  '--model', '-m', '--resume', '--email', '--tier', '--port', '--profile-dir',
  '--from', '--dry-run', '--apply', '--include-quarantined-disabled',
]);

function isKnownCliFlagToken(tok) {
  const s = String(tok ?? '');
  if (!s.startsWith('-')) return false;
  if (KNOWN_CLI_FLAGS.has(s)) return true;
  const eq = s.indexOf('=');
  return eq > 2 && KNOWN_CLI_FLAGS.has(s.slice(0, eq));
}

export function normalizeCliMode(raw) {
  const k = String(raw || '').trim().toLowerCase();
  return MODE_ALIASES[k] || null;
}

export function parseVoolCliArgs(rawArgv = []) {
  const argv = Array.isArray(rawArgv) ? rawArgv.map((a) => String(a ?? '')) : [];
  const out = {
    subcommand: null,
    explicitSubcommand: false,
    subArgs: [],
    prompt: null,
    explicitQueryFlag: false,
    json: false,
    jsonl: false,
    cwd: null,
    scratch: false,
    permissionMode: 'standard', // 'strict' | 'standard' | 'workspace_yolo' | 'host_yolo'
    explicitPermissionFlag: false,
    yesWorkspace: false,
    fullYolo: false,
    strict: false,
    mode: null, // 'mind' | 'hybrid' | 'local' | 'byok'
    model: null,
    resume: null, // null | true | '<chat_id>'
    pull: false,
    consentYes: false,
    noOpen: false,
    noWait: false,
    printUrl: false,
    tier: null,
    email: null,
    port: null,
    useOsAppData: null,
    profileDir: null,
    fromDir: null,
    dryRun: false,
    apply: false,
    includeQuarantinedDisabled: false,
    noColor: false,
    help: false,
    version: false,
    errors: [],
  };

  const positionals = [];
  let sawPortable = false;
  let sawAppData = false;
  let sawStandard = false;
  let sawWorkspaceYolo = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      out.help = true;
    } else if (arg === '-v' || arg === '--version') {
      out.version = true;
    } else if (arg === '--json') {
      out.json = true;
    } else if (arg === '--jsonl') {
      out.json = true;
      out.jsonl = true;
    } else if (arg === '--no-color') {
      out.noColor = true;
    } else if (arg === '--scratch') {
      out.scratch = true;
    } else if (arg === '--yes-workspace' || arg === '--yolo') {
      sawWorkspaceYolo = true;
      out.yesWorkspace = true;
      out.permissionMode = 'workspace_yolo';
      out.explicitPermissionFlag = true;
    } else if (arg === '--full-yolo') {
      out.fullYolo = true;
      out.yesWorkspace = true;
      out.permissionMode = 'host_yolo';
      out.explicitPermissionFlag = true;
    } else if (arg === '--strict') {
      out.strict = true;
      out.permissionMode = 'strict';
      out.explicitPermissionFlag = true;
    } else if (arg === '--standard') {
      sawStandard = true;
      out.permissionMode = 'standard';
      out.explicitPermissionFlag = true;
    } else if (arg === '--pull') {
      out.pull = true;
    } else if (arg === '--accept-terms') {
      out.consentYes = true;
    } else if (arg === '--no-open') {
      out.noOpen = true;
    } else if (arg === '--print-url') {
      out.printUrl = true;
      out.noOpen = true;
    } else if (arg === '--no-wait') {
      out.noWait = true;
    } else if (arg === '--tier') {
      if (i + 1 >= argv.length || isKnownCliFlagToken(argv[i + 1])) out.errors.push('--tier requires starter, pro, burst, or a 5-250 USDC amount.');
      else { out.tier = argv[i + 1].trim(); i += 1; }
    } else if (arg.startsWith('--tier=')) {
      out.tier = arg.slice('--tier='.length).trim();
    } else if (arg === '--portable') {
      sawPortable = true;
      out.useOsAppData = false;
    } else if (arg === '--use-os-appdata') {
      sawAppData = true;
      out.useOsAppData = true;
    } else if (arg === '-q' || arg === '--query' || arg === '--prompt') {
      out.explicitQueryFlag = true;
      if (i + 1 < argv.length && !isKnownCliFlagToken(argv[i + 1])) {
        out.prompt = argv[i + 1];
        i += 1;
      } else if (out.prompt === null) {
        out.prompt = '';
      }
    } else if (arg.startsWith('--query=') || arg.startsWith('--prompt=')) {
      out.explicitQueryFlag = true;
      out.prompt = arg.slice(arg.indexOf('=') + 1);
    } else if (arg === '--cwd') {
      if (i + 1 >= argv.length || isKnownCliFlagToken(argv[i + 1])) out.errors.push('--cwd requires a directory path.');
      else {
        out.cwd = argv[i + 1];
        i += 1;
      }
    } else if (arg.startsWith('--cwd=')) {
      out.cwd = arg.slice('--cwd='.length);
    } else if (arg === '--mode') {
      if (i + 1 >= argv.length || isKnownCliFlagToken(argv[i + 1])) {
        out.errors.push('--mode requires a value (mind, hybrid, local, or byok).');
      } else {
        const m = normalizeCliMode(argv[i + 1]);
        if (!m) out.errors.push(`Invalid --mode "${argv[i + 1]}". Expected: mind, hybrid, local, or byok.`);
        else out.mode = m;
        i += 1;
      }
    } else if (arg.startsWith('--mode=')) {
      const m = normalizeCliMode(arg.slice('--mode='.length));
      if (!m) out.errors.push(`Invalid --mode. Expected: mind, hybrid, local, or byok.`);
      else out.mode = m;
    } else if (arg === '--model' || arg === '-m') {
      if (i + 1 >= argv.length || isKnownCliFlagToken(argv[i + 1])) out.errors.push(`${arg} requires a model tag.`);
      else {
        out.model = argv[i + 1].trim();
        i += 1;
      }
    } else if (arg.startsWith('--model=')) {
      out.model = arg.slice('--model='.length).trim();
    } else if (arg === '--resume') {
      if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        out.resume = argv[i + 1].trim();
        i += 1;
      } else {
        out.resume = true;
      }
    } else if (arg.startsWith('--resume=')) {
      out.resume = arg.slice('--resume='.length).trim() || true;
    } else if (arg === '--email') {
      if (i + 1 >= argv.length || isKnownCliFlagToken(argv[i + 1])) out.errors.push('--email requires an email address.');
      else {
        out.email = argv[i + 1].trim();
        i += 1;
      }
    } else if (arg.startsWith('--email=')) {
      out.email = arg.slice('--email='.length).trim();
    } else if (arg === '--port') {
      if (i + 1 >= argv.length || isKnownCliFlagToken(argv[i + 1])) {
        out.errors.push('--port requires an integer 0..65535.');
      } else {
        const p = Number(argv[i + 1]);
        if (!Number.isInteger(p) || p < 0 || p > 65535) out.errors.push('--port requires an integer 0..65535.');
        else out.port = p;
        i += 1;
      }
    } else if (arg.startsWith('--port=')) {
      const p = Number(arg.slice('--port='.length));
      if (!Number.isInteger(p) || p < 0 || p > 65535) out.errors.push('--port requires an integer 0..65535.');
      else out.port = p;
    } else if (arg === '--profile-dir') {
      if (i + 1 >= argv.length || isKnownCliFlagToken(argv[i + 1])) out.errors.push('--profile-dir requires a path.');
      else {
        out.profileDir = argv[i + 1];
        i += 1;
      }
    } else if (arg.startsWith('--profile-dir=')) {
      out.profileDir = arg.slice('--profile-dir='.length);
    } else if (arg === '--from') {
      if (i + 1 >= argv.length || isKnownCliFlagToken(argv[i + 1])) out.errors.push('--from requires a directory path.');
      else { out.fromDir = argv[i + 1]; i += 1; }
    } else if (arg.startsWith('--from=')) {
      out.fromDir = arg.slice('--from='.length);
    } else if (arg === '--dry-run') {
      out.dryRun = true;
    } else if (arg === '--apply') {
      out.apply = true;
    } else if (arg === '--include-quarantined-disabled') {
      out.includeQuarantinedDisabled = true;
    } else if (arg.startsWith('-')) {
      out.errors.push(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  if (sawPortable && sawAppData) {
    out.errors.push('Conflicting flags: choose either --portable or --use-os-appdata, not both.');
  }
  if ([out.fullYolo, sawWorkspaceYolo, out.strict, sawStandard].filter(Boolean).length > 1) {
    out.errors.push('Conflicting permission flags: choose at most one of --strict, --standard, --yes-workspace, or --full-yolo.');
  }
  if (out.scratch && out.cwd) {
    out.errors.push('Conflicting workspace flags: choose either --scratch or --cwd <path>, not both.');
  }
  if (out.dryRun && out.apply) {
    out.errors.push('Conflicting migration flags: choose either --dry-run or --apply, not both.');
  }

  if (out.explicitQueryFlag) {
    const extra = positionals.join(' ').trim();
    out.prompt = [out.prompt, extra].filter(Boolean).join(' ').trim();
    out.subcommand = 'oneshot';
    return out;
  }

  if (positionals.length > 0) {
    const first = positionals[0].toLowerCase();
    if (KNOWN_SUBCOMMANDS.has(first)) {
      out.subcommand = first;
      out.explicitSubcommand = true;
      out.subArgs = positionals.slice(1);
      if (first === 'help') out.help = true;
      if (first === 'version') out.version = true;
      return out;
    }
    if (/^(?:https?:\/\/\S*[?&#]gift=)?VOOL-GIFT-[A-Za-z0-9-]{4,}$/i.test(positionals[0].trim())) {
      out.subcommand = 'gift';
      out.explicitSubcommand = true;
      out.subArgs = positionals.map((p) => p.trim());
      return out;
    }
    out.subcommand = 'oneshot';
    out.prompt = positionals.join(' ').trim();
    return out;
  }

  out.subcommand = 'chat';
  return out;
}

export function parseSparkTierSelection(subArgs = [], explicitTier = null) {
  const rest = Array.isArray(subArgs) ? subArgs.filter((x) => x !== '--no-wait' && x !== '--no-open') : [];
  const raw = String(explicitTier || rest[0] || '').trim().toLowerCase().replace(/^\$/, '');
  if (!raw) return { ok: true, tier: 'pro', amount_usdc: null };
  if (raw === 'starter' || raw === 'pro' || raw === 'burst') return { ok: true, tier: raw, amount_usdc: null };
  const numCand = raw === 'custom' ? String(rest[1] || '').trim().replace(/^\$/, '') : raw;
  if (/^\d+(?:\.\d{1,2})?$/.test(numCand)) {
    const amt = Math.round(Number(numCand) * 100) / 100;
    if (amt >= 5 && amt <= 250) return { ok: true, tier: 'custom', amount_usdc: amt };
    return { ok: false, error: 'Custom VOOL Spark amount must be between 5 and 250 USDC.' };
  }
  return { ok: false, error: `Invalid VOOL Spark tier "${raw}". Expected: starter, pro, burst, or <5..250> USDC.` };
}

export function shouldAutoOpenSparkBrowser({ stdin = null, env = process.env, args = {} } = {}) {
  return Boolean(stdin?.isTTY && !env?.SSH_CONNECTION && !env?.SSH_TTY && !args?.noOpen && !args?.json);
}

export function formatVoolCliHelp() {
  return [
    `VOOL CLI v${APP_VERSION} — Zero-Dependency Local + Cloud AI Workstation (macOS · Windows · Linux · SSH)`,
    '',
    'USAGE',
    '  vool                              Start interactive REPL (auto-runs 4-choice wizard on first boot)',
    '  vool chat [--cwd <dir>]           Interactive TUI / REPL bound to governed workspace',
    '  vool -q "<prompt>"                One-shot turn (supports piped stdin: git diff | vool -q "review")',
    '  vool "<prompt>"                   Shorthand one-shot turn',
    '  vool web [open|status|stop]       Start local web workbench daemon and open/print authenticated URL',
    '  vool setup                        Run the 4-choice Zero-Jargon Hardware & Provider Wizard',
    '  vool spark [status|buy|pair|otp]  VOOL Spark balance, buy/pair [starter|pro|burst|<usdc>], OTP & Gift Cards',
    '  vool gift [VOOL-GIFT-...]         Preview & redeem a VOOL Spark Gift Card into OS Keychain',
    '  vool gear [--pull]                Inspect CPU/RAM/GPU 3-Gear tier & pull recommended local Champion',
    '  vool migrate [source] [--apply]   Scan & import OpenClaw, Hermes, Claude, or Codex memories, skills, MCPs & keys',
    '  vool status [--json]              Check Desktop link, Keychain, PQ-TLS, 3-Gear hardware & active providers',
    '',
    'OPTIONS',
    '  -q, --query <text>       Run non-REPL one-shot prompt (exit 0 on success, non-zero on failure/denial)',
    '  --json, --jsonl          Stream structured JSONL events + final sanitized turn receipt to stdout',
    '  --mode <mode>            Select mode: mind | hybrid | local | byok',
    '  -m, --model <tag>        Pin explicit model tag (e.g. qwen3.5:9b)',
    '  --cwd <dir>              Bind explicit project folder as governed workspace root',
    '  --scratch                Use isolated managed scratchpad instead of current directory',
    '  --yolo, --yes-workspace  Auto-approve governed workspace edits/vault deletes/sandbox commands for this chat',
    '  --full-yolo              Auto-approve workspace mutations and host shell commands for this chat only',
    '  --standard               Use standard per-action approval prompts for governed mutations',
    '  --strict                 Require explicit human approval on every tool mutation or shell command',
    '  --no-open                Print VOOL Spark or Web Workbench URL without launching a local browser',
    '  --print-url              Print authenticated local Web Workbench URL on stdout without opening browser',
    '  --resume [chat_id]       Resume most recent chat (or specific chat ID)',
    '  --no-color               Disable ANSI colors (also respects NO_COLOR=1 and non-TTY pipes)',
    '  -h, --help               Show this help guide',
    '  -v, --version            Print VOOL CLI version',
    '',
    'INTERACTIVE REPL SHORTCUTS',
    '  /mode <mind|hybrid|local|byok>  /model [tag]  /gear  /spark [buy|pair|otp]  /gift [VOOL-GIFT-...]',
    '  /perm <strict|standard|yolo|full-yolo>  /resume  /new  /help  /exit  (1st Ctrl+C cancels turn; 2nd exits)',
  ].join('\n');
}
