import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import {
  extractArchiveStructured,
  extractDocxText,
  extractPptxText,
  extractXlsxStructured,
  extractXlsxText,
} from './doc_formats.mjs';

export const DEFAULT_WORKER_OFFLOAD_BYTES = 32 * 1024;
export const COMPRESSED_WORKER_OFFLOAD_BYTES = 4 * 1024;
export const DEFAULT_UNCOMPRESSED_OFFLOAD_BYTES = 256 * 1024;
export const ARCHIVE_WORKER_TIMEOUT_MS = 15_000;

const COMPRESSED_EXTENSION_RE = /\.(?:zip|gz|tgz|tar\.gz|xlsx|docx|pptx|odt)$/i;

function isCompressedArchivePayload(buf, filename = '', taskKind = 'archive') {
  if (taskKind !== 'archive') return true;
  if (COMPRESSED_EXTENSION_RE.test(String(filename || '').trim())) return true;
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  // GZIP (1f 8b) or ZIP (50 4b 03 04 / 50 4b 05 06)
  if (buf[0] === 0x1f && buf[1] === 0x8b) return true;
  if (buf[0] === 0x50 && buf[1] === 0x4b) return true;
  return false;
}

function runExtractionTaskSync(buf, filename = '', taskKind = 'archive') {
  if (taskKind === 'xlsx') return extractXlsxText(buf);
  if (taskKind === 'xlsx_structured') return extractXlsxStructured(buf);
  if (taskKind === 'docx') return extractDocxText(buf);
  if (taskKind === 'pptx') return extractPptxText(buf);
  return extractArchiveStructured(buf, filename);
}

if (!isMainThread && parentPort) {
  try {
    const buf = Buffer.from(workerData?.buf || []);
    const filename = typeof workerData?.filename === 'string' ? workerData.filename : '';
    const taskKind = typeof workerData?.taskKind === 'string' ? workerData.taskKind : 'archive';
    const result = runExtractionTaskSync(buf, filename, taskKind);
    parentPort.postMessage({ ok: true, result });
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: err?.message || 'Archive worker extraction failed.',
    });
  }
}

export async function extractOoxmlOrArchiveAsync(
  buf,
  filename = '',
  taskKind = 'archive',
  {
    offloadThresholdBytes = DEFAULT_WORKER_OFFLOAD_BYTES,
    compressedOffloadBytes = COMPRESSED_WORKER_OFFLOAD_BYTES,
    timeoutMs = ARCHIVE_WORKER_TIMEOUT_MS,
    onOffloadMode = null,
  } = {},
) {
  const isCompressed = isCompressedArchivePayload(buf, filename, taskKind);
  // Never trust GZIP ISIZE trailers or ZIP Central Directory uncompSize headers:
  // offload all compressed archives >= 4 KiB (and any compressed deflate/gzip payload with valid magic >= 64 B)
  const shouldOffload =
    Buffer.isBuffer(buf) &&
    (isCompressed
      ? buf.length >= Math.min(offloadThresholdBytes, compressedOffloadBytes) || buf.length >= 64
      : buf.length >= offloadThresholdBytes);

  if (!shouldOffload) {
    onOffloadMode?.('inline');
    return runExtractionTaskSync(buf, filename, taskKind);
  }
  onOffloadMode?.('worker_thread');
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(val);
    };
    try {
      const copy = new Uint8Array(buf.length);
      copy.set(buf);
      const worker = new Worker(new URL('./archive_worker.mjs', import.meta.url), {
        workerData: { buf: copy, filename: String(filename || ''), taskKind },
        transferList: [copy.buffer],
        resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 48 },
      });
      const boundedTimeout = Math.max(1000, Math.min(60_000, Number(timeoutMs) || ARCHIVE_WORKER_TIMEOUT_MS));
      timer = setTimeout(() => {
        worker.terminate().catch(() => {});
        finish({
          ok: false,
          error_code: 'archive_worker_timeout',
          error: `Archive extraction timed out after ${boundedTimeout} ms.`,
        });
      }, boundedTimeout);
      timer.unref?.();
      worker.once('message', (msg) => {
        if (msg && msg.ok && msg.result) {
          finish(msg.result);
        } else {
          finish({ ok: false, error: msg?.error || 'Archive worker failed.' });
        }
        worker.terminate().catch(() => {});
      });
      worker.once('error', (err) => {
        finish({ ok: false, error: err?.message || 'Archive worker error.' });
      });
      worker.once('exit', (code) => {
        if (!settled) {
          finish({
            ok: false,
            error: `Archive worker exited unexpectedly with code ${code}.`,
          });
        }
      });
    } catch {
      finish(runExtractionTaskSync(buf, filename, taskKind));
    }
  });
}

export async function extractArchiveStructuredAsync(buf, filename = '', opts = {}) {
  return extractOoxmlOrArchiveAsync(buf, filename, 'archive', opts);
}
