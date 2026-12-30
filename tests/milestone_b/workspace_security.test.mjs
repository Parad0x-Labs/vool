import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveConfinedPath,
  safeCopyExact,
  safeListDirectory,
  safeReadBytes,
  safeStatPath,
  safeWriteBytes,
  sha256Buffer,
  WorkspaceError,
} from '../../src/workspace.mjs';

test('workspace confinement allows valid inside paths including Unicode and exact CRLF/binary copy, and blocks all escape vectors', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-ws-sec-'));
  const wsRoot = path.join(base, 'space');
  const siblingPrefix = path.join(base, 'space-sibling');
  const outsideSecret = path.join(base, 'secret.txt');
  fs.mkdirSync(wsRoot, { recursive: true });
  fs.mkdirSync(siblingPrefix, { recursive: true });
  fs.writeFileSync(outsideSecret, 'TOP-SECRET-OUTSIDE');
  fs.writeFileSync(path.join(siblingPrefix, 'sib.txt'), 'SIBLING-DATA');

  try {
    // 1. Positive controls: nested create, Unicode Lithuanian/German/CJK filename, CRLF & binary copy
    const unicodeRel = 'Atsargiai_ÄÖÜ/žinutė_テスト.txt';
    const crlfBytes = Buffer.from('line1\r\nline2\r\n', 'utf8');
    const created = safeWriteBytes(wsRoot, unicodeRel, crlfBytes, { mode: 'create_only' });
    assert.equal(created.size_bytes, crlfBytes.length);
    assert.equal(created.sha256, sha256Buffer(crlfBytes));

    const readBack = safeReadBytes(wsRoot, unicodeRel);
    assert.deepEqual(readBack.buffer, crlfBytes);

    // Binary file exact copy (non-UTF8 bytes must survive untouched!)
    const binBuf = Buffer.from([0x00, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    safeWriteBytes(wsRoot, 'raw.bin', binBuf, { mode: 'create_only' });
    const copied = safeCopyExact(wsRoot, 'raw.bin', 'backup/raw_copy.bin');
    assert.equal(copied.byte_identical, true);
    assert.equal(copied.sha256, sha256Buffer(binBuf));
    assert.deepEqual(safeReadBytes(wsRoot, 'backup/raw_copy.bin').buffer, binBuf);

    // 2. Negative control: parent traversal (..)
    assert.throws(() => resolveConfinedPath(wsRoot, '../secret.txt'), (e) => e instanceof WorkspaceError && e.code === 'path_outside_workspace');
    assert.throws(() => safeReadBytes(wsRoot, 'backup/../../secret.txt'), (e) => e instanceof WorkspaceError && e.code === 'path_outside_workspace');

    // 3. Negative control: absolute outside path & prefix-collision sibling (<root>-sibling)
    assert.throws(() => safeReadBytes(wsRoot, outsideSecret), (e) => e instanceof WorkspaceError && e.code === 'path_outside_workspace');
    assert.throws(() => safeReadBytes(wsRoot, path.join(siblingPrefix, 'sib.txt')), (e) => e instanceof WorkspaceError && e.code === 'path_outside_workspace');
    assert.throws(() => safeWriteBytes(wsRoot, path.join(siblingPrefix, 'leak.txt'), 'x'), (e) => e instanceof WorkspaceError && e.code === 'path_outside_workspace');
    assert.equal(fs.existsSync(path.join(siblingPrefix, 'leak.txt')), false);

    // 4. Negative control: symlink inside root pointing to outside file
    const linkFile = path.join(wsRoot, 'evil_link.txt');
    let hasFileSymlink = false;
    try {
      fs.symlinkSync(outsideSecret, linkFile);
      hasFileSymlink = true;
    } catch (err) {
      if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
    }
    if (hasFileSymlink) {
      assert.throws(() => safeReadBytes(wsRoot, 'evil_link.txt'), (e) => e instanceof WorkspaceError && e.code === 'symlink_not_allowed');
      assert.throws(() => safeStatPath(wsRoot, 'evil_link.txt'), (e) => e instanceof WorkspaceError && e.code === 'symlink_not_allowed');
      assert.throws(() => safeWriteBytes(wsRoot, 'evil_link.txt', 'overwrite', { mode: 'overwrite', expectedSha256: 'abc' }), (e) => e instanceof WorkspaceError && e.code === 'symlink_not_allowed');
    }

    // 5. Negative control: symlink ancestor directory pointing outside root
    const linkDir = path.join(wsRoot, 'evil_dir');
    let hasDirSymlink = false;
    try {
      fs.symlinkSync(siblingPrefix, linkDir);
      hasDirSymlink = true;
    } catch (err) {
      if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
      try {
        fs.symlinkSync(siblingPrefix, linkDir, 'junction');
        hasDirSymlink = true;
      } catch (e2) {
        if (e2?.code !== 'EPERM') throw e2;
      }
    }
    if (hasDirSymlink) {
      assert.throws(() => safeWriteBytes(wsRoot, 'evil_dir/escape.txt', 'pwn'), (e) => e instanceof WorkspaceError && e.code === 'symlink_not_allowed');
      assert.equal(fs.existsSync(path.join(siblingPrefix, 'escape.txt')), false);
    }

    // Listing marks symlinks blocked without following them
    const listed = safeListDirectory(wsRoot, '.');
    if (hasFileSymlink) {
      assert.equal(listed.entries.find((e) => e.name === 'evil_link.txt')?.type, 'symlink_blocked');
    } else if (hasDirSymlink) {
      assert.equal(listed.entries.find((e) => e.name === 'evil_dir')?.type, 'symlink_blocked');
    }

    // 6. Negative controls: BOTH copy operands checked BEFORE any read
    assert.throws(() => safeCopyExact(wsRoot, 'raw.bin', path.join(siblingPrefix, 'escaped.bin')), (e) => e instanceof WorkspaceError && e.code === 'path_outside_workspace');
    assert.throws(() => safeCopyExact(wsRoot, outsideSecret, 'stolen.txt'), (e) => e instanceof WorkspaceError && e.code === 'path_outside_workspace');
    if (hasFileSymlink) {
      assert.throws(() => safeCopyExact(wsRoot, 'evil_link.txt', 'stolen2.txt'), (e) => e instanceof WorkspaceError && e.code === 'symlink_not_allowed');
    }
    assert.equal(fs.existsSync(path.join(wsRoot, 'stolen.txt')), false);
    assert.equal(fs.existsSync(path.join(wsRoot, 'stolen2.txt')), false);

    // 7. Negative controls: leading/trailing segment whitespace (" Harbor010"), file:// URI, %2F, NUL
    assert.throws(() => resolveConfinedPath(wsRoot, ' Harbor010/readings.json'), (e) => e instanceof WorkspaceError && e.code === 'invalid_path_segment');
    assert.throws(() => resolveConfinedPath(wsRoot, 'file:///etc/passwd'), (e) => e instanceof WorkspaceError && e.code === 'invalid_path');
    assert.throws(() => resolveConfinedPath(wsRoot, 'sub%2F..%2Fsecret.txt'), (e) => e instanceof WorkspaceError && e.code === 'invalid_path');
    assert.throws(() => resolveConfinedPath(wsRoot, 'bad\0name.txt'), (e) => e instanceof WorkspaceError && e.code === 'invalid_path');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
