import crypto from 'node:crypto';
import { newId, nowIso } from './db.mjs';

const FICTIONAL_CLAUSE_RE =
  /\b(?:fictional|for\s+a\s+story|in\s+a\s+(?:[a-z-]+\s+)?story|imagine(?:\s+that)?|pretend(?:\s+that)?|suppose(?:\s+that)?|hypothetical(?:ly)?|roleplay|make-?believe|in\s+a\s+novel)\b/i;

const DO_NOT_STORE_CLAUSE_RE =
  /\b(?:do\s+not\s+(?:store|save|rem(?:em|me|e|m)?e?m?ber|record|keep)|don'?t\s+(?:store|save|rem(?:em|me|e|m)?e?m?ber|record|keep)|never\s+(?:store|save|rem(?:em|me|e|m)?e?m?ber|record)|exclude\s+(?:that|this|the\s+fictional))\b/i;

const SECRET_VALUE_RE =
  /\b(?:sk-(?:or-v1-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)\b/;

const B58_MAP = new Map([...'123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'].map((c, i) => [c, i]));
export function containsSensitiveCardOrKey(text) {
  const s = String(text || '');
  if (!s) return false;
  if (/\b(?:cvv|cvc|cvv2|security\s*code)\s*[:=#-]?\s*\d{3,4}\b/i.test(s) || (/\b0x[0-9a-fA-F]{64}\b/.test(s) && /\b(?:private|secret|key|wallet|seed)\b/i.test(s))) return true;
  const hasCardWord = /\b(?:card|visa|mastercard|amex|discover|pan|cvv|cvc|exp(?:iry)?)\b/i.test(s);
  for (const m of s.matchAll(/\b(?:\d[ -]?){12,18}\d\b/g)) {
    const raw = m[0], digits = raw.replace(/[ -]/g, '');
    if (digits.length < 13 || digits.length > 19 || /^0+$/.test(digits) || (digits.length === 13 && raw.length === 13 && !hasCardWord)) continue;
    let sum = 0, alt = false;
    for (let i = digits.length - 1; i >= 0; i--, alt = !alt) { let n = digits.charCodeAt(i) - 48; if (alt && (n *= 2) > 9) n -= 9; sum += n; }
    if (sum % 10 === 0) return true;
  }
  for (const m of s.matchAll(/\b[1-9A-HJ-NP-Za-km-z]{85,90}\b/g)) {
    let num = 0n, lead = 0;
    for (const ch of m[0]) num = num * 58n + BigInt(B58_MAP.get(ch));
    while (lead < m[0].length && m[0][lead] === '1') lead++;
    const hex = num === 0n ? '' : (num.toString(16).length % 2 ? '0' : '') + num.toString(16);
    const buf = Buffer.concat([Buffer.alloc(lead), hex ? Buffer.from(hex, 'hex') : Buffer.alloc(0)]);
    if (buf.length === 64) {
      try {
        const pk = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), buf.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
        if (crypto.createPublicKey(pk).export({ format: 'der', type: 'spki' }).subarray(-32).equals(buf.subarray(32))) return true;
      } catch {}
    }
  }
  return false;
}

const EXPLICIT_SAVE_CONSENT_RE =
  /\b(?:remember|rememeber|remeber|remmber|rember|always|alwyas|allways|save|store|keep|update\s+(?:my|our)\s+(?:memory|pref\w*|profile|rule\w*)|my\s+memory|add\s+(?:this|that|it|these|those)|lock\s+(?:this|that|it)\s+in|perm(?:anent)?\s+rules?|our\s+rules?|my\s+rules?|my\s+prefer[ea]nces?|apply\s+(?:this|that)\s+to\s+(?:our|my))\b/i;

const GENERIC_FILLER_TOKENS = new Set([
  'all', 'my', 'our', 'your', 'the', 'a', 'an', 'this', 'that', 'these', 'those', 'it',
  'yes', 'yep', 'yeah', 'ok', 'okay', 'sure', 'please', 'pls', 'plz', 'thanks', 'thank',
  'add', 'save', 'store', 'remember', 'rememeber', 'remeber', 'remmber', 'rember', 'always', 'alwyas', 'allways', 'keep', 'lock', 'put', 'make', 'apply', 'use',
  'to', 'in', 'into', 'for', 'of', 'on', 'as', 'with', 'just', 'also', 'too', 'now',
  'rule', 'rules', 'perm', 'permanent', 'pref', 'prefs', 'preference', 'preferences', 'preferance', 'preferances',
  'memory', 'profile', 'desire', 'desires', 'wish', 'wishes', 'want', 'wants', 'need', 'needs',
  'stuff', 'thing', 'things', 'one', 'ones', 'everything', 'anything', 'above', 'previous', 'earlier', 'same',
  'said', 'mentioned', 'told', 'asked', 'agreed', 'chat', 'here', 'there', 'now',
]);

export function hasExplicitSaveConsent(text) {
  const s = normalizeWs(text);
  if (!s) return false;
  if (DO_NOT_STORE_CLAUSE_RE.test(s) && !/\b(?:but|however|except|separately)\b/i.test(s)) {
    return false;
  }
  return EXPLICIT_SAVE_CONSENT_RE.test(s);
}

/**
 * Rejects empty/deictic/meta-consent filler values (e.g. "this", "that", "all my desires",
 * "our perm rules", "everything above") that carry zero concrete preference/fact content.
 * Concrete single-word names/values (e.g. "Loop", "lOOPSY", "Neovim", "Evidence", "CET")
 * pass cleanly because they contain non-filler content tokens.
 */
export function isMeaninglessFillerValue(value) {
  const clean = normalizeWs(value).toLowerCase();
  if (!clean) return true;
  const tokens = clean.match(/[a-z0-9]+/g) || [];
  if (tokens.length === 0) return true;
  const concrete = tokens.filter((t) => !GENERIC_FILLER_TOKENS.has(t));
  return concrete.length === 0;
}

function normalizeWs(str) {
  return String(str || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeForMatch(str) {
  return normalizeWs(str).toLowerCase();
}

/**
 * Extracts the local clause/sentence surrounding a matched span inside the
 * current user message so fictional or "do not store" clauses are rejected
 * without blocking a distinct real preference clause in the same message.
 */
function extractContainingClause(normText, startIdx, endIdx) {
  const boundaryChars = new Set(['.', '!', '?', ';', '\n']);
  let left = startIdx;
  while (left > 0 && !boundaryChars.has(normText[left - 1])) {
    left -= 1;
  }
  let right = endIdx;
  if (!(endIdx > startIdx && boundaryChars.has(normText[endIdx - 1]))) {
    while (right < normText.length && !boundaryChars.has(normText[right])) {
      right += 1;
    }
  } else {
    right = endIdx - 1;
  }
  const rawClause = normText.slice(left, right);

  // Split cleanly on ", and do not store..." / "; do not store..." using exact un-trimmed offsets
  const negSplit = rawClause.match(
    /,\s*(?:and|but)\s+(?=(?:do\s+not|don'?t|never|please\s+do\s+not)\s+(?:store|save|remember|record|keep))/i,
  );
  if (negSplit && negSplit.index !== undefined) {
    const absSplit = left + negSplit.index;
    if (endIdx <= absSplit) {
      return normText.slice(left, absSplit).trim();
    }
    if (startIdx >= absSplit) {
      return normText.slice(absSplit, right).trim();
    }
  }
  return rawClause.trim();
}

function normalizeKey(rawKey) {
  return String(rawKey || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

const MEMORY_STOP_WORDS = new Set([
  'the', 'and', 'or', 'for', 'with', 'when', 'use', 'using', 'not', 'but',
  'to', 'of', 'in', 'a', 'an', 'as', 'are', 'be', 'is', 'my', 'i', 'also',
  'very', 'too', 'avoid', 'keep', 'prefer', 'preferred', 'prefers', 'like', 'so', 'on',
  'just', 'only', 'without', 'instead', 'always', 'super', 'really', 'have', 'has', 'during', 'should', 'user',
]);

function damerauDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (a === b) return 0;
  if (Math.abs(m - n) > 2) return 3;
  const d = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i][0] = i;
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, d[i - 2][j - 2] + 1);
      }
      d[i][j] = val;
    }
  }
  return d[m][n];
}

function tokenizeWithOffsets(lowerStr) {
  const tokens = [];
  const re = /[a-z0-9]+/g;
  let m;
  while ((m = re.exec(lowerStr)) !== null) {
    tokens.push({ word: m[0], start: m.index, end: m.index + m[0].length });
  }
  return tokens;
}

/**
 * Checks whether proposed memory `value` is supported by verbatim `sourceQuote`.
 * Fast path: exact normalized substring match.
 * Bounded typo-tolerant fallback (multi-word preferences only):
 *  - Every numeric/code token MUST match exactly (no fabricated numbers/IDs).
 *  - Requires >= 2 non-stopword content tokens and >= 80% support (100% if <= 3 content tokens).
 *  - Allows bounded Damerau-Levenshtein typo distance (<= 1 for len 4..6, <= 2 for len >= 7)
 *    or joined compound typos (e.g. "bullet points" <-> "bulletpoitns"), strictly preserving
 *    verbatim source_quote as provenance and returning exact matched character span for
 *    clause-scoped fictional / do-not-store checks.
 */
const MONTH_TO_MM = Object.freeze({
  jan: '01', january: '01', feb: '02', february: '02', mar: '03', march: '03',
  apr: '04', april: '04', may: '05', jun: '06', june: '06', jul: '07', july: '07',
  aug: '08', august: '08', sep: '09', sept: '09', september: '09',
  oct: '10', october: '10', nov: '11', november: '11', dec: '12', december: '12',
});

const TIME_BOUNDARY_STEM_RE =
  /^(?:call|calls|calling|meet|meets|meeting|meetings|morning|mornings|before|after|earlier|later|start|starts|starting|from|until|till|schedul\w*|prefer\w*|hate\w*|avoid\w*|dislik\w*|availab\w*|window|windows|hour|hours|no|not|never|only|at|or|than|on)$/i;

function canonicalizeUnitsAndDates(str) {
  let s = String(str || '').toLowerCase();
  s = s.replace(/\b(24|12)\s*[-–]?\s*(?:hour|hours|hr|hrs|h)(?:\s+(?:time|clock|format))*\b/g, '$1h');
  s = s.replace(/\b(24h|12h)(?:\s+(?:time|clock|format))+\b/g, '$1');
  s = s.replace(/°\s*c\b/g, ' celsius ');
  s = s.replace(/°\s*f\b/g, ' fahrenheit ');
  s = s.replace(/€/g, ' eur ');
  s = s.replace(/£/g, ' gbp ');
  s = s.replace(/\b(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/g, (_, m, d) => `${MONTH_TO_MM[m]}-${String(d).padStart(2, '0')}`);
  s = s.replace(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)\.?\b/g, (_, d, m) => `${MONTH_TO_MM[m]}-${String(d).padStart(2, '0')}`);
  s = s.replace(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\b/g, (_, hhRaw, mmRaw, ap) => {
    let hh = Number(hhRaw);
    const mm = mmRaw || '00';
    if (ap === 'am' && hh === 12) hh = 0;
    else if (ap === 'pm' && hh < 12) hh += 12;
    return `${String(hh).padStart(2, '0')}:${mm}`;
  });
  return s.replace(/\s+/g, ' ');
}

function matchValueInSingleSegment(lowerVal, lowerSeg) {
  const exactIdx = lowerSeg.indexOf(lowerVal);
  if (exactIdx !== -1) {
    return { supported: true, start: exactIdx, end: exactIdx + lowerVal.length, ratio: 1.0, matchedCount: 999 };
  }

  // Deterministic safe normalization check (24-hour <-> 24h, 12-hour <-> 12h, March 14 <-> 03-14, °C <-> celsius)
  let strippedVal = lowerVal.replace(/\((?:not|no|never|without|zero|instead\s+of|rather\s+than)\b[^0-9()]{0,120}\)/gi, ' ');
  if (!lowerSeg.includes('(')) strippedVal = strippedVal.replace(/\([^0-9()]{1,120}\)/g, ' ');
  const withoutTrailingNeg = strippedVal.replace(/\s*(?:[—–;,-]|\b(?:and|but)\b)\s*(?:not|no|never|without|zero|instead\s+of|rather\s+than|scratch)\b[^0-9]*$/i, '').trim();
  if (withoutTrailingNeg.length >= 3) strippedVal = withoutTrailingNeg;
  const canonVal = canonicalizeUnitsAndDates(strippedVal).trim();
  const canonSeg = canonicalizeUnitsAndDates(lowerSeg);
  if (canonVal && canonSeg.includes(canonVal)) {
    const numAnchor = (lowerVal.match(/\d{1,2}(?::\d{2})?/) || [])[0] || '';
    const anchorIdx = numAnchor ? lowerSeg.indexOf(numAnchor) : 0;
    const start = anchorIdx >= 0 ? anchorIdx : 0;
    return { supported: true, start, end: Math.min(lowerSeg.length, start + Math.max(lowerVal.length, 6)), ratio: 1.0, matchedCount: 999 };
  }

  // Strict anti-fabrication invariant: EVERY digit sequence in canonVal MUST appear in canonSeg
  const valDigitSeqs = canonVal.match(/\d+/g) || [];
  if (valDigitSeqs.length > 0) {
    const segDigitSet = new Set(canonSeg.match(/\d+/g) || []);
    for (const ds of valDigitSeqs) {
      if (!segDigitSet.has(ds)) {
        return { supported: false, start: -1, end: -1, ratio: 0, matchedCount: 0 };
      }
    }
  }

  const valTokens = tokenizeWithOffsets(canonVal);
  const quoteTokens = tokenizeWithOffsets(canonSeg);
  if (valTokens.length < 1 || quoteTokens.length < 1) {
    return { supported: false, start: -1, end: -1, ratio: 0, matchedCount: 0 };
  }

  const quoteSet = new Set(quoteTokens.map((t) => t.word));

  // Every numeric/alphanumeric code token must appear in the normalized quote (no fabricated numbers/IDs)
  for (const vt of valTokens) {
    if (/\d/.test(vt.word) && !quoteSet.has(vt.word)) {
      return { supported: false, start: -1, end: -1, ratio: 0, matchedCount: 0 };
    }
  }

  const findTokenInQuote = (w) => {
    for (const qt of quoteTokens) {
      const qw = qt.word;
      if (qw === w) return qt;
      if (w.length >= 4 && qw.length >= 4 && (qw.startsWith(w) || w.startsWith(qw)) && Math.abs(qw.length - w.length) <= 2) return qt;
      if (w.length >= 4 && qw.length >= 3 && !/\d/.test(w) && !/\d/.test(qw)) {
        const md = w.length <= 6 ? 1 : 2;
        if (Math.abs(qw.length - w.length) <= md && (qw[0] === w[0] || (qw[0] === w[1] && qw[1] === w[0])) && damerauDistance(w, qw) <= md) return qt;
      }
    }
    return null;
  };

  // Single-token concrete preference values (e.g. "24h", "12h", "celsius", "metric", "eur", "kaunas", "dark")
  const contentValTokens = valTokens.filter((t) => (t.word.length >= 2 && /\d/.test(t.word)) || (t.word.length >= 3 && !MEMORY_STOP_WORDS.has(t.word)));
  if (contentValTokens.length === 1) {
    const singleWord = contentValTokens[0].word;
    if (!GENERIC_FILLER_TOKENS.has(singleWord)) {
      const hit = findTokenInQuote(singleWord);
      if (hit) {
        const mappedStart = Math.min(hit.start, Math.max(0, lowerSeg.length - 1));
        const mappedEnd = Math.min(Math.max(hit.end, mappedStart + 1), lowerSeg.length);
        return { supported: true, start: mappedStart, end: mappedEnd, ratio: 1.0, matchedCount: 1 };
      }
    }
    return { supported: false, start: -1, end: -1, ratio: 0, matchedCount: 0 };
  }

  // Generalized time-boundary support: exact verified HH:MM time token(s) + scheduling/time stem in canonSeg,
  // with zero unsupported non-time content words in canonVal.
  const valTimeTokens = canonVal.match(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g) || [];
  if (
    valTimeTokens.length > 0 &&
    valTimeTokens.every((tm) => canonSeg.includes(tm)) &&
    quoteTokens.some((qt) => TIME_BOUNDARY_STEM_RE.test(qt.word))
  ) {
    const extraNonTimeWords = contentValTokens.filter(
      (t) => !/^\d+$/.test(t.word) && !TIME_BOUNDARY_STEM_RE.test(t.word),
    );
    if (extraNonTimeWords.every((t) => Boolean(findTokenInQuote(t.word)))) {
      const anchorIdx = lowerSeg.indexOf(valTimeTokens[0]);
      const start = anchorIdx >= 0 ? anchorIdx : 0;
      return {
        supported: true,
        start,
        end: Math.min(lowerSeg.length, start + Math.max(valTimeTokens[0].length, 5)),
        ratio: 1.0,
        matchedCount: Math.max(2, contentValTokens.length),
      };
    }
  }

  if (contentValTokens.length < 2 || quoteTokens.length < 2) {
    return { supported: false, start: -1, end: -1, ratio: 0, matchedCount: 0 };
  }

  let matchedCount = 0;
  let minStart = Infinity;
  let maxEnd = -1;

  const recordSpan = (qt) => {
    const mappedStart = Math.min(qt.start, lowerSeg.length);
    const mappedEnd = Math.min(Math.max(qt.end, mappedStart + 1), lowerSeg.length);
    if (mappedStart < minStart) minStart = mappedStart;
    if (mappedEnd > maxEnd) maxEnd = mappedEnd;
  };

  for (let i = 0; i < contentValTokens.length; i++) {
    const w = contentValTokens[i].word;
    let matchedQt = null;

    // 1. Exact or simple plural/suffix match
    for (const qt of quoteTokens) {
      const qw = qt.word;
      if (qw === w) {
        matchedQt = qt;
        break;
      }
      if (w.length >= 4 && qw.length >= 4 && (qw.startsWith(w) || w.startsWith(qw)) && Math.abs(qw.length - w.length) <= 2) {
        matchedQt = qt;
        break;
      }
    }

    // 2. Bounded Damerau-Levenshtein typo match (e.g. "easy"<->"esy", "answers"<->"answrs", "charts"<->"cahrts")
    if (!matchedQt && w.length >= 4) {
      const maxDist = w.length <= 6 ? 1 : 2;
      for (const qt of quoteTokens) {
        const qw = qt.word;
        if (qw.length < 3 || Math.abs(qw.length - w.length) > maxDist) continue;
        // Require same opening letter or opening 2-letter transposition to prevent unrelated short-word collisions
        const sameLead = qw[0] === w[0] || (qw.length > 1 && w.length > 1 && qw[0] === w[1] && qw[1] === w[0]);
        if (!sameLead) continue;
        if (damerauDistance(w, qw) <= maxDist) {
          matchedQt = qt;
          break;
        }
      }
    }

    // 3. Compound joined typo match (e.g., "bullet" + "points" <-> "bulletpoitns")
    if (!matchedQt && i + 1 < contentValTokens.length) {
      const joined = `${w}${contentValTokens[i + 1].word}`;
      if (joined.length >= 7) {
        for (const qt of quoteTokens) {
          if (Math.abs(qt.word.length - joined.length) <= 2 && qt.word[0] === joined[0] && damerauDistance(joined, qt.word) <= 2) {
            matchedQt = qt;
            matchedCount += 1; // counts next token too
            i += 1;
            break;
          }
        }
      }
    }

    if (matchedQt) {
      matchedCount += 1;
      recordSpan(matchedQt);
    }
  }

  const requiredRatio = contentValTokens.length <= 2 ? 1.0 : contentValTokens.length === 3 ? 0.66 : 0.75;
  const ratio = matchedCount / contentValTokens.length;
  if (matchedCount >= 2 && ratio >= requiredRatio && maxEnd > minStart) {
    return { supported: true, start: minStart, end: maxEnd, ratio, matchedCount };
  }
  return { supported: false, start: -1, end: -1, ratio: 0, matchedCount: 0 };
}

function matchValueAgainstQuote(lowerVal, lowerQuote) {
  const exactIdx = lowerQuote.indexOf(lowerVal);
  if (exactIdx !== -1) {
    return { supported: true, start: exactIdx, end: exactIdx + lowerVal.length };
  }

  // First try single-sentence / single-clause spans so a real preference quote that
  // incidentally includes an adjacent fictional sentence keeps its span strictly within
  // the real preference sentence instead of stretching across the fictional sentence.
  const segRe = /[^.!?\n]+/g;
  let segMatch;
  let best = null;
  while ((segMatch = segRe.exec(lowerQuote)) !== null) {
    const segText = segMatch[0];
    if (segText.trim().length < 4) continue;
    const res = matchValueInSingleSegment(lowerVal, segText);
    if (res.supported && (!best || res.ratio > best.ratio || (res.ratio === best.ratio && res.matchedCount > best.matchedCount))) {
      best = {
        supported: true,
        start: segMatch.index + res.start,
        end: segMatch.index + res.end,
        ratio: res.ratio,
        matchedCount: res.matchedCount,
      };
    }
  }
  if (best) {
    return { supported: true, start: best.start, end: best.end };
  }

  const full = matchValueInSingleSegment(lowerVal, lowerQuote);
  return { supported: full.supported, start: full.start, end: full.end };
}

export function findFuzzyQuoteSpan(text, sourceQuote) {
  const src = String(text || ''), quote = String(sourceQuote || '');
  const tToks = tokenizeWithOffsets(src.toLowerCase()), qToks = tokenizeWithOffsets(quote.toLowerCase());
  if (!qToks.length || !tToks.length) return null;
  const reqDigits = quote.match(/\d+/g) || [];
  const tokEq = (qw, tw) => {
    if (qw === tw) return true;
    if (/\d/.test(qw) || /\d/.test(tw) || qw.length < 4 || tw.length < 3) return false;
    const md = qw.length <= 6 ? 1 : 2;
    return Math.abs(qw.length - tw.length) <= md && damerauDistance(qw, tw) <= md;
  };
  let best = null;
  for (let s = 0; s < tToks.length; s++) {
    const firstHit = tokEq(qToks[0].word, tToks[s].word) ? 0 : (qToks.length >= 4 && tokEq(qToks[1].word, tToks[s].word) ? 1 : -1);
    if (firstHit < 0) continue;
    let ti = s + 1, matched = 1, lastIdx = s;
    for (let qi = firstHit + 1; qi < qToks.length && ti < tToks.length; qi++) {
      const lim = Math.min(tToks.length, ti + 3);
      for (let k = ti; k < lim; k++) {
        if (tokEq(qToks[qi].word, tToks[k].word)) { matched++; lastIdx = k; ti = k + 1; break; }
      }
    }
    const coverage = matched / qToks.length;
    if (coverage < 0.85) continue;
    const start = tToks[s].start, end = tToks[lastIdx].end, spanText = src.slice(start, end);
    if (reqDigits.length) {
      const spanDigits = new Set(spanText.match(/\d+/g) || []);
      if (reqDigits.some((d) => !spanDigits.has(d))) continue;
    }
    if (!best || coverage > best.coverage || (coverage === best.coverage && end - start < best.end - best.start)) {
      best = { start, end, coverage, actualQuote: spanText };
    }
  }
  return best;
}

/**
 * Validates an entire proposed write set atomically against owner-authored
 * currentUserText — plus optionally bounded recent owner-authored user messages
 * in the same chat ONLY when currentUserText expresses explicit save consent
 * (never assistant text, never attachments/web, never fictional/prohibited clauses).
 */
export function validateMemoryWriteSet(entries, currentUserText, { priorUserMessages = [] } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return {
      ok: false,
      errors: [{ index: -1, code: 'empty_entries', message: 'Provide at least one memory entry.' }],
      validated: [],
    };
  }
  if (!currentUserText || typeof currentUserText !== 'string' || !currentUserText.trim()) {
    return {
      ok: false,
      errors: [{ index: -1, code: 'missing_user_source', message: 'Memory writes require an owner-authored user message.' }],
      validated: [],
    };
  }

  const normUser = normalizeWs(currentUserText);
  const lowerUser = normUser.toLowerCase();
  const canCheckPriorTurns =
    Array.isArray(priorUserMessages) &&
    priorUserMessages.length > 0 &&
    hasExplicitSaveConsent(normUser);
  // Bounded to last 6 prior owner-authored user messages in this chat (most recent first)
  const boundedPrior = canCheckPriorTurns
    ? priorUserMessages
        .slice(-6)
        .reverse()
        .map((m) =>
          typeof m === 'string'
            ? { text: normalizeWs(m), turn_id: null, seq: null }
            : { text: normalizeWs(m?.text || m?.user_text || ''), turn_id: m?.turn_id || m?.id || null, seq: m?.seq ?? null },
        )
        .filter((m) => m.text.length > 0)
    : [];

  const validated = [];
  const errors = [];

  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    if (!raw || typeof raw !== 'object') {
      errors.push({ index: i, code: 'invalid_entry', message: 'Entry must be an object with key, value, source_quote.' });
      continue;
    }
    const key = normalizeKey(raw.key);
    const value = normalizeWs(raw.value);
    const sourceQuote = normalizeWs(raw.source_quote);

    if (!key) {
      errors.push({ index: i, code: 'missing_key', message: 'Memory entry key is required.' });
      continue;
    }
    if (!value || value.length > 300) {
      errors.push({ index: i, key, code: 'invalid_value', message: 'Memory value must be 1..300 characters.' });
      continue;
    }
    if (isMeaninglessFillerValue(value)) {
      errors.push({
        index: i,
        key,
        code: 'meaningless_filler_value',
        message: `Refused to store generic/deictic filler value "${value}" for "${key}". Provide the concrete preference/fact supported by the user's statement (or quote an earlier user-authored message in this chat when the user explicitly refers to it), or ask the user to clarify.`,
      });
      continue;
    }
    if (!sourceQuote) {
      errors.push({
        index: i,
        key,
        code: 'missing_source_quote',
        message: `Field "${key}" requires a verbatim source_quote from an owner-authored user message.`,
      });
      continue;
    }
    if (SECRET_VALUE_RE.test(value) || SECRET_VALUE_RE.test(sourceQuote) || SECRET_VALUE_RE.test(String(raw.key || ''))) {
      errors.push({ index: i, key, code: 'secret_rejected', message: 'Credentials or private keys cannot be stored in personal memory.' });
      continue;
    }
    if (containsSensitiveCardOrKey(`${raw.key || ''} ${value} ${sourceQuote}`)) {
      errors.push({ index: i, key, code: 'secret_value_prohibited', rejected_by: 'secret_or_card_prohibited', message: 'Payment cards, CVVs, or private keys cannot be stored in personal memory.' });
      continue;
    }

    const lowerQuote = sourceQuote.toLowerCase();
    let matchedSourceText = normUser, matchedTurnId = null, matchedTurnSeq = null;
    let quoteIdx = lowerUser.indexOf(lowerQuote), effectiveQuote = sourceQuote;
    if (quoteIdx === -1) {
      const fzUser = findFuzzyQuoteSpan(normUser, sourceQuote);
      if (fzUser) { quoteIdx = fzUser.start; effectiveQuote = fzUser.actualQuote; }
    }
    if (quoteIdx === -1 && boundedPrior.length > 0) {
      const requestedSeq = raw.source_turn_seq != null ? Number(raw.source_turn_seq) : null;
      const candidates = requestedSeq != null && Number.isFinite(requestedSeq) ? boundedPrior.filter((p) => p.seq === requestedSeq) : boundedPrior;
      for (const prior of candidates) {
        const pIdx = prior.text.toLowerCase().indexOf(lowerQuote);
        const fzPrior = pIdx === -1 ? findFuzzyQuoteSpan(prior.text, sourceQuote) : null;
        if (pIdx !== -1 || fzPrior) {
          matchedSourceText = prior.text; matchedTurnId = prior.turn_id; matchedTurnSeq = prior.seq;
          quoteIdx = pIdx !== -1 ? pIdx : fzPrior.start;
          if (fzPrior) effectiveQuote = fzPrior.actualQuote;
          break;
        }
      }
    }
    if (quoteIdx === -1) {
      errors.push({
        index: i, key, code: 'quote_not_in_user_message',
        message: canCheckPriorTurns
          ? `source_quote for "${key}" was not found verbatim in the current or recent prior user-authored messages.`
          : `source_quote for "${key}" was not found verbatim in the current user message.`,
      });
      continue;
    }
    const lowerVal = normalizeForMatch(value), lowerEffQuote = effectiveQuote.toLowerCase();
    let valMatch = matchValueAgainstQuote(lowerVal, lowerEffQuote);
    if (!valMatch.supported && canCheckPriorTurns && boundedPrior.length > 0) {
      const safeClauses = [effectiveQuote, ...boundedPrior.map((p) => p.text)]
        .flatMap((txt) => String(txt || '').split(/[.!?\n;]+/)).map((c) => c.trim())
        .filter((c) => c && !FICTIONAL_CLAUSE_RE.test(c) && !DO_NOT_STORE_CLAUSE_RE.test(c));
      const quoteHasAnchor = tokenizeWithOffsets(canonicalizeUnitsAndDates(lowerVal))
        .filter((t) => t.word.length >= 3 && !MEMORY_STOP_WORDS.has(t.word))
        .some((vt) => lowerEffQuote.includes(vt.word.slice(0, 4)));
      if (quoteHasAnchor && safeClauses.length > 1 && matchValueInSingleSegment(lowerVal, safeClauses.join(' . ').toLowerCase()).supported) {
        valMatch = { supported: true, start: 0, end: lowerEffQuote.length };
      }
    }
    if (!valMatch.supported) {
      errors.push({ index: i, key, code: 'value_not_supported_by_quote', message: `Value "${value}" for field "${key}" contains words not in source_quote — set value using ONLY words from "${effectiveQuote}" (no added synonyms or parentheticals).` });
      continue;
    }
    const valStart = quoteIdx + (valMatch.start >= 0 ? valMatch.start : 0);
    const valEnd = Math.min(matchedSourceText.length, quoteIdx + (valMatch.end > valMatch.start ? valMatch.end : Math.min(lowerEffQuote.length, lowerVal.length)));
    const clause = extractContainingClause(matchedSourceText, valStart, valEnd);
    if (FICTIONAL_CLAUSE_RE.test(clause)) {
      errors.push({ index: i, key, code: 'fictional_premise_rejected', message: `Refused to store "${key}" because its supporting clause is framed as fictional or hypothetical.` });
      continue;
    }
    if (DO_NOT_STORE_CLAUSE_RE.test(clause)) {
      errors.push({ index: i, key, code: 'prohibited_by_user_clause', message: `Refused to store "${key}" because its supporting clause forbids storing it.` });
      continue;
    }
    const replacesKey = raw.replaces_key ? normalizeKey(raw.replaces_key) : null;
    validated.push({ key, value, source_quote: effectiveQuote,
      ...(replacesKey && replacesKey !== key ? { replaces_key: replacesKey } : {}),
      ...(matchedTurnId ? { provenance_turn_id: matchedTurnId } : {}),
      ...(matchedTurnSeq != null ? { provenance_turn_seq: matchedTurnSeq } : {}),
    });
  }

  if (errors.length > 0) {
    return {
      ok: false,
      partial_ok: validated.length > 0,
      errors,
      validated,
    };
  }
  return { ok: true, partial_ok: false, errors: [], validated };
}

export class MemoryStore {
  constructor({ db }) {
    this.db = db;
  }

  /**
   * Commits an explicit tool-proposed memory write.
   * When `allowPartial: true` (RC10 per-entry validation in live chats), valid entries are saved
   * independently while rejected entries are returned with exact reasons (never poisoning valid items).
   */
  rememberFromTurn({ ownerId, chatId, turnId, entries, currentUserText, priorUserMessages = [], allowPartial = false }) {
    const check = validateMemoryWriteSet(entries, currentUserText, { priorUserMessages });
  const base = { ok: false, stored: [], saved_count: 0, memory_modified: false, errors: check.errors };
  if (!check.ok) {
    if (allowPartial && check.validated.length > 0) {
      const res = this.#commitEntries({ ownerId, chatId, turnId, entries: check.validated });
      return { ...res, ok: true, partial: true, saved_count: res.stored.length, rejected_count: check.errors.length, rejected: check.errors, errors: check.errors, memory_modified: res.stored.length > 0 };
    }
    const n = Array.isArray(entries) ? entries.length : 0;
    const error = n > 1
      ? `Atomic batch rejected: 0 of ${n} entries were saved (nothing was stored). Remove the rejected entry/entries and call memory_remember again with only the valid entries.`
      : check.errors[0]?.message || 'Memory entry rejected; 0 entries saved.';
    return { ...base, error };
  }
  const res = this.#commitEntries({ ownerId, chatId, turnId, entries: check.validated });
  return { ...res, saved_count: res.stored.length, memory_modified: res.stored.length > 0 };
  }

  /**
   * Direct owner-initiated UI save (explicit manual entry in the Memory view).
   */
  rememberExplicitByOwner({ ownerId, key, value }) {
    const cleanKey = normalizeKey(key);
    const cleanVal = normalizeWs(value);
    if (!cleanKey || !cleanVal) {
      return { ok: false, error: 'Both key and value are required.' };
    }
    if (SECRET_VALUE_RE.test(cleanVal) || containsSensitiveCardOrKey(`${cleanKey} ${cleanVal}`)) {
      return { ok: false, error: 'Secrets, payment cards, or private keys cannot be saved in personal memory.' };
    }
    return this.#commitEntries({
      ownerId,
      chatId: null,
      turnId: null,
      entries: [{ key: cleanKey, value: cleanVal, source_quote: `[Explicit UI entry] ${cleanKey}: ${cleanVal}` }],
    });
  }

  #commitEntries({ ownerId, chatId, turnId, entries }) {
    const ts = nowIso();
    const stored = [];
    const stmt = this.db.db.prepare(
      `INSERT INTO personal_memory (
        id, owner_id, mem_key, mem_value, source_quote,
        source_chat_id, source_turn_id, status, created_at, updated_at, forgotten_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)
      ON CONFLICT(owner_id, mem_key) DO UPDATE SET
        mem_value = excluded.mem_value,
        source_quote = excluded.source_quote,
        source_chat_id = excluded.source_chat_id,
        source_turn_id = excluded.source_turn_id,
        status = 'active',
        updated_at = excluded.updated_at,
        forgotten_at = NULL`,
    );

    const forgetStmt = this.db.db.prepare(
      `UPDATE personal_memory SET status = 'forgotten', mem_value = '', source_quote = '', forgotten_at = ?, updated_at = ?
       WHERE owner_id = ? AND mem_key = ? AND status = 'active'`,
    );
    const batchKeys = new Set(entries.map((x) => x.key));
    const replacedKeys = [];

    this.db.db.exec('BEGIN IMMEDIATE');
    try {
      for (const e of entries) {
        if (e.replaces_key && e.replaces_key !== e.key && !batchKeys.has(e.replaces_key)) {
          const fInfo = forgetStmt.run(ts, ts, ownerId, e.replaces_key);
          if (Number(fInfo.changes || 0) > 0) replacedKeys.push(e.replaces_key);
        }
        const effChatId = chatId ?? null;
        const effTurnId = e.provenance_turn_id ?? turnId ?? null;
        stmt.run(newId('mem'), ownerId, e.key, e.value, e.source_quote, effChatId, effTurnId, ts, ts);
        stored.push({
          key: e.key,
          value: e.value,
          source_quote: e.source_quote,
          ...(e.replaces_key ? { replaces_key: e.replaces_key } : {}),
          ...(e.provenance_turn_seq != null ? { provenance_turn_seq: e.provenance_turn_seq } : {}),
        });
      }
      this.db.db.exec('COMMIT');
    } catch (err) {
      this.db.db.exec('ROLLBACK');
      throw err;
    }
    return { ok: true, stored, ...(replacedKeys.length > 0 ? { replaced_keys: replacedKeys } : {}), errors: [] };
  }

  listActiveKeysForChat(ownerId, chatId) {
    if (!ownerId || !chatId) return [];
    return this.db.db
      .prepare(`SELECT mem_key FROM personal_memory WHERE owner_id = ? AND source_chat_id = ? AND status = 'active' ORDER BY updated_at DESC`)
      .all(ownerId, chatId)
      .map((r) => r.mem_key);
  }

  listActive(ownerId) {
    return this.db.db
      .prepare(
        `SELECT id, owner_id, mem_key AS key, mem_value AS value, source_quote,
                source_chat_id, source_turn_id, created_at, updated_at
         FROM personal_memory
         WHERE owner_id = ? AND status = 'active'
         ORDER BY mem_key ASC`,
      )
      .all(ownerId)
      .map((r) => ({ ...r }));
  }

  recall({ ownerId, query = '' }) {
    const all = this.listActive(ownerId);
    const q = normalizeForMatch(query);
    if (!q) {
      return { ok: true, entries: all, count: all.length };
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    const matched = all.filter((e) => {
      const hay = `${e.key} ${e.value} ${e.source_quote}`.toLowerCase();
      return tokens.some((t) => hay.includes(t));
    });
    return {
      ok: true,
      entries: matched,
      all_active_keys: all.map((e) => e.key),
      count: matched.length,
    };
  }

  /**
   * Atomically forgets one key (or all active keys when forgetAll=true) without
   * touching, locking, or revoking any chat transcript or turn evidence.
   */
  forget({ ownerId, key = null, forgetAll = false }) {
    const ts = nowIso();
    let changes = 0;
    this.db.db.exec('BEGIN IMMEDIATE');
    try {
      if (forgetAll) {
        const info = this.db.db
          .prepare(
            `UPDATE personal_memory
             SET status = 'forgotten', mem_value = '', source_quote = '', forgotten_at = ?, updated_at = ?
             WHERE owner_id = ? AND status = 'active'`,
          )
          .run(ts, ts, ownerId);
        changes = Number(info.changes || 0);
      } else {
        const cleanKey = normalizeKey(key);
        if (!cleanKey) {
          this.db.db.exec('ROLLBACK');
          return { ok: false, forgotten_count: 0, error: 'Key is required to forget a memory entry.' };
        }
        const info = this.db.db
          .prepare(
            `UPDATE personal_memory
             SET status = 'forgotten', mem_value = '', source_quote = '', forgotten_at = ?, updated_at = ?
             WHERE owner_id = ? AND mem_key = ? AND status = 'active'`,
          )
          .run(ts, ts, ownerId, cleanKey);
        changes = Number(info.changes || 0);
      }
      this.db.db.exec('COMMIT');
    } catch (err) {
      this.db.db.exec('ROLLBACK');
      throw err;
    }

    return {
      ok: true,
      forgotten_count: changes,
      note: 'Active personal preference removed. Historical chat transcripts remain separate and unchanged.',
    };
  }
}
