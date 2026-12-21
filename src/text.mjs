// Text helpers shared by the store, server and plugin.

const CJK_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;

export function isCjk(ch) {
  return CJK_RE.test(ch);
}

/**
 * Build an FTS-friendly bag of tokens.
 * CJK runs become character bigrams so SQLite's unicode61 tokenizer can match
 * Chinese/Japanese/Korean; other text is split into lowercase words.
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

export function oneLine(value) {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\s+/g, " ")
    .trim();
}

export function splitKeywords(value) {
  if (value == null) return [];
  const arr = Array.isArray(value) ? value : String(value).split(/[,，]/);
  const out = [];
  for (const item of arr) {
    const k = oneLine(item);
    if (k && !out.some((x) => x.toLowerCase() === k.toLowerCase())) out.push(k);
  }
  return out;
}
