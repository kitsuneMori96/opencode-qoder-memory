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

// Filler tokens that appear in question-style queries but rarely identify a
// memory topic. Matching them causes unrelated titles (e.g. "记忆怎么写")
// to outrank the real answer.
const STOP_TOKENS = new Set([
  "怎么", "什么", "如何", "怎样", "为什么", "可以", "这个", "那个", "一个", "我们", "你们", "他们",
  "是否", "没有", "不是", "就是", "还是", "或者", "以及", "因为", "所以", "然后", "现在", "时候",
  "东西", "问题", "办法", "情况", "内容", "一下", "一些", "需要", "应该", "能够", "不能", "不要",
  "哪里", "哪个", "多少", "怎么办", "怎么样",
  "the", "a", "an", "is", "are", "was", "were", "to", "of", "in", "on", "for", "and", "or",
  "with", "how", "what", "why", "when", "where", "which", "do", "does", "did", "i", "my", "me",
  "you", "your", "it", "this", "that", "can", "should", "about", "before", "after",
]);

export function analyzeQueryTokens(input) {
  const tokens = analyzeTokens(input);
  const filtered = tokens.filter((t) => !STOP_TOKENS.has(t) && !(t.length === 1 && isCjk(t)));
  return filtered.length > 0 ? filtered : tokens;
}

export function buildMatchQuery(query) {
  const seen = new Set();
  const out = [];
  for (const t of analyzeQueryTokens(query)) {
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
