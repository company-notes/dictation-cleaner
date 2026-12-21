/**
 * Cloudflare Workers AI compatibility gateway for Handy, OpenLess and OpenWhispr.
 *
 * Paste entire source into an existing Cloudflare Worker and click Deploy.
 * Cloudflare routes use the caller's Workers AI token. The auto-asr model
 * uses a separate gateway secret and server-side Groq, Cohere and Deepgram credentials.
 * Cloudflare Workers AI is primary. Groq is used on quota exhaustion, and
 * optionally as a delayed parallel hedge for slow non-streaming requests.
 */

const GEMMA4_MODEL = "@cf/google/gemma-4-26b-a4b-it";
const QWEN38_MODEL = "@cf/qwen/qwen3.8-27b";

// This gateway accepts any Cloudflare model ID; Cloudflare validates support for
// the Chat Completions endpoint. An embeddings/image/ASR model will be rejected upstream.
const CF_MODEL_ID = /^@cf\/[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/i;

function configuredChatModels(settings) {
  return [...new Set([settings.chatModel, ...settings.extraChatModels])];
}

// Model discovery uses the caller's Cloudflare token, not a Worker secret.
// If the catalog is unavailable (including missing Read permission), the
// configured models remain visible, and arbitrary valid IDs are still routable.
async function availableChatModels(settings, cloudflareAIRoot, cloudflareToken) {
  const configured = configuredChatModels(settings);
  if (!cloudflareToken) return configured;

  const discovered = new Set(configured);
  const perPage = 100;
  try {
    for (let page = 1; page <= 5; page++) {
      const response = await fetch(
        `${cloudflareAIRoot}/models/search?task=text-generation&per_page=${perPage}&page=${page}`,
        {
          method: "GET",
          headers: { authorization: cloudflareToken, accept: "application/json" },
          redirect: "manual",
        },
      );
      if (!response.ok) throw new Error(`catalog_http_${response.status}`);
      const payload = await response.json();
      if (payload?.success === false || !Array.isArray(payload?.result)) {
        throw new Error("catalog_invalid_response");
      }
      for (const item of payload.result) {
        const name = typeof item?.name === "string" ? item.name
          : typeof item?.id === "string" ? item.id : "";
        if (CF_MODEL_ID.test(name)) discovered.add(name);
      }
      const pages = Number(payload?.result_info?.total_pages);
      if (Number.isFinite(pages) && pages > 0) {
        if (page >= pages) break;
      } else if (payload.result.length < perPage) {
        break;
      }
    }
  } catch (error) {
    console.warn("[cf-models] catalog_unavailable", JSON.stringify({
      reason: String(error?.message || "unknown").slice(0, 60),
    }));
    return configured;
  }
  return [...configured, ...[...discovered].filter(id => !configured.includes(id)).sort()];
}

const DEFAULTS = Object.freeze({
  chatModel: GEMMA4_MODEL,
  hedgeDelayMs: 15000,
  hedgeOverallTimeoutMs: 27000,
  groqTimeoutMs: 12000,
  groqChatModel: "qwen/qwen3.8-27b",
  groqChatUrl: "https://api.groq.com/openai/v1/chat/completions",
  asrModel: "@cf/openai/whisper-large-v3-turbo",
  asrAliases: ["whisper-1", "whisper-large-v3-turbo"],
  maxChatBytes: 64 * 1024,
  maxAudioBytes: 5 * 1024 * 1024,
  multipartOverheadBytes: 64 * 1024,
  defaultAsrLanguage: "zh",
  asrVocabHint: "model, Qwen3, Qwen3-30B-A3B, Cloudflare, Workers AI, Handy, API, LLM, ASR, reasoning_effort, prompt, token, OpenRouter, Ollama",
});

function optionalText(env, key, defaultValue) {
  const value = env[key];
  if (value === undefined) {
    return defaultValue;
  }

  if (typeof value !== "string") {
    throw new Error(`${key} must be a text variable`);
  }

  return value;
}

function nonEmptyText(env, key, defaultValue) {
  const value = optionalText(env, key, defaultValue).trim();
  if (!value) {
    throw new Error(`${key} must not be empty`);
  }

  return value;
}

function positiveInteger(env, key, defaultValue) {
  const text = optionalText(env, key, String(defaultValue)).trim();
  if (!/^[1-9]\d*$/.test(text)) {
    throw new Error(`${key} must be a positive integer`);
  }

  const number = Number(text);
  if (!Number.isSafeInteger(number)) {
    throw new Error(`${key} must be a safe integer`);
  }

  return number;
}

function getSettings(env) {
  const chatModel = nonEmptyText(env, "CHAT_MODEL", DEFAULTS.chatModel);
  const extraChatModels = optionalText(env, "CHAT_MODELS", "")
    .split(",").map(model => model.trim()).filter(Boolean);
  if (![chatModel, ...extraChatModels].every(model => CF_MODEL_ID.test(model))) {
    throw new Error("CHAT_MODEL and CHAT_MODELS must contain Cloudflare @cf/... model IDs");
  }
  const hedgeFlag = optionalText(env, "HEDGE_ON_SLOW", "false").trim().toLowerCase();
  if (!["true", "false"].includes(hedgeFlag)) {
    throw new Error("HEDGE_ON_SLOW must be true or false");
  }
  const hedgeOnSlow = hedgeFlag === "true";
  const hedgeDelayMs = positiveInteger(env, "HEDGE_DELAY_MS", DEFAULTS.hedgeDelayMs);
  const hedgeOverallTimeoutMs = positiveInteger(env, "HEDGE_OVERALL_TIMEOUT_MS", DEFAULTS.hedgeOverallTimeoutMs);
  const groqTimeoutMs = positiveInteger(env, "GROQ_TIMEOUT_MS", DEFAULTS.groqTimeoutMs);
  if (hedgeDelayMs >= hedgeOverallTimeoutMs || hedgeOverallTimeoutMs > 28000) {
    throw new Error("HEDGE_DELAY_MS must be smaller than HEDGE_OVERALL_TIMEOUT_MS (max 28000ms for OpenWhispr)");
  }
  const groqChatModel = nonEmptyText(env, "GROQ_CHAT_MODEL", DEFAULTS.groqChatModel);
  const groqChatUrl = nonEmptyText(env, "GROQ_CHAT_URL", DEFAULTS.groqChatUrl);
  const asrModel = nonEmptyText(env, "ASR_MODEL", DEFAULTS.asrModel);

  const maxChatBytes = positiveInteger(env, "MAX_CHAT_BYTES", DEFAULTS.maxChatBytes);
  const maxAudioBytes = positiveInteger(env, "MAX_AUDIO_BYTES", DEFAULTS.maxAudioBytes);
  const maxMultipartBytes = positiveInteger(
    env,
    "MAX_MULTIPART_BYTES",
    maxAudioBytes + DEFAULTS.multipartOverheadBytes,
  );

  // Unset values use the defaults. Explicitly empty language/hint disables them.
  const defaultAsrLanguage = optionalText(env, "DEFAULT_ASR_LANGUAGE", DEFAULTS.defaultAsrLanguage).trim();
  const asrVocabHint = optionalText(env, "ASR_VOCAB_HINT", DEFAULTS.asrVocabHint);
  const defaultAliases = [...DEFAULTS.asrAliases, asrModel].join(",");
  const aliasList = nonEmptyText(env, "ASR_ALIASES", defaultAliases);
  const asrAliases = new Set(aliasList.split(",").map(alias => alias.trim()).filter(Boolean));

  if (maxMultipartBytes < maxAudioBytes) {
    throw new Error("MAX_MULTIPART_BYTES must be at least MAX_AUDIO_BYTES");
  }

  if (!/^https:\/\/[^\s]+$/i.test(groqChatUrl)) {
    throw new Error("GROQ_CHAT_URL must be an HTTPS URL");
  }

  if (!asrAliases.size) {
    throw new Error("ASR_ALIASES must contain at least one model name");
  }

  return {
    chatModel,
    extraChatModels,
    hedgeOnSlow,
    hedgeDelayMs,
    hedgeOverallTimeoutMs,
    groqTimeoutMs,
    groqChatModel,
    groqChatUrl,
    asrModel,
    asrAliases,
    maxChatBytes,
    maxAudioBytes,
    maxMultipartBytes,
    defaultAsrLanguage,
    asrVocabHint,
  };
}

function getCloudflareAIRoot(accountID) {
  return `https://api.cloudflare.com/client/v4/accounts/${accountID}/ai`;
}

function validateConfiguration(env) {
  if (typeof env?.CF_ACCOUNT_ID !== "string" || !/^[0-9a-f]{32}$/i.test(env.CF_ACCOUNT_ID)) {
    return "Set CF_ACCOUNT_ID to your 32-character Cloudflare Account ID in Worker Variables";
  }

  return null;
}

function bearerFrom(request) {
  const authorization = request.headers.get("authorization") || "";
  return /^Bearer\s+\S+$/i.test(authorization) ? authorization : null;
}

function responseJson(value, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

function apiError(message, status, type = "invalid_request_error") {
  return responseJson({ error: { message, type } }, status);
}

function limitByHeader(request, limit) {
  const header = request.headers.get("content-length");
  return header !== null && Number.isFinite(Number(header)) && Number(header) > limit;
}

function toBase64(bytes) {
  // 12 KiB is divisible by 3, so btoa() output chunks concatenate correctly.
  let encoded = "";
  const chunkSize = 12 * 1024;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    let binary = "";
    for (let j = 0; j < chunk.length; j++) {
      binary += String.fromCharCode(chunk[j]);
    }

    encoded += btoa(binary);
  }

  return encoded;
}

function contextPrompt(clientPrompt, settings) {
  const local = typeof clientPrompt === "string" ? clientPrompt.trim() : "";

  // Prioritize a supplied dictionary hint within the Whisper prompt budget.
  return [local, settings.asrVocabHint].filter(Boolean).join(", ").slice(0, 240);
}

// Never log request prompts, transcripts, responses, API tokens, or request headers.
// Usage counters are upstream-reported metadata, not token text.
function usageDiagnostics(usage) {
  const count = value => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  return {
    prompt_tokens: count(usage?.prompt_tokens),
    completion_tokens: count(usage?.completion_tokens),
    total_tokens: count(usage?.total_tokens),
    cached_tokens: count(usage?.prompt_tokens_details?.cached_tokens ?? usage?.cached_tokens),
    neurons: count(usage?.neurons),
  };
}

function recordChatDiagnostics(source, status, data, content, finishReason, requestedModel) {
  const payload = data && typeof data === "object" ? data : {};
  const core = payload.result && typeof payload.result === "object" ? payload.result : payload;
  const firstChoice = Array.isArray(core.choices) ? core.choices[0] : null;
  const message = firstChoice?.message || {};
  const reasoning = message.reasoning_content ?? message.reasoning ?? "";

  console.info("[cf-chat]", JSON.stringify({
    source,
    requested_model: requestedModel,
    upstream_model: typeof core.model === "string" ? core.model : null,
    upstream_status: status,
    wrapper_success: payload.success ?? null,
    result_type: Array.isArray(payload.result) ? "array" : typeof payload.result,
    has_choices: Array.isArray(core.choices),
    choices_count: Array.isArray(core.choices) ? core.choices.length : 0,
    content_chars: typeof content === "string" ? content.length : 0,
    reasoning_chars: typeof reasoning === "string" ? reasoning.length : 0,
    finish_reason: String(finishReason ?? firstChoice?.finish_reason ?? "none").slice(0, 35),
    has_errors: Boolean(payload.error || (Array.isArray(payload.errors) && payload.errors.length)),
    has_usage: Boolean(core.usage),
    ...usageDiagnostics(core.usage),
  }));
}

// Observe SSE metadata without changing the bytes delivered to the client.
// If the upstream omits usage, all counters remain null rather than pretending zero.
function observeChatStream(body, source, requestedModel) {
  if (!body?.pipeThrough || typeof TransformStream !== "function") return body;
  const decoder = new TextDecoder();
  let line = "";
  let dropping = false;
  let usage = null;
  let upstreamModel = null;
  function processLine(value) {
    if (!value.startsWith("data:")) return;
    try {
      const data = JSON.parse(value.slice(5).trim());
      if (typeof data?.model === "string") upstreamModel = data.model;
      if (data?.usage && typeof data.usage === "object") usage = data.usage;
    } catch { /* [DONE] and non-JSON events are not usage records. */ }
  }
  function observe(text) {
    const parts = text.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (!dropping) {
        line += parts[i];
        if (line.length > 262144) { line = ""; dropping = true; }
      }
      if (i < parts.length - 1) {
        if (!dropping) processLine(line);
        line = "";
        dropping = false;
      }
    }
  }
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      observe(decoder.decode(chunk, { stream: true }));
    },
    flush() {
      observe(decoder.decode());
      if (line && !dropping) processLine(line);
      console.info("[cf-chat]", JSON.stringify({
        source, requested_model: requestedModel, upstream_model: upstreamModel,
        upstream_status: 200, has_usage: Boolean(usage), ...usageDiagnostics(usage),
      }));
    },
  }));
}

