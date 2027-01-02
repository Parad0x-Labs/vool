#!/usr/bin/env node
/**
 * VOOL CLI v1.2 (`vool`) — Zero-Dependency Cross-Platform Terminal & Headless SSH Entrypoint (`< 400` LOC)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { APP_VERSION, isSupportedNodeVersion, REPO_ROOT } from '../src/config.mjs';
import { createAnsiUi, sanitizeTerminalText } from '../src/cli/cli_ansi_ui.mjs';
import { formatVoolCliHelp, parseVoolCliArgs } from '../src/cli/cli_args.mjs';
import { runVoolMigrateCommand } from '../src/cli/cli_migrate.mjs';
import { runInteractiveRepl, runOneShotCli } from '../src/cli/cli_repl.mjs';
import {
  runFirstRunSetupWizard,
  runGiftRedeemCommand,
  runVoolDoctorCommand,
  runVoolGearCommand,
  runVoolSparkCommand,
} from '../src/cli/cli_spark_and_setup.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const _origEmitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const msg = typeof warning === 'string' ? warning : warning?.message || '';
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type || warning?.name || '';
  if (type === 'ExperimentalWarning' && /SQLite/i.test(msg)) return;
  return _origEmitWarning.call(this, warning, ...rest);
};

export function resolveBundledSiblingNode(binDir = __dirname, { platform = process.platform, env = process.env } = {}) {
  const candidates =
    platform === 'win32'
      ? [
          path.win32.resolve(binDir, '..', 'vool-goblin-node.exe'),
          path.win32.resolve(binDir, '..', '..', '..', 'vool-goblin-node.exe'),
          env?.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'VOOL', 'vool-goblin-node.exe') : '',
        ]
      : [
          path.resolve(binDir, '..', '..', '..', '..', 'MacOS', 'vool-goblin-node'),
          path.resolve(binDir, '..', '..', '..', '..', 'MacOS', 'vool-goblin-node-aarch64-apple-darwin'),
          path.resolve(binDir, '..', '..', '..', '..', 'MacOS', 'vool-goblin-node-x86_64-apple-darwin'),
          path.resolve(binDir, '..', '..', '..', '..', 'bin', 'vool-goblin-node'),
          path.resolve(binDir, '..', '..', '..', 'MacOS', 'vool-goblin-node'),
          path.resolve(binDir, '..', '..', '..', 'vool-goblin-node'),
          path.resolve(binDir, '..', '..', 'vool-goblin-node'),
        ];
  for (const cand of candidates) {
    if (!cand) continue;
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch {}
  }
  return null;
}

function safeRealpath(targetPath) {
  try { return fs.realpathSync.native(targetPath); } catch {}
  try { return fs.realpathSync(targetPath); } catch {}
  return null;
}

export function isVoolCliDirectMain(metaUrl = import.meta.url, argv1 = process.argv[1], platform = process.platform) {
  if (!argv1) return false;
  if (platform === 'win32' && process.platform !== 'win32') {
    const normWin = path.win32.resolve(String(argv1)).replace(/\\/g, '/').replace(/^\/+/, '');
    return String(metaUrl).toLowerCase() === `file:///${normWin}`.toLowerCase();
  }
  const selfPath = fileURLToPath(metaUrl);
  const selfReal = safeRealpath(selfPath) || path.resolve(selfPath);
  const argReal = safeRealpath(path.resolve(argv1));
  if (argReal) {
    return platform === 'win32' ? selfReal.toLowerCase() === argReal.toLowerCase() : selfReal === argReal;
  }
  const fb = pathToFileURL(path.resolve(argv1)).href;
  return platform === 'win32' ? metaUrl.toLowerCase() === fb.toLowerCase() : metaUrl === fb;
}

export async function runVoolCli(
  rawArgv = process.argv.slice(2),
  {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    cwd = process.cwd(),
    platform = process.platform,
    repoRoot = REPO_ROOT,
    serverOverrides = null,
  } = {},
) {
  let epipeClosed = false;
  const onStreamErr = (err) => {
    if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) {
      epipeClosed = true;
      return;
    }
    throw err;
  };
  stdout?.on?.('error', onStreamErr);
  stderr?.on?.('error', onStreamErr);

  const safeOutWrite = (stream, chunk) => {
    if (epipeClosed || !stream || stream.destroyed || stream.writableEnded) return false;
    try { return stream.write(chunk); }
    catch (err) {
      if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) { epipeClosed = true; return false; }
      throw err;
    }
  };
  const wrappedStdout = stdout ? Object.create(stdout, { write: { value: (c) => safeOutWrite(stdout, c) } }) : stdout;
  const wrappedStderr = stderr ? Object.create(stderr, { write: { value: (c) => safeOutWrite(stderr, c) } }) : stderr;

  const args = parseVoolCliArgs(rawArgv);
  const ui = createAnsiUi({ stdout: wrappedStdout, stderr: wrappedStderr, stdin, env, noColor: args.noColor, jsonMode: args.json });

  const detachStreamErr = () => {
    stdout?.off?.('error', onStreamErr);
    stderr?.off?.('error', onStreamErr);
  };

  if (args.version) {
    if (args.json) ui.emitJsonl({ type: 'version', version: APP_VERSION });
    else wrappedStdout.write(`vool v${APP_VERSION}\n`);
    ui.reader.detach();
    detachStreamErr();
    return 0;
  }

  if (args.help) {
    wrappedStdout.write(`${formatVoolCliHelp()}\n`);
    ui.reader.detach();
    detachStreamErr();
    return 0;
  }

  if (args.errors.length > 0) {
    for (const errMsg of args.errors) wrappedStderr.write(`${ui.errStyle.red('[ERROR]')} ${sanitizeTerminalText(errMsg, { singleLine: true })}\n`);
    wrappedStderr.write("Run 'vool --help' for usage.\n");
    ui.reader.detach();
    detachStreamErr();
    return 2;
  }

  const effectiveSub =
    args.subcommand === 'chat' && !args.explicitSubcommand && !(stdin?.isTTY || env?.VOOL_CLI_FORCE_TTY === '1')
      ? 'oneshot'
      : args.subcommand;

  let bridge = null;
  const onSignalTerminate = () => {
    if (bridge) bridge.close().finally(() => process.exit(130));
    else process.exit(130);
  };
  process.once('SIGTERM', onSignalTerminate);

  try {
    if (effectiveSub === 'web') {
      const { runVoolWebCommand } = await import('../src/cli/cli_web.mjs');
      return await runVoolWebCommand({ args, env, platform, repoRoot, ui });
    }
    const { connectOrSpawnGoblinDaemon } = await import('../src/cli/cli_daemon_bridge.mjs');
    bridge = await connectOrSpawnGoblinDaemon({ args, env, platform, repoRoot, serverOverrides });

    if (effectiveSub === 'setup') return (await runFirstRunSetupWizard({ bridge, ui })).configured ? 0 : 1;
    if (effectiveSub === 'gear') return await runVoolGearCommand({ bridge, args, ui });
    if (effectiveSub === 'migrate') return await runVoolMigrateCommand({ bridge, args, ui, cwd });
    if (effectiveSub === 'spark') return await runVoolSparkCommand({ bridge, args, ui, env });
    if (effectiveSub === 'gift') {
      const codeArg = String(args.subArgs[0] || '').toLowerCase() === 'redeem' ? args.subArgs[1] || null : args.subArgs[0] || null;
      return await runGiftRedeemCommand({ bridge, rawCodeArg: codeArg, ui, args });
    }
    if (effectiveSub === 'status' || effectiveSub === 'doctor') return await runVoolDoctorCommand({ bridge, args, ui });
    if (effectiveSub === 'oneshot') return await runOneShotCli({ bridge, args, cwd, env, ui });
    return await runInteractiveRepl({ bridge, args, cwd, env, ui });
  } catch (err) {
    ui.stopSpinner();
    if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED' || err.code === 'cli_user_exit')) return 0;
    const msg = sanitizeTerminalText(err?.message || String(err), { singleLine: true });
    if (args.json) ui.emitJsonl({ type: 'cli_error', ok: false, error: msg });
    else wrappedStderr.write(`${ui.errStyle.red('[ERROR]')} ${msg}\n`);
    return 1;
  } finally {
    process.off('SIGTERM', onSignalTerminate);
    ui.stopSpinner();
    ui.reader.detach();
    detachStreamErr();
    if (bridge) await bridge.close().catch(() => {});
  }
}

if (isVoolCliDirectMain(import.meta.url, process.argv[1])) {
  if (!isSupportedNodeVersion(process.versions.node) && process.env.GOBLIN_VOOL_REEXEC !== '1') {
    const bundled = resolveBundledSiblingNode(__dirname);
    if (bundled) {
      const re = spawnSync(bundled, ['--no-warnings', __filename, ...process.argv.slice(2)], {
        stdio: 'inherit',
        windowsHide: true,
        env: { ...process.env, GOBLIN_VOOL_REEXEC: '1' },
      });
      process.exit(re.status ?? 1);
    }
  }
  runVoolCli()
    .then((code) => {
      process.stdin.unref?.();
      process.exit(Number.isInteger(code) ? code : 1);
    })
    .catch((err) => {
      process.stderr.write(`[ERROR] ${sanitizeTerminalText(err?.message || String(err), { singleLine: true })}\n`);
      process.exit(1);
    });
}
