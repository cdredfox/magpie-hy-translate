/**
 * Magpie / OpenCode provider plugin: Tencent Hy (腾讯混元) translate.
 *
 * The upstream is the hosted translation service behind the "Tencent Hy
 * Translate" Chrome extension, not a chat API. Magpie only speaks the four
 * LLM API shapes, so this plugin bridges the two: it registers a
 * chat-completions provider, decodes the incoming chat request into a segment
 * to translate, calls `POST /api/v1/translate`, and re-emits the result as a
 * chat-completions stream (or a single non-streaming completion).
 *
 * Upstream contract (extracted from extension build 0.2.2):
 *   POST {base}/api/login/anon   { deviceId } -> { userId, token, maxAge?, isAnon? }
 *   POST {base}/api/v1/translate
 *     headers: X-Source: pc_plugin, X-App-Version: <ext version>,
 *              X-ID: <userId>, X-Token: <token>
 *     body: { source_text, source_language, target_language, scene, style?, stream? }
 *     - streaming: chat-completions-shaped SSE frames
 *       ({choices:[{delta:{content},finish_reason}]}, `detected_language`
 *       signal, `data: [DONE]` terminator)
 *     - non-streaming (stream:false): { translated_text, detected_language }
 *   Language codes: 102 codes from POST /api/v1/config, including zh, zh-TW
 *   (繁体), yue, en, ja, ko, fr, de, es, pt, ru, ar, it, th, tr, vi, ms, id,
 *   fil, hi, pl, cs, nl, km, my, fa, gu, ur, te, mr, he, bn, ta, uk, bo, kk,
 *   mn, ug, el, ro, hu, bg, sr, hr, sk, sl, sq, mk, be, lt, lv, et, fi, sv,
 *   da, nb, nn, is, ga, gd, cy, ca, gl, eu, af, lb, mt, eo, yi, hy, ka, az,
 *   uz, ky, tk, tg, tt, ba, ku, ckb, ps, ne, si, pa, sd, as, or, kn, ml, sa,
 *   lo, jv, su, ceb, war, sw, am, so, mg, ht, kk-Cyrl, mn-Cyrl.
 *
 * The service is anonymous: no user account involved. The plugin mints a
 * device id, performs the anon login, and refreshes the token on its own; the
 * magpie sign-in is just a button that stores these credentials.
 */

const PROVIDER = "txhy-translate";
const BASE = "https://translate.hunyuan.tencent.com";
const ANON_LOGIN_PATH = "/api/login/anon";
const TRANSLATE_PATH = "/api/v1/translate";
const PLUGIN_VERSION = "0.2.0";

/**
 * Sent as `X-App-Version`, matching the official extension's build.
 * Bump this when tracking a new extension release; the server has not been
 * observed to gate on it yet.
 */
const EXT_APP_VERSION = "0.2.2";

/** Sent as `X-Source`, matching the extension's client label. */
const X_SOURCE = "pc_plugin";

/**
 * Scenes accepted by the endpoint. Exposed as model variants so tools can
 * pick e.g. `txhy-translate/hy:selection`.
 */
const SCENES = {
  auto: "web_auto",
  selection: "web_selection",
  word: "web_selection_word",
  sidebar: "web_sidebar",
};

/** Translation styles accepted as the optional `style` field (UI names). */
const STYLES = new Set([
  "default", "academic", "casual", "science", "business", "news", "promo",
  "novel", "legal",
]);

/**
 * The endpoint expects its own style codes, not the UI names
 * (`academic` -> `academic_paper`); `default` and `novel` pass through.
 */
const STYLE_CODES = {
  academic: "academic_paper",
  casual: "daily_spoken",
  science: "popular_science",
  business: "business_formal",
  news: "news_report",
  promo: "promotion_copy",
  legal: "legal_contract",
};

/**
 * Language codes the endpoint accepts (`zh-TW` is traditional Chinese).
 * Mirrors the `languages` list served by POST /api/v1/config in extension
 * build 0.2.2 (102 codes, including the Cyrillic-script variants).
 */