function textOf(content) {
  if (typeof content === "string") {
    return content;
  }

  if (Array.isArray(content)) {
    return content.map(part => typeof part?.text === "string" ? part.text : "").join("");
  }

  return "";
}

function stripLeadingThinking(content) {
  if (typeof content !== "string") {
    return "";
  }

  let text = content.trim();
  if (/^<think>/i.test(text)) {
    const end = text.search(/<\/think>/i);
    if (end < 0) {
      return ""; // Only internal thinking, not a final answer.
    }
    text = text.slice(end).replace(/^<\/think>/i, "").trim();
  }

  return text;
}

function unpackChatResponse(data, model) {
  if (!data || typeof data !== "object" || data.success === false || data.error ||
      (Array.isArray(data.errors) && data.errors.length)) {
    return null;
  }

  const core = data.result && typeof data.result === "object" ? data.result : data;
  let content = "";
  let finishReason = "stop";

  if (Array.isArray(core.choices) && core.choices.length) {
    const choice = core.choices[0];
    content = textOf(choice?.message?.content || choice?.delta?.content);
    finishReason = choice?.finish_reason ?? "stop";
  } else {
    // Workers AI's /ai/run response uses {result:{response:"..."}}.
    // Some intermediary gateways wrap standard Chat Completions in {result:{choices:...}}.
    content = textOf(core.response || core.output_text || core.text);
  }

  content = stripLeadingThinking(content);

  return {
    content, finishReason,
    response: {
      id: typeof core.id === "string" ? core.id : "chatcmpl-cloudflare-worker",
      object: "chat.completion",
      created: typeof core.created === "number" ? core.created : Math.floor(Date.now() / 1000),
      model,
      choices: [{
        index: 0,
        message: { role: "assistant", content },
        finish_reason: finishReason,
      }],
      ...(core.usage ? { usage: core.usage } : {}),
    },
  };
}

