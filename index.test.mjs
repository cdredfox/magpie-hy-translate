import { test, expect, describe, mock } from "bun:test";
import { _internal, TxhyTranslateAuthPlugin } from "./index.mjs";

const {
  parseModelRef,
  normalizeOutLang,
  createAuthClient,
  authHeaders,
  parseSseChunk,
  translateSegment,
  splitSegments,
  translateAll,
  decodeChatRequest,
  detectTargetLang,
  stripInstructions,
  looksLikeInstruction,
  chatStreamResponse,
  chatJsonResponse,
  errorResponse,
  maskToken,
  SCENES,
  SUPPORTED_LANGS,
  EXT_APP_VERSION,
  LANG_WORDS,
} = _internal;

// ---------------------------------------------------------------------------
// Model ref / scenes
// ---------------------------------------------------------------------------

describe("parseModelRef", () => {
  test("defaults to the auto scene", () => {
    expect(parseModelRef("txhy-translate/hy")).toEqual({ scene: SCENES.auto, style: undefined });
    expect(parseModelRef("hy")).toEqual({ scene: SCENES.auto, style: undefined });
    expect(parseModelRef(undefined)).toEqual({ scene: SCENES.auto, style: undefined });
  });

  test("parses scene variants", () => {
    expect(parseModelRef("txhy-translate/hy:selection").scene).toBe(SCENES.selection);
    expect(parseModelRef("hy:word").scene).toBe(SCENES.word);
    expect(parseModelRef("hy:sidebar").scene).toBe(SCENES.sidebar);
    expect(parseModelRef("hy:unknown").scene).toBe(SCENES.auto);
  });

  test("parses style suffixes", () => {
    expect(parseModelRef("hy:selection@academic").style).toBe("academic");
    expect(parseModelRef("hy@legal").style).toBe("legal");
    expect(parseModelRef("hy@bogus").style).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Language mapping
// ---------------------------------------------------------------------------

describe("normalizeOutLang", () => {
  test("passes through upstream codes", () => {
    expect(normalizeOutLang("zh")).toBe("zh");
    expect(normalizeOutLang("zh-TR")).toBe("zh-TW");
    expect(normalizeOutLang("en")).toBe("en");
    expect(normalizeOutLang("auto")).toBe("auto");
    expect(normalizeOutLang("AUTO")).toBe("auto");
  });

  test("maps aliases", () => {
    expect(normalizeOutLang("zh-CN")).toBe("zh");
    expect(normalizeOutLang("zh-Hans")).toBe("zh");
    expect(normalizeOutLang("zh-TW")).toBe("zh-TW");
    expect(normalizeOutLang("zh-Hant")).toBe("zh-TW");
    expect(normalizeOutLang("pt-BR")).toBe("pt");
  });

  test("reduces BCP-47 tags to the base code", () => {
    expect(normalizeOutLang("en-US")).toBe("en");
    expect(normalizeOutLang("ja-JP")).toBe("ja");
    expect(normalizeOutLang("sr-Latn")).toBe("sr");
    expect(normalizeOutLang("kk-Latn")).toBe("kk");
  });

  test("maps legacy codes onto the served language set", () => {
    expect(normalizeOutLang("no")).toBe("nb"); // Norwegian (legacy) -> Bokmål (bugfix)
    expect(normalizeOutLang("iw")).toBe("he"); // Hebrew (legacy)
    expect(normalizeOutLang("ji")).toBe("yi"); // Yiddish (legacy)
    expect(normalizeOutLang("jw")).toBe("jv"); // Javanese (legacy)
    expect(normalizeOutLang("mo")).toBe("ro"); // Moldovan (legacy)
  });

  test("handles script-variant codes case-insensitively", () => {
    // kk-Cyrl and mn-Cyrl are mixed-case; lowercase versions should still work.
    expect(normalizeOutLang("kk-Cyrl")).toBe("kk-Cyrl");
    expect(normalizeOutLang("kk-cyrl")).toBe("kk-Cyrl");
    expect(normalizeOutLang("KK-CYRL")).toBe("kk-Cyrl");
    expect(normalizeOutLang("mn-Cyrl")).toBe("mn-Cyrl");
    expect(normalizeOutLang("mn-cyrl")).toBe("mn-Cyrl");
  });

  test("keeps unknown codes for upstream to judge", () => {
    expect(normalizeOutLang("xx")).toBe("xx");
    expect(normalizeOutLang("")).toBe("auto");
  });

  test("the supported set matches the extension's language list", () => {
    // The full `languages` list served by POST /api/v1/config (build 0.2.2).
    expect(SUPPORTED_LANGS.size).toBe(102);
    expect(SUPPORTED_LANGS.has("zh-TW")).toBe(true);
    expect(SUPPORTED_LANGS.has("yue")).toBe(true);
    expect(SUPPORTED_LANGS.has("fil")).toBe(true);
    expect(SUPPORTED_LANGS.has("el")).toBe(true);
    expect(SUPPORTED_LANGS.has("kk-Cyrl")).toBe(true);
    expect(SUPPORTED_LANGS.has("mn-Cyrl")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Auth client
// ---------------------------------------------------------------------------

describe("createAuthClient", () => {
  const okLogin = (extra = {}) => async (url, init) => {
    expect(url).toContain("/api/login/anon");
    expect(JSON.parse(init.body).deviceId).toBeTruthy();
    return new Response(JSON.stringify({ userId: "u1", token: "t1", maxAge: 3600, ...extra }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  test("logs in and caches a valid token", async () => {
    const fetchImpl = mock(okLogin());
    const client = createAuthClient({ fetchImpl });
    const a1 = await client.authorize();
    const a2 = await client.authorize();
    expect(a1.token).toBe("t1");
    expect(a2.token).toBe("t1");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(a1.expiresAt).toBeGreaterThan(Date.now());
  });

  test("refreshes once concurrently when near expiry", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return new Response(JSON.stringify({ userId: "u1", token: `t${calls}`, maxAge: 1 }), {
        status: 200,
      });
    };
    const client = createAuthClient({ fetchImpl });
    const [a, b] = await Promise.all([client.authorize(), client.authorize()]);
    expect(a.token).toBe("t1");
    expect(b.token).toBe("t1");
    expect(calls).toBe(1);
  });

  test("reauthorize forces a new login under the same device id", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return new Response(JSON.stringify({ userId: "u1", token: `t${calls}`, maxAge: 3600 }), {
        status: 200,
      });
    };
    const client = createAuthClient({ fetchImpl });
    await client.authorize();
    const fresh = await client.reauthorize();
    expect(fresh.token).toBe("t2");
    expect(client.deviceId).toBeTruthy();
  });

  test("treats maxAge=0 as a non-expiring token", async () => {
    const client = createAuthClient({ fetchImpl: okLogin({ maxAge: 0 }) });
    const a = await client.authorize();
    expect(a.expiresAt).toBeUndefined();
  });

  test("rejects a malformed login response", async () => {
    const client = createAuthClient({
      fetchImpl: async () => new Response(JSON.stringify({ foo: 1 }), { status: 200 }),
    });
    await expect(client.authorize()).rejects.toThrow("意外的格式");
  });
});

describe("authHeaders", () => {
  test("carries the extension's identity headers", () => {
    const h = authHeaders({ userId: "u1", token: "t1" });
    expect(h["x-source"]).toBe("pc_plugin");
    expect(h["x-app-version"]).toBe(EXT_APP_VERSION);
    expect(h["x-id"]).toBe("u1");
    expect(h["x-token"]).toBe("t1");
  });
});

// ---------------------------------------------------------------------------
// Anon login
// ---------------------------------------------------------------------------

describe("createAuthClient", () => {
  test("announces the extension version in anon login", async () => {
    let headers;
    const fetchImpl = async (url, init) => {
      headers = init.headers;
      return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
    };
    await createAuthClient({ fetchImpl }).authorize();
    expect(headers["x-app-version"]).toBe(EXT_APP_VERSION);
    expect(headers["x-source"]).toBe("pc_plugin");
  });
});

// ---------------------------------------------------------------------------
// SSE parsing
// ---------------------------------------------------------------------------

function sseState() {
  return { buffer: "", text: "", detectedLanguage: undefined, error: null, blocked: false, done: false };
}

describe("parseSseChunk", () => {
  test("accumulates delta content across frames", () => {
    const state = sseState();
    parseSseChunk(
      'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"，世界"}}]}\n\n',
      state,
    );
    expect(state.text).toBe("你好，世界");
    expect(state.done).toBe(false);
  });

  test("extracts detected_language", () => {
    const state = sseState();
    parseSseChunk(
      'data: {"detected_language":{"code":"en","prob":0.9},"choices":[{"delta":{"content":"hi"}}]}\n\n',
      state,
    );
    expect(state.detectedLanguage).toBe("en");
  });

  test("finishes on [DONE] and finish_reason=stop", () => {
    const s1 = sseState();
    parseSseChunk("data: [DONE]\n\n", s1);
    expect(s1.done).toBe(true);

    const s2 = sseState();
    parseSseChunk('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n', s2);
    expect(s2.done).toBe(true);
  });

  test("records upstream errors and content filtering", () => {
    const s1 = sseState();
    parseSseChunk('data: {"error":{"message":"boom"}}\n\n', s1);
    expect(s1.error).toBe("boom");

    const s2 = sseState();
    parseSseChunk('data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n', s2);
    expect(s2.blocked).toBe(true);
  });

  test("keeps a partial frame in the buffer", () => {
    const state = sseState();
    parseSseChunk('data: {"choices":[{"delta":{"con', state);
    expect(state.text).toBe("");
    parseSseChunk('tent":"好"}}]}\n\n', state);
    expect(state.text).toBe("好");
  });
});

// ---------------------------------------------------------------------------
// Translate client
// ---------------------------------------------------------------------------

/** Build a fetch impl that answers anon login + streaming translate. */
function makeFetch({ status = 200, frames, login = { userId: "u1", token: "t1", maxAge: 3600 } } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, headers: init?.headers });
    if (url.includes("/api/login/anon")) {
      return new Response(JSON.stringify(login), { status: 200 });
    }
    if (status !== 200) {
      return new Response(JSON.stringify({ error: { message: "nope" } }), { status });
    }
    const body = frames
      .map((f) => `data: ${JSON.stringify(f)}\n\n`)
      .join("") + "data: [DONE]\n\n";
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

describe("translateSegment", () => {
  const clientFor = (fetchImpl) => createAuthClient({ fetchImpl });

  test("sends the documented request shape and returns the text", async () => {
    const fetchImpl = makeFetch({
      frames: [
        { choices: [{ delta: { content: "你好" } }] },
        { choices: [{ delta: { content: "，世界" } }, ] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ],
    });
    const res = await translateSegment({
      text: "hello world",
      targetLang: "zh",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    expect(res.text).toBe("你好，世界");
    const call = fetchImpl.calls.find((c) => c.url.includes("/api/v1/translate"));
    expect(call.init.method).toBe("POST");
    const body = JSON.parse(call.init.body);
    expect(body).toEqual({
      source_text: "hello world",
      source_language: "auto",
      target_language: "zh",
      scene: SCENES.auto,
    });
    expect(call.headers["accept"]).toBe("text/event-stream");
    expect(call.headers["cache-control"]).toBe("no-cache");
    expect(call.headers["x-source"]).toBe("pc_plugin");
    expect(call.headers["x-id"]).toBe("u1");
    expect(call.headers["x-token"]).toBe("t1");
  });

  test("includes style and scene when given", async () => {
    const fetchImpl = makeFetch({ frames: [{ choices: [{ delta: { content: "x" } }] }] });
    await translateSegment({
      text: "hi",
      targetLang: "en",
      scene: SCENES.selection,
      style: "academic",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    const body = JSON.parse(fetchImpl.calls.at(-1).init.body);
    expect(body.scene).toBe(SCENES.selection);
    expect(body.style).toBe("academic_paper"); // upstream style code
  });

  test("re-logins once on 401 and retries", async () => {
    let translateCalls = 0;
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t-new", maxAge: 3600 }), {
          status: 200,
        });
      }
      translateCalls++;
      if (translateCalls === 1) {
        // First translate call uses a client whose token must be minted first,
        // so a 401 on this call means the token was rejected upstream.
        return new Response("denied", { status: 401 });
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const client = clientFor(fetchImpl);
    const res = await translateSegment({ text: "hi", targetLang: "zh", auth: client, fetchImpl });
    expect(res.text).toBe("ok");
    expect(translateCalls).toBe(2);
  });

  test("raises non-2xx errors with upstream message", async () => {
    const fetchImpl = makeFetch({ status: 429 });
    await expect(
      translateSegment({ text: "hi", targetLang: "zh", auth: clientFor(fetchImpl), fetchImpl }),
    ).rejects.toThrow("HTTP 429");
  });

  test("flags an empty successful answer as an expired sign-in", async () => {
    const fetchImpl = makeFetch({ frames: [] });
    await expect(
      translateSegment({ text: "hi", targetLang: "zh", auth: clientFor(fetchImpl), fetchImpl }),
    ).rejects.toMatchObject({ signIn: "expired" });
  });

  test("passes blank text through without a request", async () => {
    const fetchImpl = makeFetch({});
    const res = await translateSegment({ text: "  ", targetLang: "zh", auth: clientFor(fetchImpl), fetchImpl });
    expect(res.text).toBe("");
    expect(fetchImpl.calls.some((c) => c.url.includes("/api/v1/translate"))).toBe(false);
  });

  test("understands a non-streaming JSON answer", async () => {
    const fetchImpl = async (url) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ translated_text: "你好", detected_language: "en" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const res = await translateSegment({
      text: "hello",
      targetLang: "zh",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    expect(res.text).toBe("你好");
    expect(res.detectedLanguage).toBe("en");
  });
});

describe("splitSegments", () => {
  test("keeps short text as one segment", () => {
    expect(splitSegments("hello")).toEqual(["hello"]);
  });

  test("splits long text on blank lines", () => {
    const para = "x".repeat(6000);
    const segs = splitSegments(`${para}\n\n${para}`);
    expect(segs).toHaveLength(2);
  });

  test("normalises CRLF and splits paragraphs", () => {
    expect(splitSegments("a\r\n\r\nb")).toEqual(["a", "b"]);
  });
});

describe("translateAll", () => {
  test("translates each segment in order", async () => {
    const fetchImpl = async (url) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"译"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const texts = await translateAll({
      segments: ["a", "b", "c"],
      targetLang: "zh",
      auth: createAuthClient({ fetchImpl }),
      fetchImpl,
    });
    expect(texts).toEqual(["译", "译", "译"]);
  });
});

// ---------------------------------------------------------------------------
// Chat bridge
// ---------------------------------------------------------------------------

describe("decodeChatRequest", () => {
  test("takes the last user message and splits on blank lines", () => {
    const { segments } = decodeChatRequest({
      model: "hy",
      messages: [
        { role: "system", content: "You are a translator." },
        { role: "user", content: "Hello world\n\nSecond paragraph" },
      ],
    });
    expect(segments).toEqual(["Hello world", "Second paragraph"]);
  });

  test("detects the target language from instructions", () => {
    const req = decodeChatRequest({
      model: "hy",
      messages: [
        { role: "user", content: "Translate into English:\n\n你好世界" },
      ],
    });
    expect(req.targetLang).toBe("en");
    expect(req.segments).toEqual(["你好世界"]);
    expect(req.implicit).toBe(false);
  });

  test("defaults to Simplified Chinese", () => {
    const req = decodeChatRequest({
      model: "hy",
      messages: [{ role: "user", content: "Hello" }],
    });
    expect(req.targetLang).toBe("zh");
    expect(req.implicit).toBe(true);
  });

  test("supports traditional Chinese wording", () => {
    const req = decodeChatRequest({
      model: "hy",
      messages: [{ role: "user", content: "翻譯成繁體中文：\n\n简体内容" }],
    });
    expect(req.targetLang).toBe("zh-TW");
  });

  test("reads scene from the model name", () => {
    const req = decodeChatRequest({
      model: "txhy-translate/hy:selection",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(req.scene).toBe(SCENES.selection);
  });

  test("ignores a language merely mentioned in the body", () => {
    const req = decodeChatRequest({
      model: "hy",
      messages: [
        { role: "user", content: "This document is written in English.\n\nПривет мир" },
      ],
    });
    expect(req.targetLang).toBe("zh");
  });
});

describe("instruction stripping", () => {
  test("recognises common instruction lines", () => {
    expect(looksLikeInstruction("翻译成英语：")).toBe(true);
    expect(looksLikeInstruction("Translate to English.")).toBe(true);
    expect(looksLikeInstruction("Only output the translation.")).toBe(true);
    expect(looksLikeInstruction("")).toBe(true);
    expect(looksLikeInstruction("Hello, world! This is real content that goes on.")).toBe(false);
  });

  test("strips an inline instruction prefix", () => {
    const { segments, removed } = stripInstructions(["翻译成日语：こんにちは"]);
    expect(segments).toEqual(["こんにちは"]);
    expect(removed).toContain("翻译成日语：");
  });

  test("never strips everything", () => {
    const { segments } = stripInstructions(["Translate to English:"]);
    expect(segments).toEqual(["Translate to English:"]);
  });
});

describe("detectTargetLang", () => {
  test("finds language words", () => {
    expect(detectTargetLang("translate to French")).toBe("fr");
    expect(detectTargetLang("translate to Japanese")).toBe("ja");
    expect(detectTargetLang("翻译成日语")).toBe("ja");
    expect(detectTargetLang("target_lang=de")).toBe("de");
    expect(detectTargetLang("target_lang: kk")).toBe("kk");
    expect(detectTargetLang("target_lang: ckb")).toBe("ckb");
    expect(detectTargetLang("target_lang: kk-Cyrl")).toBe("kk-Cyrl");
    expect(detectTargetLang("nothing here")).toBeNull();
  });

  test("natural-language names map to supported languages", () => {
    // Update the README's natural-language count (20) if this changes.
    // LANG_WORDS is keyed by language code; values are arrays of natural-language names.
    expect(LANG_WORDS).toBeDefined();
    const codes = new Set(Object.keys(LANG_WORDS));
    expect(codes.size).toBe(20); // zh, en, ja, ko, fr, de, es, pt, it, ru, ar, th, vi, id, ms, hi, tr, nl, pl, zh-TW
    for (const code of codes) {
      expect(SUPPORTED_LANGS.has(code)).toBe(true);
    }
  });

  test("target_lang: accepts every supported code", () => {
    for (const code of SUPPORTED_LANGS) {
      expect(detectTargetLang(`target_lang: ${code}`)).toBe(code);
    }
  });
});

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

describe("chat responses", () => {
  test("streaming response emits chat-completions chunks", async () => {
    const res = chatStreamResponse({
      id: "c1",
      model: "hy",
      created: 1,
      texts: ["你好", "世界"],
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = await res.text();
    const frames = body
      .split("\n\n")
      .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
      .map((l) => JSON.parse(l.slice(6)));
    expect(frames[0].choices[0].delta.role).toBe("assistant");
    expect(frames[1].choices[0].delta.content).toBe("你好");
    expect(frames[2].choices[0].delta.content).toBe("\n\n世界");
    expect(frames.at(-1).choices[0].finish_reason).toBe("stop");
  });

  test("non-streaming response joins segments", async () => {
    const res = chatJsonResponse({ id: "c2", model: "hy", created: 1, texts: ["a", "b"] });
    const json = await res.json();
    expect(json.object).toBe("chat.completion");
    expect(json.choices[0].message.content).toBe("a\n\nb");
  });

  test("error responses are OpenAI-shaped", async () => {
    const res = errorResponse(502, "boom", "UP");
    expect(res.status).toBe(502);
    const json = await res.json();
    expect(json.error.message).toBe("boom");
    expect(json.error.type).toBe("txhy_translate_error");
  });
});

describe("maskToken", () => {
  test("shows only the tail", () => {
    expect(maskToken("abcdefghij")).toBe("…ghij");
    expect(maskToken("")).toBe("(empty)");
  });
});

// ---------------------------------------------------------------------------
// Plugin auth declaration
// ---------------------------------------------------------------------------

describe("auth method", () => {
  test("is keyless and asks no questions", async () => {
    const plugin = await TxhyTranslateAuthPlugin({});
    const method = plugin.auth.methods[0];
    expect(method.type).toBe("api");
    expect(method.keyless).toBe(true);
    expect(method.prompts ?? []).toHaveLength(0);
  });
});