const SUPPORTED_LANGS = new Set([
  "zh", "en", "yue", "zh-TW", "ja", "ko", "fr", "de", "es", "pt", "ru", "ar",
  "it", "th", "tr", "vi", "ms", "id", "fil", "hi", "pl", "cs", "nl", "km",
  "my", "fa", "gu", "ur", "te", "mr", "he", "bn", "ta", "uk", "bo", "kk",
  "mn", "ug", "el", "ro", "hu", "bg", "sr", "hr", "sk", "sl", "sq", "mk",
  "be", "lt", "lv", "et", "fi", "sv", "da", "nb", "nn", "is", "ga", "gd",
  "cy", "ca", "gl", "eu", "af", "lb", "mt", "eo", "yi", "hy", "ka", "az",
  "uz", "ky", "tk", "tg", "tt", "ba", "ku", "ckb", "ps", "ne", "si", "pa",
  "sd", "as", "or", "kn", "ml", "sa", "lo", "jv", "su", "ceb", "war", "sw",
  "am", "so", "mg", "ht", "kk-Cyrl", "mn-Cyrl",
]);

/** Map lowercase code to canonical form for case-insensitive lookup. */
const CANON_LANG = new Map([...SUPPORTED_LANGS].map(c => [c.toLowerCase(), c]));

/** Upstream text limits, matching the extension's own constants. */
const LIMITS = {
  maxChars: 10000,
};

/** Token lifetime: the login response's `maxAge` is seconds; renew a minute early. */
const TOKEN_REFRESH_LEAD_MS = 60 * 1000;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** A model ref like `txhy-translate/hy` or `hy:selection@style` -> parts. */
function parseModelRef(model) {
  const raw = String(model ?? "").trim();
  const tail = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  const [base, stylePart] = tail.split("@");
  const [, sceneKey] = base.split(":");
  return {
    scene: SCENES[sceneKey] ?? SCENES.auto,
    style: STYLES.has(stylePart ?? "") ? stylePart : undefined,
  };
}

/** The endpoint rejects non-UUID device ids ("请求非法"). */
function newDeviceId() {
  return crypto.randomUUID();
}

/** A sign-in error that tells magpie to flag the account. */
function signInExpired(message) {
  return Object.assign(new Error(message), { signIn: "expired" });
}

function isAbort(err) {
  return err?.name === "AbortError" || err?.message === "aborted";
}