async function readChatJson(response, source, model) {
  let data;
  try {
    data = await response.json();
  } catch {
    console.warn("[cf-chat] upstream_non_json", JSON.stringify({
      source, upstream_status: response.status,
      content_type: response.headers.get("content-type")?.slice(0, 60) || "unknown",
    }));
    return null;
  }

  const unpacked = unpackChatResponse(data, model);
  recordChatDiagnostics(source, response.status, data, unpacked?.content || "", unpacked?.finishReason, model);
  return unpacked;
}

/** Cloudflare Workers AI documented: internal 3036 / HTTP 429 = exhausted
 *  daily free Neurons. The separate 3040 / HTTP 429 is capacity, NOT quota.
 *  Never fail over on 400, 401, 403, 429/3040, or a plain 5xx.
 */
async function isCloudflareQuotaExhausted(response) {
  if (response.status !== 429) {
    return false;
  }

  let payload;
  try {
    payload = await response.clone().json();
  } catch (error) {
    // A non-JSON 429 is not evidence of the specific Cloudflare daily quota.
    console.warn("[cf-chat] quota_response_not_json", error?.name || "Error");
    return false;
  }

  const codes = [
    payload?.code, payload?.error?.code,
    ...(Array.isArray(payload?.errors) ? payload.errors.map(e => e?.code) : []),
    payload?.result?.error?.code,
  ];
  if (codes.some(code => Number(code) === 3036)) {
    return true;
  }

  const messages = [
    payload?.message, payload?.error?.message,
    ...(Array.isArray(payload?.errors) ? payload.errors.map(e => e?.message) : []),
  ].filter(message => typeof message === "string");

  return messages.some(message => /(?:daily free allocation|used up your daily|free allocation of .{0,30}neurons|daily quota exceeded)/i.test(message));
}

// Cloudflare's retirement changelog documents HTTP 410 / code 5028.
// Some clients or upstream gateways instead expose model_not_found on HTTP 404.
async function cloudflareModelError(response, model) {
  let data = null;
  try { data = await response.clone().json(); } catch { /* non-JSON HTTP error */ }
  const codes = [
    data?.code, data?.error?.code, data?.error?.type, data?.result?.error?.code,
    ...(Array.isArray(data?.errors) ? data.errors.map(e => e?.code) : []),
  ];
  const gone = response.status === 410 || codes.some(code => String(code) === "5028");
  const missing = response.status === 404 && codes.some(code => String(code).toLowerCase() === "model_not_found");
  if (!gone && !missing) return null;
  console.warn("[cf-chat] model_unavailable", JSON.stringify({
    requested_model: model, upstream_status: response.status,
    reason: gone ? "model_decommissioned" : "model_not_found",
  }));
  return apiError(
    `Cloudflare model ${model} ${gone ? "has been decommissioned" : "was not found"}. Refresh the model list and select an available model, such as ${GEMMA4_MODEL}. Update CHAT_MODEL or CHAT_MODELS if they reference an unavailable model.`,
    gone ? 410 : 404,
    gone ? "model_decommissioned" : "model_not_found",
  );
}

function groqRequestBody(originalMessages, cloudflareBody, wantsStream, settings) {
  // Do not reuse Cloudflare-specific model names or chat template parameters.
  // Groq's current Qwen 3.8 supports disabling reasoning with reasoning_effort:none.
  return {
    model: settings.groqChatModel,
    messages: originalMessages,
    stream: wantsStream,
    temperature: 0.7,
    top_p: 0.8,
    max_tokens: Math.min(Math.max(cloudflareBody.max_tokens || 1024, 1024), 4096),
    ...(settings.groqChatModel.startsWith("qwen/qwen3.8") ? { reasoning_effort: "none" } : {}),
  };
}

