// Text analysis helpers shared by the store, server and plugin.

const CJK_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;

export function isCjk(ch) {
  return CJK_RE.test(ch);
}

/**
 * Build an FTS-friendly bag of tokens.
 * - CJK runs become character bigrams (single character for a 1-char run) so
 *   SQLite's unicode61 tokenizer can match Chinese/Japanese/Korean text.
 * - Other text is split into lowercase alphanumeric words.
 */
export function analyzeTokens(input) {
  const text = String(input ?? "")
    .normalize("NFKC")
    .toLowerCase();
  const tokens = [];
  let cjk = "";
  let word = "";

  const flushCjk = () => {
    if (!cjk) return;
    if (cjk.length === 1) {
      tokens.push(cjk);
    } else {
      for (let i = 0; i < cjk.length - 1; i += 1) tokens.push(cjk.slice(i, i + 2));
    }
    cjk = "";
  };
  const flushWord = () => {
    if (word) {
      tokens.push(word);
      word = "";
    }
  };

  for (const ch of text) {
    if (isCjk(ch)) {
      flushWord();
      cjk += ch;
    } else if (/[\p{L}\p{N}_]/u.test(ch)) {
      flushCjk();
      word += ch;
    } else {
      flushCjk();
      flushWord();
    }
  }
  flushCjk();
  flushWord();
  return tokens;
}

export function buildSearchText(parts) {
  return analyzeTokens(parts.filter(Boolean).join(" \n ")).join(" ");
}

export function buildMatchQuery(query) {
  const seen = new Set();
  const out = [];
  for (const t of analyzeTokens(query)) {
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  if (out.length === 0) return null;
  return out.map((t) => `"${t.replaceAll('"', '""')}"`).join(" OR ");
}

export function normalizeWhitespace(value) {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
}

export function oneLine(value) {
  return normalizeWhitespace(value).replace(/\s+/g, " ");
}

/** Display length: each CJK character counts as 1, each non-CJK word counts as 1. */
export function displayUnits(value) {
  const text = String(value ?? "").trim();
  if (!text) return 0;
  let units = 0;
  let inWord = false;
  for (const ch of text) {
    if (isCjk(ch)) {
      units += 1;
      inWord = false;
    } else if (/\s/.test(ch)) {
      inWord = false;
    } else if (!inWord) {
      units += 1;
      inWord = true;
    }
  }
  return units;
}

export function truncateUnits(value, maxUnits) {
  const text = String(value ?? "").trim();
  if (!maxUnits || maxUnits <= 0 || displayUnits(text) <= maxUnits) return text;
  let out = "";
  let units = 0;
  let inWord = false;
  for (const ch of text) {
    if (isCjk(ch)) {
      if (units + 1 > maxUnits) break;
      units += 1;
      inWord = false;
      out += ch;
    } else if (/\s/.test(ch)) {
      inWord = false;
      out += ch;
    } else {
      if (!inWord) {
        if (units + 1 > maxUnits) break;
        units += 1;
        inWord = true;
      }
      out += ch;
    }
  }
  return out.trimEnd() + "…";
}

/** Parse "30m" / "2h" / "7d" / "1w" / "now" into epoch milliseconds. */
export function parseRelativeTime(value, now = Date.now()) {
  const raw = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!raw) return null;
  if (raw === "now") return now;
  const m = /^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/.exec(raw);
  if (!m) return NaN;
  const n = Number(m[1]);
  const unit = m[2];
  let ms;
  if (unit.startsWith("m")) ms = 60_000;
  else if (unit.startsWith("h")) ms = 3_600_000;
  else if (unit.startsWith("d")) ms = 86_400_000;
  else ms = 7 * 86_400_000;
  return now - n * ms;
}

export function splitKeywords(value) {
  if (value == null) return [];
  const arr = Array.isArray(value) ? value : String(value).split(/[,，]/);
  const out = [];
  for (const item of arr) {
    const k = oneLine(item);
    if (k && !out.includes(k)) out.push(k);
  }
  return out;
}

export function parseUsageScenario(value) {
  if (value == null) return undefined;
  if (Array.isArray(value)) return value.map((v) => oneLine(v)).filter(Boolean);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((v) => oneLine(v)).filter(Boolean);
    } catch {
      // fall through
    }
    return trimmed
      .split(/\r?\n|;/)
      .map((v) => oneLine(v))
      .filter(Boolean);
  }
  return undefined;
}

export function formatTimestamp(ms) {
  return new Date(ms).toISOString();
}
