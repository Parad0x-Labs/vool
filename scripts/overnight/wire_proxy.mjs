/**
 * Transparent local HTTP proxy between a disposable GOBLIN server and Ollama
 * (`127.0.0.1:11434`). Modifies ZERO request/response bytes; works identically
 * for frozen F004 and candidate F005.
 *
 * Captures exact wire telemetry per /api/chat call:
 * - model, options (num_ctx, temperature, num_predict, seed), think, keep_alive
 * - exact tools & system SHA-256 fingerprints and byte lengths
 * - per-message SHA-256 fingerprints & Longest Common Prefix (LCP) vs previous call
 * - exact Ollama timings/token counters, any exposed cached-token field, and raw
 *   detection of leaked template/role markers (<|im_start|>, <tool_response>).
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { performance } from 'node:perf_hooks';

function sha256(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function stableJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(stableJson).join(',') + ']';
  const keys = Object.keys(val).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableJson(val[k])).join(',') + '}';
}

function serializeMsgForPrefix(m) {
  return stableJson({
    role: m?.role ?? null,
    content: typeof m?.content === 'string' ? m.content : m?.content ?? null,
    name: m?.name ?? null,
    tool_call_id: m?.tool_call_id ?? null,
    tool_calls: Array.isArray(m?.tool_calls) ? m.tool_calls : null,
    images_count: Array.isArray(m?.images) ? m.images.length : 0,
  });
}

function computeLcp(prevCall, curr) {
  if (!prevCall) {
    return {
      has_prev: false,
      same_model: null,
      same_tools_sha: null,
      same_system_sha: null,
      same_options_key: null,
      same_think: null,
      lcp_messages: 0,
      lcp_chars: 0,
      prev_total_chars: 0,
      lcp_ratio: null,
      first_diff_index: null,
    };
  }
  const sameModel = prevCall.model === curr.model;
  const sameTools = prevCall.tools_sha256 === curr.tools_sha256;
  const sameSystem = prevCall.system_sha256 === curr.system_sha256;
  const sameOpts = prevCall.options_key === curr.options_key;
  const sameThink = prevCall.think === curr.think;

  // Prefix only carries across when model, options, and tools schema stay identical
  let lcpMsgs = 0;
  let lcpChars = 0;
  let firstDiff = null;
  const minLen = Math.min(prevCall._msgSerialized.length, curr._msgSerialized.length);
  if (sameModel && sameTools) {
    for (let i = 0; i < minLen; i++) {
      if (prevCall._msgSerialized[i] === curr._msgSerialized[i]) {
        lcpMsgs += 1;
        lcpChars += curr._msgSerialized[i].length;
      } else {
        firstDiff = i;
        // Count common character prefix inside first diverging message for finer insight
        const a = prevCall._msgSerialized[i];
        const b = curr._msgSerialized[i];
        let j = 0;
        const mlen = Math.min(a.length, b.length);
        while (j < mlen && a.charCodeAt(j) === b.charCodeAt(j)) j += 1;
        lcpChars += j;
        break;
      }
    }
    if (firstDiff === null && prevCall._msgSerialized.length !== curr._msgSerialized.length) {
      firstDiff = minLen;
    }
  } else {
    firstDiff = 0;
  }

  const prevTotalChars = prevCall.messages_total_chars || 0;
  const lcpRatio = prevTotalChars > 0 ? Number((lcpChars / prevTotalChars).toFixed(4)) : null;
  return {
    has_prev: true,
    same_model: sameModel,
    same_tools_sha: sameTools,
    same_system_sha: sameSystem,
    same_options_key: sameOpts,
    same_think: sameThink,
    lcp_messages: lcpMsgs,
    lcp_chars: lcpChars,
    prev_total_chars: prevTotalChars,
    lcp_ratio: lcpRatio,
    first_diff_index: firstDiff,
  };
}

export async function startWireProxy({ targetBaseUrl = 'http://127.0.0.1:11434' } = {}) {
  const target = new URL(targetBaseUrl);
  let callSeq = 0;
  let activeCaseTag = null;
  let prevChatCall = null;
  const allCalls = [];
  const callsByCase = new Map();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const reqBody = Buffer.concat(chunks);
      const isChat = req.method === 'POST' && req.url.split('?')[0] === '/api/chat';
      const t0 = performance.now();

      let parsedReq = null;
      let currRecord = null;
      if (isChat) {
        callSeq += 1;
        try {
          parsedReq = JSON.parse(reqBody.toString('utf8'));
        } catch {
          parsedReq = null;
        }
        const msgs = Array.isArray(parsedReq?.messages) ? parsedReq.messages : [];
        const tools = Array.isArray(parsedReq?.tools) ? parsedReq.tools : [];
        const sysMsg = msgs.find((m) => m?.role === 'system');
        const msgSerialized = msgs.map(serializeMsgForPrefix);
        const toolsSerialized = tools.length ? stableJson(tools) : '';
        const options = parsedReq?.options && typeof parsedReq.options === 'object' ? parsedReq.options : {};
        const optionsKey = stableJson({
          num_ctx: options.num_ctx ?? null,
          temperature: options.temperature ?? null,
          num_predict: options.num_predict ?? null,
          seed: options.seed ?? null,
        });

        currRecord = {
          call_seq: callSeq,
          case_id: activeCaseTag,
          started_at: new Date().toISOString(),
          model: parsedReq?.model ?? null,
          think: parsedReq?.think === undefined ? 'auto_omitted' : parsedReq.think,
          keep_alive: parsedReq?.keep_alive ?? null,
          options: {
            num_ctx: options.num_ctx ?? null,
            temperature: options.temperature ?? null,
            num_predict: options.num_predict ?? null,
            seed: options.seed ?? null,
          },
          options_key: optionsKey,
          tools_count: tools.length,
          tools_bytes: Buffer.byteLength(toolsSerialized, 'utf8'),
          tools_sha256: tools.length ? sha256(toolsSerialized) : 'none',
          system_bytes: sysMsg ? Buffer.byteLength(String(sysMsg.content || ''), 'utf8') : 0,
          system_sha256: sysMsg ? sha256(String(sysMsg.content || '')) : 'none',
          message_count: msgs.length,
          messages_total_chars: msgSerialized.reduce((s, x) => s + x.length, 0),
          message_roles: msgs.map((m) => m?.role || '?'),
          message_hashes: msgSerialized.map((s) => sha256(s).slice(0, 12)),
          _msgSerialized: msgSerialized,
          prefix_vs_prev: null,
          response: {
            http_status: null,
            reported_model: null,
            done_reason: null,
            prompt_eval_count: null,
            eval_count: null,
            load_duration_ms: null,
            prompt_eval_ms: null,
            eval_ms: null,
            total_ms: null,
            wall_ms: null,
            ttft_ms: null,
            raw_cached_tokens: null,
            thinking_chars: 0,
            content_chars: 0,
            tool_calls_count: 0,
            tool_call_names: [],
            raw_thinking_role_markers: false,
            raw_content_role_markers: false,
          },
        };
        currRecord.prefix_vs_prev = computeLcp(prevChatCall, currRecord);
        prevChatCall = currRecord;
      }

      const fwdHeaders = { ...req.headers, host: target.host };
      const proxyReq = http.request(
        {
          hostname: target.hostname,
          port: target.port || 80,
          path: req.url,
          method: req.method,
          headers: fwdHeaders,
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
          if (!isChat || !currRecord) {
            proxyRes.pipe(res);
            return;
          }
          currRecord.response.http_status = proxyRes.statusCode || 502;
          const dec = new TextDecoder();
          let ndjsonBuf = '';
          proxyRes.on('data', (chunk) => {
            res.write(chunk);
            ndjsonBuf += dec.decode(chunk, { stream: true });
            let nl;
            while ((nl = ndjsonBuf.indexOf('\n')) !== -1) {
              const line = ndjsonBuf.slice(0, nl).trim();
              ndjsonBuf = ndjsonBuf.slice(nl + 1);
              if (!line) continue;
              try {
                const ev = JSON.parse(line);
                if (ev.model && !currRecord.response.reported_model) {
                  currRecord.response.reported_model = ev.model;
                }
                const thinkChunk = ev.message?.thinking || '';
                const contentChunk = ev.message?.content || '';
                if (currRecord.response.ttft_ms === null && (thinkChunk || contentChunk)) {
                  currRecord.response.ttft_ms = Math.round(performance.now() - t0);
                }
                if (thinkChunk) {
                  currRecord.response.thinking_chars += thinkChunk.length;
                  if (/<\|im_start\||<tool_response>|<\|im_end\|/i.test(thinkChunk)) {
                    currRecord.response.raw_thinking_role_markers = true;
                  }
                }
                if (contentChunk) {
                  currRecord.response.content_chars += contentChunk.length;
                  if (/<\|im_start\||<tool_response>|<\|im_end\|/i.test(contentChunk)) {
                    currRecord.response.raw_content_role_markers = true;
                  }
                }
                if (Array.isArray(ev.message?.tool_calls) && ev.message.tool_calls.length > 0) {
                  currRecord.response.tool_calls_count += ev.message.tool_calls.length;
                  for (const tc of ev.message.tool_calls) {
                    if (tc?.function?.name) currRecord.response.tool_call_names.push(tc.function.name);
                  }
                }
                if (ev.done) {
                  currRecord.response.done_reason = ev.done_reason ?? null;
                  currRecord.response.prompt_eval_count = ev.prompt_eval_count ?? null;
                  currRecord.response.eval_count = ev.eval_count ?? null;
                  currRecord.response.load_duration_ms = ev.load_duration != null ? Math.round(ev.load_duration / 1e6) : null;
                  currRecord.response.prompt_eval_ms = ev.prompt_eval_duration != null ? Math.round(ev.prompt_eval_duration / 1e6) : null;
                  currRecord.response.eval_ms = ev.eval_duration != null ? Math.round(ev.eval_duration / 1e6) : null;
                  currRecord.response.total_ms = ev.total_duration != null ? Math.round(ev.total_duration / 1e6) : null;
                  const cachedVal = ev.prompt_cache_hit_tokens ?? ev.cached_tokens ?? ev.cache_read_input_tokens ?? null;
                  currRecord.response.raw_cached_tokens = cachedVal;
                }
              } catch {
                // ignore partial/non-JSON lines
              }
            }
          });
          proxyRes.on('end', () => {
            res.end();
            currRecord.response.wall_ms = Math.round(performance.now() - t0);
            const clean = { ...currRecord };
            delete clean._msgSerialized;
            allCalls.push(clean);
            if (currRecord.case_id) {
              if (!callsByCase.has(currRecord.case_id)) callsByCase.set(currRecord.case_id, []);
              callsByCase.get(currRecord.case_id).push(clean);
            }
          });
        },
      );

      proxyReq.on('error', (err) => {
        if (currRecord) {
          currRecord.response.wall_ms = Math.round(performance.now() - t0);
          currRecord.response.error = err.message;
          const clean = { ...currRecord };
          delete clean._msgSerialized;
          allCalls.push(clean);
          if (currRecord.case_id) {
            if (!callsByCase.has(currRecord.case_id)) callsByCase.set(currRecord.case_id, []);
            callsByCase.get(currRecord.case_id).push(clean);
          }
        }
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Wire proxy upstream error: ${err.message}` }));
        } else {
          res.end();
        }
      });

      res.on('close', () => {
        if (!res.writableEnded) proxyReq.destroy();
      });

      if (reqBody.length > 0) proxyReq.write(reqBody);
      proxyReq.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    setCaseTag(caseId) {
      activeCaseTag = caseId;
    },
    resetPrefixChain() {
      prevChatCall = null;
    },
    getCallsForCase(caseId) {
      return (callsByCase.get(caseId) || []).slice();
    },
    getAllCalls() {
      return allCalls.slice();
    },
    async stop() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