async function runGroqFallback(env, originalMessages, cfBody, wantsStream, settings) {
  if (!env?.GROQ_API_KEY || typeof env.GROQ_API_KEY !== "string") {
    console.warn("[llm-route] cloudflare_quota_exhausted groq_secret_missing");
    return apiError("Cloudflare daily quota reached; set GROQ_API_KEY Worker secret to enable Groq fallback", 429, "quota_exceeded");
  }

  console.info("[llm-route] cloudflare_daily_quota_exhausted", JSON.stringify({
    requested_model: cfBody.model,
    provider: "groq-fallback",
    fallback_model: settings.groqChatModel,
  }));
  try {
    const fallback = await fetch(settings.groqChatUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GROQ_API_KEY}`,
        "content-type": "application/json",
        accept: wantsStream ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify(groqRequestBody(originalMessages, cfBody, wantsStream, settings)),
      redirect: "manual",
    });

    if (!fallback.ok) {
      console.warn("[llm-route] groq_http_failure", JSON.stringify({ status: fallback.status }));
      return apiError(`Groq fallback returned HTTP ${fallback.status}`, fallback.status, "upstream_error");
    }

    const headers = {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-llm-provider": "groq-fallback",
    };

    if (wantsStream) {
      const ct = fallback.headers.get("content-type") || "";
      if (!ct.toLowerCase().includes("text/event-stream")) {
        const parsed = await readChatJson(fallback, "groq_fallback_unexpected_json", settings.groqChatModel);
        if (!parsed?.content) {
          return apiError("Groq fallback returned no text", 502, "upstream_error");
        }

        const chunk = JSON.stringify({
          id: parsed.response.id, object: "chat.completion.chunk",
          created: parsed.response.created, model: settings.groqChatModel,
          choices: [{ index: 0, delta: { role: "assistant", content: parsed.content }, finish_reason: null }],
        });
        return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { ...headers, "content-type": "text/event-stream; charset=utf-8" },
        });
      }

      return new Response(observeChatStream(fallback.body, "groq_stream", settings.groqChatModel), {
        status: 200,
        headers: { ...headers, "content-type": "text/event-stream; charset=utf-8" },
      });
    }

    const parsed = await readChatJson(fallback, "groq_fallback", settings.groqChatModel);
    if (!parsed?.content) {
      return apiError("Groq fallback returned no text", 502, "upstream_error");
    }

    return new Response(JSON.stringify(parsed.response), {
      status: 200,
      headers: { ...headers, "content-type": "application/json; charset=utf-8" },
    });
  } catch (error) {
    console.warn("[llm-route] groq_fetch_failed", JSON.stringify({ name: error?.name || "Error" }));
    return apiError("Groq fallback network request failed", 502, "upstream_error");
  }
}

// Opt-in delayed hedging for non-streaming chat requests. Cloudflare starts first;
// after HEDGE_DELAY_MS, Groq starts without cancelling Cloudflare. The first
// *usable text* wins; the other in-flight request is aborted on a best-effort
// basis. A cancelled inference may still consume quota/billable tokens.
async function cloudflareHedgeCandidate(cloudflareAIRoot, cloudflareToken, body, originalMessages, signal) {
  try {
    for (const attempt of ["initial", "baseline_retry"]) {
      if (signal.aborted) return { type: "canceled", provider: "cloudflare" };
      const payload = attempt === "initial" ? body : { ...body, messages: originalMessages };
      const upstream = await fetch(cloudflareAIRoot + "/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: cloudflareToken,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(payload),
        signal,
        redirect: "manual",
      });

      if (await isCloudflareQuotaExhausted(upstream)) {
        return {
          type: "quota", provider: "cloudflare",
          response: apiError("Cloudflare daily free quota exhausted", 429, "quota_exceeded"),
        };
      }

      if (!upstream.ok) {
        const retired = await cloudflareModelError(upstream, body.model);
        return {
          type: "error", provider: "cloudflare",
          response: retired || apiError(
            "Cloudflare returned HTTP " + upstream.status,
            upstream.status, "upstream_error",
          ),
        };
      }

      const parsed = await readChatJson(
        upstream, attempt === "initial" ? "hedge_initial" : "hedge_baseline_retry", body.model,
      );
      if (parsed?.content) {
        return {
          type: "success", provider: "cloudflare",
          response: responseJson(parsed.response, 200, {
            "x-llm-provider": "cloudflare",
            "x-llm-model": body.model,
          }),
        };
      }
      if (attempt === "initial") {
        console.warn("[cf-chat] hedge_empty_final_retry_same_model");
      }
    }
    return {
      type: "error", provider: "cloudflare",
      response: apiError("Cloudflare produced no usable final text", 502, "upstream_error"),
    };
  } catch (error) {
    if (signal.aborted) return { type: "canceled", provider: "cloudflare" };
    console.warn("[llm-hedge] cloudflare_fetch_failed", JSON.stringify({
      name: error?.name || "Error",
    }));
    return {
      type: "error", provider: "cloudflare",
      response: apiError("Cloudflare inference request failed", 502, "upstream_error"),
    };
  }
}

async function groqHedgeCandidate(env, originalMessages, cfBody, settings, controller) {
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, settings.groqTimeoutMs);
  try {
    const upstream = await fetch(settings.groqChatUrl, {
      method: "POST",
      headers: {
        authorization: "Bearer " + env.GROQ_API_KEY,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(groqRequestBody(originalMessages, cfBody, false, settings)),
      signal: controller.signal,
      redirect: "manual",
    });

    if (!upstream.ok) {
      console.warn("[llm-hedge] groq_http_failure", JSON.stringify({ status: upstream.status }));
      return {
        type: "error", provider: "groq",
        response: apiError("Groq returned HTTP " + upstream.status, upstream.status, "upstream_error"),
      };
    }

    const parsed = await readChatJson(upstream, "groq_hedge", settings.groqChatModel);
    if (!parsed?.content) {
      return {
        type: "error", provider: "groq",
        response: apiError("Groq returned no usable text", 502, "upstream_error"),
      };
    }
    return {
      type: "success", provider: "groq",
      response: responseJson(parsed.response, 200, {
        "x-llm-provider": "groq-fallback",
        "x-llm-model": settings.groqChatModel,
      }),
    };
  } catch (error) {
    if (timedOut) {
      console.warn("[llm-hedge] groq_timeout", JSON.stringify({
        timeout_ms: settings.groqTimeoutMs,
      }));
      return {
        type: "timeout", provider: "groq",
        response: apiError("Groq parallel inference timed out", 504, "upstream_timeout"),
      };
    }
    if (controller.signal.aborted) return { type: "canceled", provider: "groq" };
    console.warn("[llm-hedge] groq_fetch_failed", JSON.stringify({
      name: error?.name || "Error",
    }));
    return {
      type: "error", provider: "groq",
      response: apiError("Groq parallel inference failed", 502, "upstream_error"),
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function runHedgedChat(request, env, cloudflareToken, cloudflareAIRoot, body, originalMessages, settings) {
  const start = Date.now();
  const cloudflareController = new AbortController();
  const groqController = new AbortController();
  let delayTimer = null;
  let deadlineTimer = null;
  let groqStarted = false;

  // On supported Workers compatibility dates, Request.signal also fires when
  // OpenWhispr disconnects. Abort both upstreams rather than waste inference.
  const onDisconnect = () => {
    cloudflareController.abort();
    groqController.abort();
  };
  request.signal?.addEventListener?.("abort", onDisconnect, { once: true });

  function winner(result) {
    if (result.provider === "cloudflare") groqController.abort();
    else cloudflareController.abort();
    console.info("[llm-hedge] winner", JSON.stringify({
      provider: result.provider === "groq" ? "groq-fallback" : "cloudflare",
      model: result.provider === "groq" ? settings.groqChatModel : body.model,
      hedged: groqStarted,
      elapsed_ms: Date.now() - start,
    }));
    return result.response;
  }

  try {
    const cloudflarePromise = cloudflareHedgeCandidate(
      cloudflareAIRoot, cloudflareToken, body, originalMessages, cloudflareController.signal,
    );

    const delay = new Promise(resolve => {
      delayTimer = setTimeout(() => resolve({ type: "hedge_delay" }), settings.hedgeDelayMs);
    });
    const first = await Promise.race([cloudflarePromise, delay]);
    if (first.type !== "hedge_delay") {
      if (first.type === "success") return winner(first);
      if (first.type !== "quota") return first.response || apiError("Cloudflare request cancelled", 502);
      // Preserve the quota-only fallback when the primary responds promptly.
      console.info("[llm-hedge] cloudflare_quota_fallback");
      groqStarted = true;
      const quotaFallback = await groqHedgeCandidate(
        env, originalMessages, body, settings, groqController,
      );
      return quotaFallback.type === "success" ? winner(quotaFallback)
        : quotaFallback.response || apiError("Groq quota fallback failed", 502, "upstream_error");
    }

    groqStarted = true;
    console.info("[llm-hedge] started", JSON.stringify({
      primary_model: body.model,
      secondary_model: settings.groqChatModel,
      delay_ms: settings.hedgeDelayMs,
    }));

    const groqPromise = groqHedgeCandidate(
      env, originalMessages, body, settings, groqController,
    );
    const remainingMs = Math.max(1, settings.hedgeOverallTimeoutMs - (Date.now() - start));
    const deadline = new Promise(resolve => {
      deadlineTimer = setTimeout(() => resolve({ type: "deadline" }), remainingMs);
    });

    const pending = [
      { provider: "cloudflare", promise: cloudflarePromise },
      { provider: "groq", promise: groqPromise },
    ];
    const failures = [];
    while (pending.length) {
      const result = await Promise.race([...pending.map(item => item.promise), deadline]);
      if (result.type === "deadline") {
        cloudflareController.abort();
        groqController.abort();
        console.warn("[llm-hedge] overall_timeout", JSON.stringify({
          max_ms: settings.hedgeOverallTimeoutMs,
        }));
        return apiError("Both providers exceeded the dictation request deadline", 504, "upstream_timeout");
      }
      const index = pending.findIndex(item => item.provider === result.provider);
      if (index < 0) continue;
      pending.splice(index, 1);
      if (result.type === "success") return winner(result);
      failures.push(result);
    }

    // The quota outcome is actionable if Groq also failed, but prefer the
    // provider's actual error when no usable response was produced.
    const groqError = failures.find(item => item.provider === "groq" && item.response);
    const cloudflareError = failures.find(item => item.provider === "cloudflare" && item.response);
    return groqError?.response || cloudflareError?.response
      || apiError("Neither Cloudflare nor Groq produced usable text", 502, "upstream_error");
  } finally {
    if (delayTimer !== null) clearTimeout(delayTimer);
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
    request.signal?.removeEventListener?.("abort", onDisconnect);
  }
}

async function handleChat(request, cloudflareToken, env, cloudflareAIRoot, settings) {
  if (limitByHeader(request, settings.maxChatBytes)) {
    return apiError("Chat request too large", 413);
  }

  let body;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).length > settings.maxChatBytes) {
      return apiError("Chat request too large", 413);
    }

    body = JSON.parse(raw);
  } catch {
    return apiError("Invalid JSON", 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.messages)) {
    return apiError("messages must be an array", 400);
  }

  if (typeof body.model !== "string" || !CF_MODEL_ID.test(body.model)) {
    return apiError("model must be a Cloudflare Workers AI ID in @cf/author/model format", 400);
  }
  const isQwen38 = body.model === QWEN38_MODEL;
  const isGemma4 = body.model === GEMMA4_MODEL;

  // Both supported templates allow thinking to be disabled for fast dictation.
  // All other models receive client parameters unchanged.
  if (isQwen38 || isGemma4) {
    delete body.reasoning_effort;
    delete body.reasoning;
    delete body.enable_thinking;
    delete body.reasoning_budget;
    const template = body.chat_template_kwargs;
    body.chat_template_kwargs = {
      ...(template && typeof template === "object" && !Array.isArray(template) ? template : {}),
      enable_thinking: false,
    };

    if (isQwen38) {
      if (!Number.isFinite(body.temperature) || body.temperature < 0) {
        body.temperature = 0.2;
      }
      if (!Number.isFinite(body.top_p) || body.top_p <= 0) {
        body.top_p = 0.8;
      }
      if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1024) {
        body.max_tokens = 1024;
      }
      body.max_tokens = Math.min(body.max_tokens, 4096);
    }
  }

  const originalMessages = structuredClone(body.messages);

  // Handy normally sends non-streaming requests, while OpenLess needs SSE.
  // Honor each client instead of forcing stream=false for every request.
  const wantsStream = body.stream === true;
  body.stream = wantsStream;

  console.info("[llm-route] selected_model", JSON.stringify({
    provider: "cloudflare", model: body.model, stream: wantsStream,
  }));

  if (settings.hedgeOnSlow && !wantsStream) {
    if (typeof env?.GROQ_API_KEY === "string" && env.GROQ_API_KEY.trim()) {
      return runHedgedChat(
        request, env, cloudflareToken, cloudflareAIRoot, body, originalMessages, settings,
      );
    }
    console.warn("[llm-hedge] skipped_missing_groq_secret");
  }

  try {
    const upstream = await fetch(`${cloudflareAIRoot}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: cloudflareToken,
        "content-type": "application/json",
        accept: wantsStream ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify(body),
      redirect: "manual",
    });

    if (await isCloudflareQuotaExhausted(upstream)) {
      return runGroqFallback(env, originalMessages, body, wantsStream, settings);
    }

    if (!upstream.ok) {
      const modelError = await cloudflareModelError(upstream, body.model);
      if (modelError) return modelError;
      console.warn("[cf-chat] upstream_http_failure", JSON.stringify({ status: upstream.status, requested_model: body.model }));
      return apiError(`Cloudflare returned HTTP ${upstream.status}`, upstream.status, "upstream_error");
    }

    if (wantsStream) {
      // Preserve the actual stream for OpenLess. Detect unexpected JSON to avoid
      // delivering an HTTP-200 error object as though it were an SSE event stream.
      const mime = upstream.headers.get("content-type") || "";
      if (!mime.toLowerCase().includes("text/event-stream")) {
        const unpacked = await readChatJson(upstream, "stream_unexpected_json", body.model);
        if (unpacked?.content) {
          const chunk = JSON.stringify({
            id: unpacked.response.id, object: "chat.completion.chunk",
            created: unpacked.response.created, model: body.model,
            choices: [{ index: 0, delta: { role: "assistant", content: unpacked.content }, finish_reason: null }],
          });

          return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" },
          });
        }

        return apiError("Cloudflare stream returned no usable content; inspect [cf-chat] Worker log", 502, "upstream_error");
      }

      return new Response(observeChatStream(upstream.body, "cloudflare_stream", body.model), {
        status: upstream.status,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-llm-provider": "cloudflare",
          "x-llm-model": body.model,
        },
      });
    }

    const parsed = await readChatJson(upstream, "initial", body.model);
    if (parsed?.content) {
      return responseJson(parsed.response, 200, {
        "x-llm-provider": "cloudflare",
        "x-llm-model": body.model,
      });
    }

    // Retry the same model with the original user message if cleanup returned no text.
    console.warn("[cf-chat] empty_final_retry_baseline_same_model");
    const baselineBody = { ...body, messages: originalMessages };
    const fallback = await fetch(`${cloudflareAIRoot}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: cloudflareToken, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(baselineBody),
      redirect: "manual",
    });

    if (await isCloudflareQuotaExhausted(fallback)) {
      return runGroqFallback(env, originalMessages, body, false, settings);
    }

    if (!fallback.ok) {
      const modelError = await cloudflareModelError(fallback, body.model);
      if (modelError) return modelError;
      console.warn("[cf-chat] baseline_http_failure", JSON.stringify({ status: fallback.status, requested_model: body.model }));
      return apiError(`Cloudflare baseline retry returned HTTP ${fallback.status}`, 502, "upstream_error");
    }

    const retryResult = await readChatJson(fallback, "baseline_retry", body.model);
    if (retryResult?.content) {
      return responseJson(retryResult.response, 200, {
        "x-llm-provider": "cloudflare",
        "x-llm-model": body.model,
      });
    }

    return apiError("Cloudflare chat model gave no final text on initial or retry request; inspect [cf-chat] logs", 502, "upstream_error");
  } catch (error) {
    console.warn("[cf-chat] fetch_or_parse_failed", JSON.stringify({name: error?.name || "Error"}));
    return apiError("Cloudflare chat service unreachable or response invalid", 502, "upstream_error");
  }
}

class TranscriptionResponse {
  static format(result, responseFormat, language, headers = {}) {
    if (responseFormat === "text") {
      return new Response(result.text, {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers },
      });
    }

    if (responseFormat === "verbose_json") {
      return responseJson({
        text: result.text, task: "transcribe", language: result.language || language || "",
      }, 200, headers);
    }

    return responseJson({ text: result.text }, 200, headers);
  }
}

class ASRCredentials {
  static _cursors = new Map();

  static from(env, provider) {
    const prefix = provider.toUpperCase();
    const setting = prefix + "_ASR_KEYS";
    if (env[setting] === undefined) {
      const single = optionalText(env, prefix + "_API_KEY", "").trim();
      return single ? new this(provider, [single]) : null;
    }

    let keys;
    try {
      keys = JSON.parse(env[setting]);
    } catch {
      throw new Error(setting + " must be a JSON array");
    }

    if (!Array.isArray(keys) || !keys.length || keys.some(key => typeof key !== "string" || !/^[!-~]+$/.test(key))
        || new Set(keys).size !== keys.length) {
      throw new Error(setting + " requires distinct nonempty API keys");
    }

    return new this(provider, keys);
  }

  constructor(provider, keys) {
    this._provider = provider;
    this._keys = keys;
  }

  next() {
    if (this._keys.length === 1) {
      return this._keys[0];
    }

    // Only the slot index survives across requests on this isolate.
    const cursors = this.constructor._cursors;
    const index = (cursors.get(this._provider) ?? 0) % this._keys.length;
    cursors.set(this._provider, (index + 1) % this._keys.length);
    return this._keys[index];
  }
}

class ASRUsage {
  static _schema = `CREATE TABLE IF NOT EXISTS asr_daily (
    day TEXT NOT NULL, provider TEXT NOT NULL,
    attempts INTEGER NOT NULL, successes INTEGER NOT NULL, rateLimited INTEGER NOT NULL,
    successMs INTEGER NOT NULL, totalMs INTEGER NOT NULL,
    audioSeconds REAL NOT NULL, timedClips INTEGER NOT NULL,
    PRIMARY KEY (day, provider)
  )`;

  static _increment = `INSERT INTO asr_daily
    (day, provider, attempts, successes, rateLimited, successMs, totalMs, audioSeconds, timedClips)
    VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(day, provider) DO UPDATE SET
      attempts = attempts + 1,
      successes = successes + excluded.successes,
      rateLimited = rateLimited + excluded.rateLimited,
      successMs = successMs + excluded.successMs,
      totalMs = totalMs + excluded.totalMs,
      audioSeconds = audioSeconds + excluded.audioSeconds,
      timedClips = timedClips + excluded.timedClips`;

  static _summary = `SELECT provider, SUM(attempts) AS attempts,
    SUM(successes) AS successes, SUM(rateLimited) AS rateLimited,
    ROUND(100.0 * SUM(successes) / SUM(attempts), 2) AS successPercent,
    ROUND(1.0 * SUM(successMs) / NULLIF(SUM(successes), 0), 1) AS avgSuccessMs,
    ROUND(1.0 * SUM(totalMs) / SUM(attempts), 1) AS avgAttemptMs,
    ROUND(SUM(audioSeconds), 3) AS audioSeconds, SUM(timedClips) AS timedClips
    FROM asr_daily WHERE day BETWEEN ? AND ? GROUP BY provider ORDER BY provider`;

  static _day(timestamp) {
    return new Date(timestamp + 8 * 3600000).toISOString().slice(0, 10);
  }

  static async report(request, env) {
    if (!AutoTranscription.isAuthorized(bearerFrom(request), env)) {
      return apiError("Invalid ASR gateway key", 401, "authentication_error");
    }
    if (!env.ASR_STATS) {
      return apiError("Bind ASR_STATS to a D1 database", 503, "configuration_error");
    }

    const date = new URL(request.url).searchParams.get("date") || this._day(Date.now());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))
        || new Date(date).toISOString().slice(0, 10) !== date) {
      return apiError("Expected a valid YYYY-MM-DD date", 400);
    }

    const month = date.slice(0, 7);
    const db = env.ASR_STATS;
    try {
      const [, daily, monthly] = await db.batch([
        db.prepare(this._schema),
        db.prepare(this._summary).bind(date, date),
        db.prepare(this._summary).bind(month + "-01", month + "-31"),
      ]);
      return responseJson({ timeZone: "Asia/Taipei", date, month, daily: daily.results, monthly: monthly.results });
    } catch (error) {
      console.warn("[asr-stats] read_failed", error.name);
      return apiError("ASR statistics unavailable", 503, "server_error");
    }
  }

  constructor(db) {
    this._db = db;
    this._attempts = [];
  }

  record(provider, startedAt, outcome) {
    const elapsed = Date.now() - startedAt;
    const success = Boolean(outcome.result);
    const duration = outcome.result?.duration;
    const timed = Number.isFinite(duration) && duration >= 0;

    this._attempts.push([
      this.constructor._day(startedAt), provider, Number(success), Number(outcome.status === 429),
      success ? elapsed : 0, elapsed, timed ? duration : 0, Number(timed),
    ]);
  }

  async save() {
    if (!this._attempts.length) {
      return;
    }

    try {
      const statements = this._attempts.map(values => this._db.prepare(this.constructor._increment).bind(...values));
      await this._db.batch([this._db.prepare(this.constructor._schema), ...statements]);
    } catch (error) {
      console.warn("[asr-stats] write_failed", error.name);
    }
  }
}

class ASRProvider {
  constructor({ name, url, model, key, timeoutMs }) {
    this.name = name;
    this.url = url;
    this.model = model;
    this._credentials = key;
    this._timeoutMs = timeoutMs;
  }

  supports() {
    return true;
  }

  _normalize(payload) {
    return payload;
  }

  async transcribe(input, requestSignal) {
    const startedAt = Date.now();
    const timeoutSignal = AbortSignal.timeout(this._timeoutMs);
    const signal = AbortSignal.any([requestSignal, timeoutSignal]);
    const { url, headers, body } = this._request(input);

    try {
      const upstream = await fetch(url, {
        method: "POST",
        headers: { ...headers, accept: "application/json" },
        body,
        signal,
        redirect: "manual",
      });

      console.info("[asr-route] upstream_response", JSON.stringify({
        provider: this.name, model: this.model, status: upstream.status, elapsedMs: Date.now() - startedAt,
      }));

      if (!upstream.ok) {
        const retryAfter = upstream.headers.get("retry-after");
        await upstream.body?.cancel();
        return { status: upstream.status, retryAfter };
      }

      const result = this._normalize(await upstream.json());
      if (typeof result?.text !== "string") {
        console.warn("[asr-route] invalid_transcription", JSON.stringify({ provider: this.name }));
        return { status: 502 };
      }

      return { status: 200, result };
    } catch (error) {
      if (requestSignal.aborted) {
        console.info("[asr-route] client_cancelled", JSON.stringify({ provider: this.name }));
        throw error;
      }

      console.warn("[asr-route] upstream_failure", JSON.stringify({
        provider: this.name, name: error.name, timedOut: timeoutSignal.aborted,
      }));
      return { status: timeoutSignal.aborted ? 504 : 502 };
    }
  }
}

class MultipartASRProvider extends ASRProvider {
  _request(input) {
    const form = new FormData();
    form.set("model", this.model);
    for (const [key, value] of Object.entries(this._getParameters(input))) {
      form.set(key, value);
    }

    form.set("file", input.file, input.file.name);
    return { url: this.url, headers: { authorization: "Bearer " + this._credentials.next() }, body: form };
  }
}

class GroqASRProvider extends MultipartASRProvider {
  constructor(env, key, timeoutMs) {
    super({
      name: "groq",
      url: "https://api.groq.com/openai/v1/audio/transcriptions",
      model: nonEmptyText(env, "GROQ_ASR_MODEL", "whisper-large-v3"),
      key,
      timeoutMs,
    });
    this._responseFormat = env.ASR_STATS ? "verbose_json" : "json";
  }

  _getParameters(input) {
    const parameters = { response_format: this._responseFormat };
    if (input.language && input.language !== "auto") {
      parameters.language = input.language;
    }

    if (input.prompt) {
      parameters.prompt = input.prompt;
    }

    return parameters;
  }
}

class CohereASRProvider extends MultipartASRProvider {
  constructor(env, key, timeoutMs) {
    super({
      name: "cohere",
      url: "https://api.cohere.com/v2/audio/transcriptions",
      model: nonEmptyText(env, "COHERE_ASR_MODEL", "cohere-transcribe-2.0"),
      key,
      timeoutMs,
    });
  }

  _getParameters(input) {
    return { language: input.language || "auto" };
  }

  supports(file) {
    return /\.(?:flac|mp3|mpeg|mpga|ogg|wav)$/i.test(file.name);
  }
}

class DeepgramASRProvider extends ASRProvider {
  constructor(env, key, timeoutMs) {
    super({
      name: "deepgram",
      url: "https://api.deepgram.com/v1/listen",
      model: nonEmptyText(env, "DEEPGRAM_ASR_MODEL", "nova-3"),
      key,
      timeoutMs,
    });

    this._language = optionalText(env, "DEEPGRAM_ASR_LANGUAGE", "").trim();

    const terms = optionalText(env, "DEEPGRAM_ASR_KEYTERMS", "").split(",").map(term => term.trim());
    this._terms = [...new Set(terms.filter(Boolean))];
    if (this._terms.some(term => /[:;\r\n]/.test(term)) || new TextEncoder().encode(this._terms.join(" ")).length > 500) {
      throw new Error("DEEPGRAM_ASR_KEYTERMS requires comma-separated terms without weights, up to 500 UTF-8 bytes");
    }
  }

  _request({ file, language }) {
    language = this._language || language;

    const url = new URL(this.url);
    url.searchParams.set("model", this.model);
    url.searchParams.set("smart_format", "true");

    if (!language || language === "auto") {
      url.searchParams.set("detect_language", "true");
    } else {
      url.searchParams.set("language", language === "zh" ? "zh-TW" : language);
    }

    if (language === "multi") {
      url.searchParams.append("language_hint", "zh");
      url.searchParams.append("language_hint", "en");
    }

    for (const term of this._terms) {
      url.searchParams.append("keyterm", term);
    }

    const headers = {
      authorization: "Token " + this._credentials.next(),
      "content-type": file.type.startsWith("audio/") ? file.type : "application/octet-stream",
    };
    return { url: url.href, headers, body: file };
  }

  _normalize(payload) {
    const channel = payload?.results?.channels?.[0];
    return {
      text: channel?.alternatives?.[0]?.transcript,
      duration: payload?.metadata?.duration,
      language: channel?.detected_language,
    };
  }
}

class ASRCooldown {
  static _getDelaySeconds(retryAfter, fallbackSeconds, now) {
    if (retryAfter === null || retryAfter === undefined) {
      return fallbackSeconds;
    }

    if (/^\d+$/.test(retryAfter)) {
      return Math.min(Number(retryAfter), 31 * 86400);
    }

    const until = Date.parse(retryAfter);
    if (Number.isFinite(until)) {
      return Math.min(31 * 86400, Math.max(0, Math.ceil((until - now) / 1000)));
    }

    return fallbackSeconds;
  }

  constructor(binding, provider, rateLimitSeconds) {
    this._binding = binding;
    this._provider = provider;
    this._key = provider + "-asr-retry-until";
    this._rateLimitSeconds = rateLimitSeconds;
  }

  async isActive() {
    const value = await this._binding.get(this._key);
    if (value === null) {
      return false;
    }

    const until = Number(value);
    if (!Number.isSafeInteger(until) || until <= 0) {
      throw new Error("Invalid ASR cooldown timestamp");
    }

    return until > Date.now();
  }

  async pause({ retryAfter, status }) {
    const fallbackSeconds = status === 429 ? this._rateLimitSeconds : 60;
    const now = Date.now();
    const seconds = this.constructor._getDelaySeconds(retryAfter, fallbackSeconds, now);

    await this._binding.put(this._key, String(now + seconds * 1000), {
      expirationTtl: Math.max(60, seconds),
    });
    console.info("[asr-route] " + this._provider + "_cooldown", JSON.stringify({ seconds, status }));
  }
}

class ASRRoutes {
  static _providers = new Map([
    ["cohere", { type: CohereASRProvider, timeout: 5000 }],
    ["groq", { type: GroqASRProvider, timeout: 12000 }],
    ["deepgram", { type: DeepgramASRProvider, timeout: 9000 }],
  ]);

  static _order(env) {
    const order = nonEmptyText(env, "ASR_PROVIDER_ORDER", [...this._providers.keys()].join(","))
      .split(",").map(name => name.trim().toLowerCase());
    if (new Set(order).size !== order.length || order.some(name => !this._providers.has(name))) {
      throw new Error("ASR_PROVIDER_ORDER requires unique names from cohere, groq, deepgram");
    }

    return order;
  }

  static build(env) {
    const order = this._order(env);
    const routes = [];
    let budget = 0;

    for (const name of order) {
      const keys = ASRCredentials.from(env, name);
      if (!keys && env.ASR_PROVIDER_ORDER === undefined && name !== "groq") {
        continue;
      }
      if (!keys) {
        throw new Error("Missing ASR credentials for " + name);
      }

      const { type, timeout } = this._providers.get(name);
      const timeoutMs = positiveInteger(env, name.toUpperCase() + "_ASR_TIMEOUT_MS", timeout);
      budget += timeoutMs;

      const provider = new type(env, keys, timeoutMs);
      routes.push({ provider });
    }

    if (budget > 28000) {
      throw new Error("Combined ASR timeouts must not exceed 28000ms");
    }

    const hasDeepgram = routes.some(route => route.provider instanceof DeepgramASRProvider);
    for (const route of routes) {
      const { provider } = route;
      if (provider instanceof GroqASRProvider && !hasDeepgram && route === routes.at(-1)) {
        continue;
      }
      if (!env.ASR_STATE) {
        throw new Error("Bind ASR_STATE KV to enable Cohere or Deepgram");
      }

      const seconds = provider instanceof CohereASRProvider
        ? positiveInteger(env, "COHERE_ASR_RATE_LIMIT_COOLDOWN_SECONDS", 3600) : 60;
      route.cooldown = new ASRCooldown(env.ASR_STATE, provider.name, seconds);
    }

    return routes;
  }

  static forFile(routes, file) {
    return routes.filter(({ provider }) => {
      if (provider.supports(file)) {
        return true;
      }

      console.info("[asr-route] unsupported_format", JSON.stringify({ provider: provider.name }));
      return false;
    });
  }
}

class AutoTranscription {
  static MODEL = "auto-asr";

  static isAuthorized(authorization, env) {
    const key = env.ASR_GATEWAY_KEY;
    return typeof key === "string" && key.length > 0 && authorization?.split(/\s+/)[1] === key;
  }

  static async handle(input, authorization, env, signal, ctx) {
    if (!env.ASR_GATEWAY_KEY) {
      return apiError("Set ASR_GATEWAY_KEY Worker secret to enable auto-asr", 503, "configuration_error");
    }
    if (!this.isAuthorized(authorization, env)) {
      return apiError("Invalid ASR gateway key", 401, "authentication_error");
    }

    let router;
    try {
      router = new this(env);
    } catch (error) {
      return apiError(error.message, 503, "configuration_error");
    }

    return router.transcribe(input, signal, ctx);
  }

  constructor(env) {
    this._routes = ASRRoutes.build(env);
    this._usage = env.ASR_STATS ? new ASRUsage(env.ASR_STATS) : null;
  }

  async _isReady({ provider, cooldown }) {
    try {
      if (await cooldown?.isActive()) {
        console.info("[asr-route] cooldown_active", JSON.stringify({ provider: provider.name }));
        return false;
      }

      return true;
    } catch (error) {
      console.warn("[asr-route] cooldown_read_failed", JSON.stringify({ provider: provider.name, name: error.name }));
      return provider instanceof GroqASRProvider;
    }
  }

  _shouldFallback(status) {
    return status === 429 || status === 408 || status >= 500;
  }

  async _pause({ provider, cooldown }, outcome) {
    try {
      await cooldown.pause(outcome);
    } catch (error) {
      console.warn("[asr-route] cooldown_write_failed", JSON.stringify({ provider: provider.name, name: error.name }));
    }
  }

  _format(provider, outcome, input) {
    if (outcome.result) {
      return TranscriptionResponse.format(outcome.result, input.responseFormat, input.language, {
        "x-asr-provider": provider.name,
        "x-asr-model": provider.model,
      });
    }

    const status = outcome.status;
    const upstreamAuthFailed = [401, 403, 498].includes(status);
    const redirected = status >= 300 && status < 400;
    const clientStatus = upstreamAuthFailed || redirected ? 502 : status;
    const message = provider.name + " ASR returned HTTP " + status;
    return apiError(message, clientStatus, "upstream_error");
  }

  async transcribe(input, signal, ctx) {
    const eligible = ASRRoutes.forFile(this._routes, input.file);
    if (!eligible.length) {
      return apiError("No configured ASR provider supports this file format", 415);
    }

    const writes = [];
    let failure;

    try {
      for (const route of eligible) {
        if (!(await this._isReady(route))) {
          continue;
        }

        const { provider, cooldown } = route;
        const startedAt = Date.now();
        const outcome = await provider.transcribe(input, signal);
        this._usage?.record(provider.name, startedAt, outcome);

        if (outcome.result || !this._shouldFallback(outcome.status)) {
          return this._format(provider, outcome, input);
        }

        failure = { provider, outcome };
        if (cooldown) {
          writes.push(this._pause(route, outcome));
        }
      }

      if (failure) {
        return this._format(failure.provider, failure.outcome, input);
      }

      return apiError("ASR providers cooling down, retry later", 429, "rate_limit_error");
    } finally {
      if (this._usage) {
        const save = this._usage.save();
        if (ctx) {
          ctx.waitUntil(save);
        } else {
          writes.push(save);
        }
      }

      await Promise.all(writes);
    }
  }
}

async function handleTranscription(request, cloudflareToken, env, cloudflareAIRoot, settings, ctx) {
  if (limitByHeader(request, settings.maxMultipartBytes)) {
    return apiError(`Audio upload too large (max ${settings.maxAudioBytes} bytes of audio)`, 413);
  }

  const contentType = request.headers.get("content-type") || "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) {
    return apiError("Send multipart/form-data with file and model fields", 415);
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return apiError("Malformed multipart/form-data", 400);
  }

  const file = form.get("file");
  if (!(file instanceof Blob) || file.size <= 0) {
    return apiError("Missing nonempty audio file field", 400);
  }
  if (file.size > settings.maxAudioBytes) {
    return apiError(`Audio file too large (max ${settings.maxAudioBytes} bytes)`, 413);
  }

  const model = form.get("model");
  const isAuto = typeof model === "string" && model.trim() === AutoTranscription.MODEL;
  if (!isAuto && (typeof model !== "string" || !settings.asrAliases.has(model.trim()))) {
    return apiError(`ASR model must be one of: ${[...settings.asrAliases, AutoTranscription.MODEL].join(", ")}`, 400);
  }

  if (!isAuto && AutoTranscription.isAuthorized(cloudflareToken, env)) {
    return apiError("ASR gateway key only authorizes auto-asr", 401, "authentication_error");
  }

  const responseFormat = form.get("response_format");
  if (responseFormat !== null && !["json", "verbose_json", "text"].includes(String(responseFormat))) {
    return apiError("Supported response_format: json, verbose_json, text", 400);
  }

  const languageField = form.get("language");
  if (languageField !== null && (typeof languageField !== "string" || !/^[A-Za-z-]{2,12}$/.test(languageField))) {
    return apiError("Invalid language code", 400);
  }

  const hint = form.get("prompt");
  if (hint !== null && typeof hint !== "string") {
    return apiError("Invalid prompt", 400);
  }

  const language = languageField || settings.defaultAsrLanguage;
  const initialPrompt = contextPrompt(hint, settings);

  if (isAuto) {
    return AutoTranscription.handle({
      file, language, prompt: initialPrompt, responseFormat,
    }, cloudflareToken, env, request.signal, ctx);
  }

  // Audio encoding is passed to Cloudflare Whisper, which validates the format.
  const bytes = new Uint8Array(await file.arrayBuffer());
  const input = {
    audio: toBase64(bytes),
    task: "transcribe",
  };
  if (language) {
    input.language = language;
  }

  if (initialPrompt) {
    input.initial_prompt = initialPrompt;
  }

  let upstream;
  try {
    upstream = await fetch(`${cloudflareAIRoot}/run/${settings.asrModel}`, {
      method: "POST",
      headers: { authorization: cloudflareToken, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(input),
      redirect: "manual",
    });
  } catch {
    return apiError("Cloudflare transcription service unreachable", 502, "upstream_error");
  }

  let data;
  try {
    data = await upstream.json();
  } catch {
    return apiError(`Cloudflare returned non-JSON transcription response (HTTP ${upstream.status})`, 502, "upstream_error");
  }

  if (!upstream.ok || data?.success === false) {
    // Expose status and a short error classification, but never log speech or tokens.
    const firstError = Array.isArray(data?.errors) ? data.errors[0] : null;
    const message = firstError?.message || data?.error?.message || data?.error || `Cloudflare returned HTTP ${upstream.status}`;
    return apiError(String(message).slice(0, 400), upstream.ok ? 502 : upstream.status, "upstream_error");
  }

  // Workers AI REST /ai/run returns { result:{ text }, success:true }.
  // Also handle direct {text} returned by some API versions.
  const result = data?.result && typeof data.result === "object" ? data.result : data;
  if (typeof result?.text !== "string") {
    return apiError("Cloudflare ASR response missing result.text", 502, "upstream_error");
  }

  return TranscriptionResponse.format(result, responseFormat, language);
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";

    const configurationError = validateConfiguration(env);
    if (configurationError) {
      return apiError(configurationError, 503, "configuration_error");
    }

    let settings;
    try {
      settings = getSettings(env);
    } catch (error) {
      return apiError(error.message, 503, "configuration_error");
    }

    if (request.method === "GET" && (path === "/" || path === "/health")) {
      return responseJson({
        ok: true,
        service: "handy-openless-cloudflare-gateway",
        chat_model: settings.chatModel,
        transcription_model: settings.asrModel,
        version: "3.5.0",
        hedge_enabled: settings.hedgeOnSlow,
        hedge_delay_ms: settings.hedgeDelayMs,
      });
    }

    if (request.method === "GET" && path === "/v1/asr/stats") {
      return ASRUsage.report(request, env);
    }

    // Authenticated clients see Cloudflare's live text-generation catalog.
    // Without a token or catalog permission, expose configured models only.
    if (request.method === "GET" && (path === "/v1/models" || path === "/models")) {
      const cloudflareToken = bearerFrom(request);
      if (AutoTranscription.isAuthorized(cloudflareToken, env)) {
        return responseJson({
          object: "list",
          data: [{ id: AutoTranscription.MODEL, object: "model", created: 0, owned_by: "gateway" }],
        });
      }

      const ids = await availableChatModels(
        settings, getCloudflareAIRoot(env.CF_ACCOUNT_ID), cloudflareToken,
      );
      return responseJson({
        object: "list",
        data: ids.map(id => ({
          id, object: "model", created: 0, owned_by: "cloudflare",
        })),
      });
    }

    const chat = path === "/v1/chat/completions" || path === "/chat/completions";
    const asr = path === "/v1/audio/transcriptions" || path === "/audio/transcriptions";
    if (!chat && !asr) {
      return apiError("Not found", 404);
    }
    if (request.method !== "POST") {
      return apiError("Method not allowed", 405);
    }

    const cloudflareToken = bearerFrom(request);
    if (!cloudflareToken) {
      return apiError("Provide your API Key as a Bearer token", 401, "authentication_error");
    }

    if (chat && AutoTranscription.isAuthorized(cloudflareToken, env)) {
      return apiError("Use your Cloudflare Workers AI token for chat", 401, "authentication_error");
    }

    const cloudflareAIRoot = getCloudflareAIRoot(env.CF_ACCOUNT_ID);
    return chat
      ? handleChat(request, cloudflareToken, env, cloudflareAIRoot, settings)
      : handleTranscription(request, cloudflareToken, env, cloudflareAIRoot, settings, ctx);
  },
};
