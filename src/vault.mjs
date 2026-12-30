import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso } from './db.mjs';
import {
  resolveConfinedPath,
  safeReadBytes,
  safeWriteBytes,
  sha256Buffer,
  WorkspaceError,
} from './workspace.mjs';

export class RecoveryVault {
  constructor({ db, vaultDir, unlinkImpl = null }) {
    this.db = db;
    this.vaultDir = path.resolve(vaultDir);
    this.unlinkImpl = typeof unlinkImpl === 'function' ? unlinkImpl : fs.unlinkSync;
  }

  #ensureVaultDir() {
    fs.mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 });
  }

  /**
   * Executes an approved governed deletion:
   * 1. Revalidates target inside workspaceRoot and verifies preimage SHA-256.
   * 2. Atomically archives exact bytes to <profile>/vault/<deletion_id>.bin and verifies vault SHA-256.
   * 3. Records durable SQLite metadata.
   * 4. Unlinks target and verifies absence on disk.
   */
  deleteFile({ ownerId, chatId, turnId, planId, workspaceRoot, relativePath, expectedSha256 }) {
    const read = safeReadBytes(workspaceRoot, relativePath, { maxBytes: 50 * 1024 * 1024 });
    if (!expectedSha256 || read.sha256 !== expectedSha256) {
      throw new WorkspaceError(
        'preimage_mismatch',
        `File "${read.relative_path}" changed before deletion (expected ${expectedSha256}, observed ${read.sha256}).`,
      );
    }

    this.#ensureVaultDir();
    const deletionId = newId('del');
    const vaultFile = path.join(this.vaultDir, `${deletionId}.bin`);
    const fd = fs.openSync(
      vaultFile,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    try {
      fs.writeFileSync(fd, read.buffer);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    // Verify vault archive integrity before unlinking live file
    const vaultCheck = sha256Buffer(fs.readFileSync(vaultFile));
    if (vaultCheck !== read.sha256) {
      try {
        fs.unlinkSync(vaultFile);
      } catch {
        // ignore
      }
      throw new WorkspaceError('vault_integrity_failed', 'Failed to verify exact backup bytes in recovery vault.');
    }

    const deletedAt = nowIso();
    // Write-ahead pending_unlink row BEFORE unlinkImpl so crash mid-unlink reconciles deterministically on boot
    this.db.db
      .prepare(
        `INSERT INTO deleted_files (
          id, owner_id, chat_id, turn_id, plan_id,
          workspace_root, canonical_path, relative_path,
          size_bytes, sha256, file_mode, vault_file, status, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_unlink', ?)`,
      )
      .run(
        deletionId,
        ownerId,
        chatId,
        turnId,
        planId || null,
        read.workspace_root,
        read.canonical_path,
        read.relative_path,
        read.size_bytes,
        read.sha256,
        read.mode ?? null,
        vaultFile,
        deletedAt,
      );

    try {
      this.unlinkImpl(read.canonical_path);
    } catch (unlinkErr) {
      try { this.db.db.prepare('DELETE FROM deleted_files WHERE id = ?').run(deletionId); } catch {}
      try { fs.rmSync(vaultFile, { force: true }); } catch {}
      const errCode = typeof unlinkErr?.code === 'string' && unlinkErr.code ? unlinkErr.code : 'delete_failed';
      const isLockErr = errCode === 'EBUSY' || errCode === 'EPERM' || errCode === 'EACCES';
      const safeMsg = isLockErr
        ? `Cannot delete "${read.relative_path}" (${errCode}): file is currently open or locked by another process.`
        : `Cannot delete "${read.relative_path}" (${errCode}).`;
      throw new WorkspaceError(errCode, safeMsg, {
        relative_path: read.relative_path,
        os_error_code: errCode,
      });
    }

    const after = resolveConfinedPath(workspaceRoot, read.relative_path, { allowMissingLeaf: true });
    if (after.exists) {
      try { this.db.db.prepare('DELETE FROM deleted_files WHERE id = ?').run(deletionId); } catch {}
      try { fs.rmSync(vaultFile, { force: true }); } catch {}
      throw new WorkspaceError('delete_verification_failed', `Target "${read.relative_path}" still exists after unlink.`);
    }

    try {
      this.db.db
        .prepare("UPDATE deleted_files SET status = 'deleted' WHERE id = ?")
        .run(deletionId);
    } catch (dbErr) {
      try {
        fs.copyFileSync(vaultFile, read.canonical_path);
        if (read.mode != null) fs.chmodSync(read.canonical_path, read.mode);
        this.db.db.prepare('DELETE FROM deleted_files WHERE id = ?').run(deletionId);
        fs.rmSync(vaultFile, { force: true });
      } catch {}
      throw dbErr;
    }

    return {
      deletion_id: deletionId,
      relative_path: read.relative_path,
      canonical_path: read.canonical_path,
      size_bytes: read.size_bytes,
      sha256: read.sha256,
      deleted_at: deletedAt,
      verified_absent: true,
      recoverable: true,
    };
  }

  /**
   * Resolves a named restore target WITHOUT falling back to generic undo or unrelated deletions.
   * Refuses cleanly if:
   * - path escapes workspace or crosses symlinks
   * - target currently exists (conflict — existing bytes preserved!)
   * - zero matching recorded deletions exist
   * - multiple active deletions match without an explicit deletion_id (ambiguous)
   * - vault blob is missing or corrupt
   */
  resolveRestoreCandidate({ ownerId, workspaceRoot, rawPath, deletionId = null }) {
    const info = resolveConfinedPath(workspaceRoot, rawPath, { allowMissingLeaf: true });
    if (info.exists) {
      throw new WorkspaceError(
        'restore_conflict_exists',
        `Cannot restore "${info.relative_path}" because a file or directory already exists at that path. Existing bytes were preserved unchanged.`,
        { relative_path: info.relative_path },
      );
    }

    const isCaseInsensitiveFs = process.platform === 'win32' || process.platform === 'darwin';
    let rows;
    if (deletionId) {
      rows = this.db.db
        .prepare(
          `SELECT * FROM deleted_files
           WHERE id = ? AND owner_id = ? AND workspace_root = ? AND canonical_path = ? AND restored_at IS NULL
             AND COALESCE(status, 'deleted') = 'deleted'`,
        )
        .all(deletionId, ownerId, info.workspace_root, info.canonical_path);
      if (rows.length === 0 && isCaseInsensitiveFs) {
        rows = this.db.db
          .prepare(
            `SELECT * FROM deleted_files
             WHERE id = ? AND owner_id = ? AND workspace_root = ? COLLATE NOCASE AND canonical_path = ? COLLATE NOCASE AND restored_at IS NULL
               AND COALESCE(status, 'deleted') = 'deleted'`,
          )
          .all(deletionId, ownerId, info.workspace_root, info.canonical_path);
      }
    } else {
      rows = this.db.db
        .prepare(
          `SELECT * FROM deleted_files
           WHERE owner_id = ? AND workspace_root = ? AND canonical_path = ? AND restored_at IS NULL
             AND COALESCE(status, 'deleted') = 'deleted'
           ORDER BY deleted_at DESC`,
        )
        .all(ownerId, info.workspace_root, info.canonical_path);
      if (rows.length === 0 && isCaseInsensitiveFs) {
        rows = this.db.db
          .prepare(
            `SELECT * FROM deleted_files
             WHERE owner_id = ? AND workspace_root = ? COLLATE NOCASE AND canonical_path = ? COLLATE NOCASE AND restored_at IS NULL
               AND COALESCE(status, 'deleted') = 'deleted'
             ORDER BY deleted_at DESC`,
          )
          .all(ownerId, info.workspace_root, info.canonical_path);
      }
    }

    if (rows.length === 0) {
      const hint = deletionId
        ? `No recoverable deletion record matches deletion_id "${deletionId}" for "${info.relative_path}" in this workspace. Omit deletion_id to resolve by exact path if a single record exists. No files were modified or removed.`
        : `No recoverable deletion record matches "${info.relative_path}" in this workspace. No files were modified or removed.`;
      throw new WorkspaceError('no_matching_deletion', hint, {
        relative_path: info.relative_path,
        ...(deletionId ? { requested_deletion_id: deletionId } : {}),
        file_modified: false,
      });
    }

    if (rows.length > 1) {
      throw new WorkspaceError(
        'ambiguous_deletions',
        `Multiple recorded deletions match "${info.relative_path}". Specify an exact deletion_id to restore.`,
        {
          relative_path: info.relative_path,
          candidates: rows.map((r) => ({
            deletion_id: r.id,
            relative_path: r.relative_path,
            size_bytes: r.size_bytes,
            sha256: r.sha256,
            deleted_at: r.deleted_at,
          })),
        },
      );
    }

    const record = rows[0];
    if (!fs.existsSync(record.vault_file)) {
      throw new WorkspaceError(
        'vault_blob_missing',
        `Recovery archive for deletion ${record.id} ("${record.relative_path}") is missing.`,
      );
    }
    const blob = fs.readFileSync(record.vault_file);
    const actualSha = sha256Buffer(blob);
    if (actualSha !== record.sha256 || blob.length !== record.size_bytes) {
      throw new WorkspaceError(
        'vault_blob_corrupt',
        `Recovery archive integrity check failed for deletion ${record.id}. Refusing restore.`,
      );
    }

    return {
      deletion_id: record.id,
      workspace_root: record.workspace_root,
      canonical_path: record.canonical_path,
      relative_path: record.relative_path,
      size_bytes: record.size_bytes,
      sha256: record.sha256,
      deleted_at: record.deleted_at,
      vault_file: record.vault_file,
    };
  }

  /**
   * Executes an approved named restore using exact vault bytes and post-write SHA-256 verification.
   */
  restoreFile({ ownerId, turnId, planId, workspaceRoot, relativePath, deletionId }) {
    const candidate = this.resolveRestoreCandidate({
      ownerId,
      workspaceRoot,
      rawPath: relativePath,
      deletionId,
    });
    const blob = fs.readFileSync(candidate.vault_file);
    const written = safeWriteBytes(workspaceRoot, candidate.relative_path, blob, {
      mode: 'create_only',
    });
    if (written.sha256 !== candidate.sha256 || written.size_bytes !== candidate.size_bytes) {
      throw new WorkspaceError('restore_verification_failed', 'Restored bytes did not match recorded SHA-256.');
    }

    const restoredAt = nowIso();
    this.db.db
      .prepare(
        `UPDATE deleted_files
         SET restored_at = ?, restored_by_turn_id = ?, restored_plan_id = ?
         WHERE id = ?`,
      )
      .run(restoredAt, turnId, planId || null, candidate.deletion_id);

    return {
      deletion_id: candidate.deletion_id,
      relative_path: written.relative_path,
      canonical_path: written.canonical_path,
      size_bytes: written.size_bytes,
      sha256: written.sha256,
      restored_at: restoredAt,
      byte_identical: true,
      separate_content_read_performed: false,
    };
  }

  listDeletions({ ownerId, workspaceRoot }) {
    let canonicalRoot = workspaceRoot ? path.resolve(String(workspaceRoot)) : '';
    if (canonicalRoot && fs.existsSync(canonicalRoot)) {
      try { canonicalRoot = fs.realpathSync.native(canonicalRoot); } catch {}
    }
    let rows = this.db.db
      .prepare(
        `SELECT id, relative_path, size_bytes, sha256, deleted_at, restored_at
         FROM deleted_files
         WHERE owner_id = ? AND workspace_root = ? AND COALESCE(status, 'deleted') = 'deleted'
         ORDER BY deleted_at DESC`,
      )
      .all(ownerId, canonicalRoot);
    if (rows.length === 0 && (process.platform === 'win32' || process.platform === 'darwin')) {
      rows = this.db.db
        .prepare(
          `SELECT id, relative_path, size_bytes, sha256, deleted_at, restored_at
           FROM deleted_files
           WHERE owner_id = ? AND workspace_root = ? COLLATE NOCASE AND COALESCE(status, 'deleted') = 'deleted'
           ORDER BY deleted_at DESC`,
        )
        .all(ownerId, canonicalRoot);
    }
    return rows.map((r) => ({ ...r }));
  }
}
