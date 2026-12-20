// Optional OpenAI-compatible embedding support. The memory system works fully
// without it (FTS5); when configured it upgrades SearchMemory and plugin recall
// to hybrid keyword + semantic retrieval.

export function getEmbeddingConfig(env = process.env) {
  const url = String(env.OPENCODE_MEMORY_EMBEDDING_URL ?? "").trim();
  if (!url) return null;
  let endpoint = url;
  if (/\/v1\/?$/.test(endpoint)) endpoint = endpoint.replace(/\/?$/, "/embeddings");
  const model = String(env.OPENCODE_MEMORY_EMBEDDING_MODEL ?? "text-embedding").trim() || "text-embedding";
  const apiKey = String(env.OPENCODE_MEMORY_EMBEDDING_API_KEY ?? "").trim();
  const timeoutMs = Number(env.OPENCODE_MEMORY_EMBEDDING_TIMEOUT ?? 6000);
  return {
    endpoint,
    model,
    apiKey,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 6000,
  };
}

function extractVector(json) {
  if (!json) return null;
  if (Array.isArray(json.data) && json.data.length > 0) {
    const first = json.data[0];
    if (Array.isArray(first?.embedding)) return first.embedding;
    if (Array.isArray(first)) return first;
  }
  if (Array.isArray(json.embedding)) return json.embedding;
  if (Array.isArray(json.embeddings) && json.embeddings.length > 0) {
    const first = json.embeddings[0];
    if (Array.isArray(first)) return first;
    if (Array.isArray(first?.embedding)) return first.embedding;
  }
  return null;
}

export async function embedText(text, config, options = {}) {
  const cfg = config ?? getEmbeddingConfig();
  if (!cfg) return null;
  const input = String(text ?? "").slice(0, 8000);
  const body = JSON.stringify({ model: cfg.model, input });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? cfg.timeoutMs);
  try {
    const headers = { "content-type": "application/json" };
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    const res = await fetch(cfg.endpoint, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = await res.json();
    const vec = extractVector(json);
    if (!vec || vec.length === 0) return null;
    return Float32Array.from(vec);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export function toBlob(vector) {
  const f32 = vector instanceof Float32Array ? vector : Float32Array.from(vector);
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function fromBlob(blob) {
  if (!blob) return null;
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  if (bytes.byteLength % 4 !== 0) return null;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