/** Show a token without leaking it. */
function maskToken(token) {
  const t = String(token ?? "");
  if (!t) return "(empty)";
  return `…${t.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Auth client (anonymous login + token refresh)
// ---------------------------------------------------------------------------

/**
 * Mint and keep a fresh `{userId, token, expiresAt}` pair. The login is
 * anonymous; an "account" is just a device identity we created.
 */
function createAuthClient({ deviceId, fetchImpl = fetch, log = () => {} } = {}) {
  let id = deviceId ?? newDeviceId();
  let current = null;
  let inflight = null;

  const isValid = (auth, now = Date.now()) =>
    !!auth?.token && (auth.expiresAt === undefined || now < auth.expiresAt - TOKEN_REFRESH_LEAD_MS);

  const login = async ({ signal } = {}) => {
    const res = await fetchImpl(BASE + ANON_LOGIN_PATH, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-source": X_SOURCE,
        "x-app-version": EXT_APP_VERSION,
        "user-agent": userAgent(),
      },
      body: JSON.stringify({ deviceId: id }),
      signal,
    });
    if (!res.ok) {
      throw new Error(`Hy 翻译匿名登录失败 (HTTP ${res.status})`);
    }
    const data = await res.json().catch(() => null);
    const userId = data?.userId ?? data?.user_id;
    const token = data?.token;
    if (typeof userId !== "string" || !userId || typeof token !== "string" || !token) {
      throw new Error("Hy 翻译匿名登录返回了意外的格式");
    }
    const maxAge = Number(data?.maxAge ?? data?.max_age ?? 0);
    const auth = {
      userId,
      token,
      expiresAt: Number.isFinite(maxAge) && maxAge > 0 ? Date.now() + maxAge * 1000 : undefined,
    };
    current = auth;
    log("debug", `anon login ok (token ${maskToken(token)})`);
    return auth;
  };

  return {
    /** The stored identity this client was built with (for persistence). */
    get deviceId() {
      return id;
    },
    /** A valid token, refreshing (once, concurrently) when close to expiry. */
    async authorize({ signal } = {}) {
      if (isValid(current)) return current;
      if (!inflight) {
        inflight = login({ signal }).finally(() => {
          inflight = null;
        });
      }
      return inflight;
    },
    /** Force a new login; used when upstream rejects the current token. */
    async reauthorize({ signal } = {}) {
      current = null;
      return this.authorize({ signal });
    },
  };
}

function userAgent() {
  return (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
  );
}

function authHeaders(auth) {
  return {
    "x-source": X_SOURCE,
    "x-app-version": EXT_APP_VERSION,
    "x-id": auth.userId,
    "x-token": auth.token,
  };
}

// ---------------------------------------------------------------------------
// Hy translate client
// ---------------------------------------------------------------------------

/** Pull translated text out of one SSE frame. */
function pickDelta(frame) {
  return frame?.choices?.[0]?.delta?.content ?? "";
}

function pickFinishReason(frame) {
  return frame?.choices?.[0]?.finish_reason ?? null;
}

/**
 * Parse the SSE body into `{text, detectedLanguage}`.
 *
 * Frames are chat-completions-shaped: `choices[0].delta.content` carries the
 * translation incrementally, `detected_language` may appear on any frame, and
 * `data: [DONE]` terminates.
 */
function parseSseChunk(chunk, state) {
  state.buffer += chunk;
  const frames = state.buffer.split(/\r?\n\r?\n/);
  state.buffer = frames.pop() ?? "";

  for (const frame of frames) {
    const dataLines = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    if (!dataLines.length) continue;
    const data = dataLines.join("\n");
    if (data.trim() === "[DONE]") {
      state.done = true;
      continue;
    }

    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      continue;
    }
    if (payload && typeof payload === "object" && payload.error) {
      state.error = payload.error.message || "upstream reported an error";
      continue;
    }
    const text = pickDelta(payload);
    if (text) state.text += text;
    const detected = payload?.detected_language;
    if (detected && typeof detected === "object" && typeof detected.code === "string") {
      state.detectedLanguage ??= detected.code;
    } else if (typeof detected === "string") {
      state.detectedLanguage ??= detected;
    }
    const finish = pickFinishReason(payload);
    if (finish === "stop") state.done = true;
    if (finish === "error") state.error = state.error || "upstream finish_reason=error";
    if (finish === "content_filter") state.blocked = true;
  }
}

/**
 * Translate one segment. `targetLang` must be an upstream code; `sourceLang`
 * may be `auto`. `auth` is an auth client from `createAuthClient`. Returns
 * `{text, detectedLanguage}`.
 */
async function translateSegment({
  text,
  sourceLang = "auto",
  targetLang,
  scene = SCENES.auto,
  style,
  auth,
  signal,
  fetchImpl = fetch,
  log = () => {},
}) {
  const source = String(text ?? "").trim();
  if (!source) return { text: "", detectedLanguage: undefined };

  const doRequest = async (a) =>
    fetchImpl(BASE + TRANSLATE_PATH, {
      method: "POST",
      headers: {
        accept: "text/event-stream",
        "cache-control": "no-cache",
        "content-type": "application/json",
        "user-agent": userAgent(),
        ...authHeaders(a),
      },
      body: JSON.stringify({
        source_text: source,
        source_language: normalizeOutLang(sourceLang),
        target_language: normalizeOutLang(targetLang),
        scene,
        ...(style && style !== "default" ? { style: STYLE_CODES[style] ?? style } : {}),
      }),
      signal,
    });

  let res = await doRequest(await auth.authorize({ signal }));

  // A rejected token is retried once with a fresh anonymous login.
  if (res.status === 401 || res.status === 403) {
    log("info", `token rejected (HTTP ${res.status}); re-running anon login`);
    res = await doRequest(await auth.reauthorize({ signal }));
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    let message = detail.slice(0, 300);
    try {
      const payload = JSON.parse(detail);
      message = payload?.error?.message || payload?.message || message;
    } catch {
      /* keep the raw text */
    }
    throw new Error(`Hy 翻译接口返回错误 (HTTP ${res.status}): ${message || "unknown error"}`);
  }

  const ctype = res.headers.get("content-type") ?? "";
  const state = { buffer: "", text: "", detectedLanguage: undefined, error: null, blocked: false, done: false };

  if (ctype.includes("application/json")) {
    // Non-streaming answer even though we asked for SSE.
    const payload = await res.json().catch(() => null);
    if (payload?.error) {
      throw new Error(`Hy 翻译失败: ${payload.error.message ?? "unknown error"}`);
    }
    state.text = String(payload?.translated_text ?? payload?.translation ?? "");
    const detected = payload?.detected_language;
    if (typeof detected === "string") state.detectedLanguage = detected;
    else if (detected && typeof detected === "object" && typeof detected.code === "string") {
      state.detectedLanguage = detected.code;
    }
  } else {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      parseSseChunk(decoder.decode(value, { stream: true }), state);
      if (state.done) break;
    }
    if (state.buffer.trim()) parseSseChunk("\n\n", state);
  }

  if (state.error && !state.text) {
    throw new Error(`Hy 翻译失败: ${state.error}`);
  }

  // The `web_selection_word` scene answers a JSON envelope
  // ({is_word, translated_text, context_explanation}) instead of plain text;
  // unwrap it so the model sees a normal translation.
  if (scene === SCENES.word && /^\s*\{/.test(state.text)) {
    try {
      const parsed = JSON.parse(state.text);
      if (typeof parsed?.translated_text === "string" && parsed.translated_text.trim()) {
        state.text = parsed.translated_text;
      }
    } catch {
      /* leave the raw text */
    }
  }

  if (state.blocked) {
    throw new Error("Hy 翻译拒绝了这段内容（内容过滤）。");
  }

  if (!state.text.trim()) {
    // The most common cause is a rejected identity: say so plainly.
    throw signInExpired("Hy 翻译返回了空响应，通常是登录已失效。请重新登录腾讯 Hy 翻译。");
  }

  return { text: state.text, detectedLanguage: state.detectedLanguage };
}

/** Split multi-paragraph text into one request per paragraph. */
function splitSegments(text, limits = LIMITS) {
  const normalized = String(text ?? "").replace(/\r\n/g, "\n");
  return normalized.split(/\n{2,}/).filter((s) => s.length > 0);
}

/** Translate every segment, preserving order. */
async function translateAll({
  segments,
  targetLang,
  scene,
  style,
  auth,
  signal,
  fetchImpl = fetch,
  log = () => {},
  onSegment,
}) {
  const out = [];
  for (let i = 0; i < segments.length; i++) {
    if (signal?.aborted) throw new Error("aborted");
    const result = await translateSegment({
      text: segments[i],
      targetLang,
      scene,
      style,
      auth,
      signal,
      fetchImpl,
      log,
    });
    out.push(result.text);
    onSegment?.(result.text, i);
  }
  return out;
}

/**
 * Map an incoming language hint to an upstream code. Accepts the upstream
 * set plus common aliases (`zh-TW`/`zh-Hant` -> `zh-TW`, `zh-CN`/`zh-Hans` ->
 * `zh`, `pt-BR` -> `pt`, `fil`/`tl` -> `fil`, etc.). `auto` passes through.
 */
const LANG_ALIASES = {
  "zh-cn": "zh",
  "zh-hans": "zh",
  "zh-tw": "zh-TW",
  "zh-hant": "zh-TW",
  "zh-hk": "zh-TW",
  "zh-tr": "zh-TW",
  "pt-br": "pt",
  "in": "id",
  "tl": "fil",
  "no": "nb",
  "iw": "he",
  "ji": "yi",
  "jw": "jv",
  "mo": "ro",
};

function normalizeOutLang(lang) {
  const l = String(lang ?? "").trim();
  if (!l || l.toLowerCase() === "auto") return "auto";
  const lower = l.toLowerCase();
  if (LANG_ALIASES[lower]) return LANG_ALIASES[lower];
  // Try exact match via canonical map (handles case-insensitive script variants).
  const canonical = CANON_LANG.get(lower);
  if (canonical) return canonical;
  // Try base code of a BCP-47 tag ("en-US" -> "en", "sr-Latn" -> "sr").
  const base = lower.split("-")[0];
  const baseCanon = CANON_LANG.get(base);
  if (baseCanon) return baseCanon;
  if (LANG_ALIASES[base]) return LANG_ALIASES[base];
  return l; // let upstream decide / reject
}

// ---------------------------------------------------------------------------
// Chat-completions bridge
// ---------------------------------------------------------------------------

/**
 * Decode a chat-completions request into translation work.
 *
 * Same approach as the Doubao plugin: take the last user message, drop
 * instruction lines, split on blank lines into segments, and detect an
 * explicit target language from the system prompt or instruction lines.
 */
function decodeChatRequest(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];

  const pickText = (content) => {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === "string") return part;
          if (part?.type === "text" || part?.text) return part.text ?? "";
          return "";
        })
        .join("");
    }
    return "";
  };

  let userText = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      userText = pickText(messages[i].content);
      if (userText) break;
    }
  }

  const systemText = messages
    .filter((m) => m?.role === "system" || m?.role === "developer")
    .map((m) => pickText(m.content))
    .join("\n");

  const segments = splitSegments(userText);

  const { scene, style } = parseModelRef(body?.model);

  const stripped = stripInstructions(segments);
  const bodySegments = stripped.segments.length ? stripped.segments : segments;

  // Only instructions decide the target language, never the text being
  // translated: body text that merely mentions a language must not win.
  const instructionText = [systemText, stripped.removed].join("\n");
  const explicit = detectTargetLang(instructionText);
  const targetLang = normalizeOutLang(explicit || "zh");

  return {
    segments: bodySegments,
    scene,
    style,
    targetLang,
    implicit: !explicit,
  };
}

/** Phrases that mark a segment as an instruction rather than content. */
const INSTRUCTION_PATTERNS = [
  /^(请|请将|请把|把|将)?\s*[^\n：:]{0,25}?(翻译|翻譯|译|譯)(成|为|為|到)\s*[^：:\n]{1,20}\s*[：:]?\s*$/,
  /^(请)?(翻译|翻譯|译|譯)(如下|以下)?\s*[：:]\s*$/,
  /^translate\s+(the\s+)?(following\s+)?(text\s+)?(in)?to\s+[^:\n]{1,30}\s*[：:.]?\s*$/i,
  /^translate\s+(the\s+)?(following|below|above)\b[^:\n]{0,30}\s*[：:]\s*$/i,
  /^(only|just|do not|don't|never)\b[^.\n]{0,60}[.。]?\s*$/i,
  /^you\s+are\s+(a|an)\b[^.\n]{0,80}[.。]?\s*$/i,
  /^(translation|译文|output|结果|答案)\s*[：:]\s*$/i,
  /^translate\b[^\n]{0,120}(without|no)\s+(any\s+)?(additional\s+)?(explanation|explanations|commentary)[^\n]{0,20}$/i,
];

function looksLikeInstruction(segment) {
  const s = String(segment ?? "").trim();
  if (!s) return true;
  if (s.length > 200) return false;
  return INSTRUCTION_PATTERNS.some((re) => re.test(s));
}

function stripInstructions(segments) {
  const list = [...segments];
  const removed = [];
  let changed = false;

  while (list.length > 1 && looksLikeInstruction(list[0])) {
    removed.push(list.shift());
    changed = true;
  }

  if (list.length && !changed) {
    const first = list[0];
    const m = first.match(
      /^\s*(?:请|请将|请把|把|将)?\s*[^\n：:]{0,25}?(?:翻译|翻譯|译|譯)(?:成|为|為|到)\s*[^：:\n]{1,20}\s*[：:]\s*/,
    );
    if (m && first.length > m[0].length) {
      list[0] = first.slice(m[0].length);
      removed.push(m[0]);
      changed = true;
    } else {
      const en = first.match(
        /^\s*translate\s+(?:the\s+)?(?:following\s+)?(?:text\s+)?(?:in)?to\s+[^:\n]{1,30}\s*[：:]\s*/i,
      );
      if (en && first.length > en[0].length) {
        list[0] = first.slice(en[0].length);
        removed.push(en[0]);
        changed = true;
      }
    }
  }

  return {
    segments: changed ? list.filter((s) => String(s).trim()) : list,
    removed: removed.join("\n"),
  };
}

const LANG_WORDS = {
  // "traditional chinese" must win over "chinese": both contain the word.
  "zh-TW": ["traditional chinese", "繁體中文", "繁体中文", "繁體", "繁体", "zh-tw", "zh-hant"],
  zh: ["chinese", "简体中文", "簡體中文", "中文", "简体", "zh-cn", "zh-hans"],
  en: ["english", "英文", "英语"],
  ja: ["japanese", "日语", "日文"],
  ko: ["korean", "韩语", "韩文"],
  fr: ["french", "法语", "法文"],
  de: ["german", "德语", "德文"],
  es: ["spanish", "西班牙语", "西班牙文"],
  pt: ["portuguese", "葡萄牙语"],
  it: ["italian", "意大利语"],
  ru: ["russian", "俄语", "俄文"],
  ar: ["arabic", "阿拉伯语"],
  th: ["thai", "泰语"],
  vi: ["vietnamese", "越南语"],
  id: ["indonesian", "印尼语", "印度尼西亚语"],
  ms: ["malay", "马来语"],
  hi: ["hindi", "印地语"],
  tr: ["turkish", "土耳其语"],
  nl: ["dutch", "荷兰语"],
  pl: ["polish", "波兰语"],
};

function detectTargetLang(text) {
  const s = String(text ?? "").toLowerCase();
  if (!s) return null;
  for (const [code, words] of Object.entries(LANG_WORDS)) {
    for (const w of words) {
      if (s.includes(w)) return code;
    }
  }
  const m = s.match(/target[_ ]lang\s*[:=]\s*([a-z-]{2,7})/);
  if (m && normalizeOutLang(m[1]) !== m[1]) return normalizeOutLang(m[1]);
  if (m && SUPPORTED_LANGS.has(m[1])) return m[1];
  return null;
}

/** Build a chat-completions streaming response from translated segments. */
function chatStreamResponse({ id, model, created, texts }) {
  const encoder = new TextEncoder();
  const chunks = [];

  const frame = (delta, finish = null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;

  chunks.push(frame({ role: "assistant", content: "" }));
  for (let i = 0; i < texts.length; i++) {
    const sep = i === 0 ? "" : "\n\n";
    chunks.push(frame({ content: sep + texts[i] }));
  }
  chunks.push(frame({}, "stop"));

  const done = "data: [DONE]\n\n";
  const enc = encoder.encode(chunks.join("") + done);
  const splitAt = Math.max(1, Math.floor(enc.length / 3));

  let sent = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= enc.length) {
        controller.close();
        return;
      }
      controller.enqueue(enc.slice(sent, sent + splitAt));
      sent += splitAt;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

/** Build a non-streaming chat-completions response. */
function chatJsonResponse({ id, model, created, texts }) {
  return new Response(
    JSON.stringify({
      id,
      object: "chat.completion",
      created,
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: texts.join("\n\n") },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }),
    { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
  );
}

/** An OpenAI-shaped error, so the agent shows the real reason. */
function errorResponse(status, message, code) {
  return new Response(
    JSON.stringify({
      error: { message, type: "txhy_translate_error", code: code ?? null },
    }),
    { status, headers: { "content-type": "application/json; charset=utf-8" } },
  );
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export const TxhyTranslateAuthPlugin = async ({ client }) => {
  const log = (level, message) => {
    try {
      client?.app?.log?.({ body: { service: "txhy-translate", level, message } });
    } catch {
      /* logging must never break a request */
    }
  };

  // One identity per logged-in account, keyed by the auth key we saved.
  const authClients = new Map();

  const clientFor = (auth) => {
    const key = auth?.key ?? "";
    let c = authClients.get(key);
    if (!c) {
      c = createAuthClient({
        deviceId: auth?.metadata?.deviceId,
        log: (level, message) => log(level, message),
      });
      authClients.set(key, c);
    }
    return c;
  };

  const models = {
    hy: {
      name: "腾讯 Hy 翻译",
      limit: { context: LIMITS.maxChars, output: LIMITS.maxChars },
      tool_call: false,
    },
  };

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "腾讯 Hy 翻译",
        npm: "@ai-sdk/openai-compatible", // chat completions
        api: BASE,
        models,
      };
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "api",
          // Magpie extension: the plugin supplies the credential itself, so
          // the browser sign-in and `magpie plugin login` ask for no key.
          keyless: true,
          label: "腾讯 Hy 翻译（匿名登录）",
          async authorize() {
            const client = createAuthClient({ log: (l, m) => log(l, m) });
            let auth;
            try {
              auth = await client.authorize();
            } catch (err) {
              return { type: "failed", error: `无法匿名登录 Hy 翻译：${err?.message ?? err}` };
            }

            // Verify the credentials with a real translation before saving.
            try {
              await translateSegment({
                text: "hello",
                targetLang: "zh",
                scene: SCENES.selection,
                auth: client,
                log,
              });
            } catch (err) {
              return { type: "failed", error: `Hy 翻译验证失败：${err?.message ?? err}` };
            }

            return {
              type: "success",
              key: `txhy:${client.deviceId}`,
              metadata: {
                deviceId: client.deviceId,
                userId: auth.userId,
                token: maskToken(auth.token),
              },
            };
          },
        },
      ],

      refreshLead: TOKEN_REFRESH_LEAD_MS,

      async refresh(auth) {
        // The anon token lives a limited time; re-login under the same device id.
        const client = clientFor(auth);
        const fresh = await client.reauthorize();
        return {
          access: fresh.token,
          expires: fresh.expiresAt,
        };
      },

      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth) return {};

        const client = clientFor(auth);

        return {
          baseURL: BASE,
          async fetch(input, init) {
            const url = typeof input === "string" ? input : input?.url ?? "";
            if (!/\/chat\/completions\b/.test(url)) {
              return fetch(input, init);
            }

            let body;
            try {
              body = JSON.parse(init?.body ?? "{}");
            } catch {
              return errorResponse(400, "无法解析请求体。");
            }
            const { segments, scene, style, targetLang, implicit } = decodeChatRequest(body);

            if (!segments.length || segments.every((s) => !s.trim())) {
              return errorResponse(400, "请求里没有可翻译的文本。");
            }

            const id = `chatcmpl-txhy-${Date.now().toString(36)}`;
            const created = Math.floor(Date.now() / 1000);
            const model = body?.model ?? PROVIDER;

            let texts;
            try {
              texts = await translateAll({
                segments,
                targetLang,
                scene,
                style,
                auth: client,
                signal: init?.signal,
                log: (level, message) => log(level, message),
              });
            } catch (err) {
              if (init?.signal?.aborted || isAbort(err)) {
                log("info", "request cancelled by the client");
                return errorResponse(499, "客户端已取消请求。", "CLIENT_CLOSED");
              }
              log("error", `translate failed: ${err?.message ?? err}`);
              return errorResponse(502, `腾讯 Hy 翻译失败：${err?.message ?? err}`);
            }

            if (implicit) {
              log("info", `no explicit target language; defaulted to "${targetLang}"`);
            }

            return body?.stream === false
              ? chatJsonResponse({ id, model, created, texts })
              : chatStreamResponse({ id, model, created, texts });
          },
        };
      },

      async usage(getAuth) {
        const auth = await getAuth();
        if (!auth) return { windows: [] };
        return {
          plan: "腾讯 Hy 翻译（免费匿名）",
          user: auth.metadata?.userId ?? auth.key,
          windows: [],
        };
      },
    },
  };
};

export default { id: "opencode-txhy-translate-auth", server: TxhyTranslateAuthPlugin };

/** Exposed for tests; not part of the plugin contract. */
export const _internal = {
  PROVIDER,
  BASE,
  ANON_LOGIN_PATH,
  TRANSLATE_PATH,
  X_SOURCE,
  EXT_APP_VERSION,
  SCENES,
  STYLES,
  STYLE_CODES,
  SUPPORTED_LANGS,
  LIMITS,
  LANG_WORDS,
  parseModelRef,
  newDeviceId,
  createAuthClient,
  authHeaders,
  parseSseChunk,
  translateSegment,
  splitSegments,
  translateAll,
  normalizeOutLang,
  decodeChatRequest,
  stripInstructions,
  looksLikeInstruction,
  detectTargetLang,
  chatStreamResponse,
  chatJsonResponse,
  errorResponse,
  maskToken,
};
