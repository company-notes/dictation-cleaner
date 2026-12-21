# Dictation Cleaner

An OpenAI-compatible Cloudflare Worker for AI dictation cleanup, designed for **OpenWhispr**, **Handy**, and **OpenLess**. It uses **Cloudflare Workers AI** for text cleanup and can optionally switch to a **Groq** text model when Cloudflare's daily free inference quota is exhausted.

This is a single-file Worker. You can deploy it from the Cloudflare dashboard without installing a command-line tool.

## How it works

The chat gateway supports **any Cloudflare Workers AI text-generation model that accepts OpenAI Chat Completions**, not just Qwen. The preferred `CHAT_MODEL` is not an allowlist. Authenticated `GET /v1/models` uses Cloudflare's current text-generation catalog; a caller can also submit another valid `@cf/author/model` ID directly. Cloudflare determines whether that model and request parameters are actually supported.


```text
OpenWhispr / Handy / OpenLess
  ├─ Speech recognition: /v1/audio/transcriptions (auto-asr)
  │            │  Dedicated ASR_GATEWAY_KEY
  │            ▼
  │       Your Cloudflare Worker → Cohere (optional) → Groq → Deepgram (optional)
  │       Or configure Groq Whisper directly in the app
  └─ Text cleanup: OpenAI-compatible /v1/chat/completions
               │  Your Cloudflare Workers AI token
               ▼
          Your Cloudflare Worker
               │  CF_ACCOUNT_ID + the same Bearer token
               ▼
    Cloudflare Workers AI / selected @cf/... chat model
               └─ Optional: on daily free quota exhaustion only
                  → Groq Qwen3.8-27B (requires GROQ_API_KEY)
```

You can use the Worker's `/v1/audio/transcriptions` endpoint as a Cloudflare Whisper ASR adapter or select the private `auto-asr` model to try Cohere (optional), Groq, then Deepgram (optional). With `auto-asr`, both ASR and LLM requests reach the same Worker as separate calls. The LLM cleanup pipeline and Cloudflare token authentication stay unchanged.

### Auto ASR gateway (OpenWhispr)

1. Keep the current Worker and LLM configuration. Replace its code with the updated `worker.js`.
2. Add a new **Secret** named `ASR_GATEWAY_KEY` containing a randomly generated high-entropy token (for example, generate 32 random bytes using `openssl rand -hex 32`). This is a dedicated client credential for the private ASR route, not a provider API key.
3. Set the `GROQ_API_KEY` Worker secret if it is not already configured. Initially omit `COHERE_API_KEY` to test Groq-only routing and compare direct versus gateway latency.
4. In OpenWhispr, open **AI Models → Speech to Text → Dictation → Cloud Provider → Custom**. Enter your Worker base URL ending in `/v1`, the value of `ASR_GATEWAY_KEY` as the API Key, and `auto-asr` as the model. If the application fetches the model list with this key, it will receive only `auto-asr`. Leave the language-model URL, Cloudflare API token, model, and prompts unchanged.
5. To enable Cohere, create a dedicated Workers KV namespace and bind it as `ASR_STATE` under the Worker's bindings. Add the `COHERE_API_KEY` secret, then deploy. Use a trial key only under Cohere's evaluation terms; do not assume production usage is free.
6. To add [Deepgram Nova-3](https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded), reuse the same `ASR_STATE` binding and add the Worker secret `DEEPGRAM_API_KEY`. Deploy the updated Worker. Keep the OpenWhispr settings unchanged. With default ordering and single keys, remove the secret to disable Deepgram.

By default the router tries Cohere for WAV, FLAC, MP3, MPEG, MPGA and OGG. Other extensions, including WebM, start at Groq. A 429, 408, timeout, invalid transcript or 5xx advances to the next available provider. Each provider receives at most one attempt per dictation. Other 4xx errors, including credential failures, stop the chain. Only Groq receives the vocabulary prompt. Cohere and Groq receive multipart forms. Deepgram receives the original binary audio with smart formatting enabled. For Deepgram, `zh` maps to `zh-TW`, empty or `auto` enables language detection, and other language codes pass through.

Cohere keeps its existing KV cooldown. Enabling Deepgram adds independent Groq and Deepgram cooldowns. Each uses Retry-After when valid. Otherwise the delay is 60 seconds except for Cohere 429 responses, which default to one hour. Each eligible provider is tried again after expiry. If all eligible providers are cooling down, the gateway returns 429 without uploading audio. KV is eventually consistent. On KV read failure the gateway still attempts Groq and skips providers whose cooldown cannot be checked. Write failures are logged and do not prevent fallback.

**Optional auto-ASR settings** (Text variables; defaults shown):

| Variable | Default | Meaning |
| --- | --- | --- |
| `ASR_PROVIDER_ORDER` | unset | Optional ordered subset of cohere, groq, deepgram |
| `DEEPGRAM_ASR_LANGUAGE` | unset | Deepgram-only language override, including multi or auto |
| `DEEPGRAM_ASR_KEYTERMS` | empty | Optional comma-separated vocabulary |
| `DEEPGRAM_ASR_MODEL` | `nova-3` | Deepgram pre-recorded audio model |
| `DEEPGRAM_ASR_TIMEOUT_MS` | `9000` | Maximum time for Deepgram |
| `GROQ_ASR_MODEL` | `whisper-large-v3` | Groq audio model |
| `COHERE_ASR_MODEL` | `cohere-transcribe-2.0` | Cohere audio model |
| `GROQ_ASR_TIMEOUT_MS` | `12000` | Maximum time for a Groq ASR request |
| `COHERE_ASR_TIMEOUT_MS` | `5000` | Maximum time for a Cohere ASR request |
| `COHERE_ASR_RATE_LIMIT_COOLDOWN_SECONDS` | `3600` | Cooldown for 429 without Retry-After |

The combined ASR timeouts must be no greater than 28,000 ms. The existing file size and language settings also apply. For automatic language detection, set `DEFAULT_ASR_LANGUAGE` to an empty value or send `language=auto` on the auto-ASR route. The default remains `zh` for Chinese dictation.

To verify the route, check the response headers `x-asr-provider` and `x-asr-model`, and inspect Worker Observability logs for `[asr-route]`. The logs record provider, model, HTTP status, elapsed milliseconds and cooldown events, never speech, prompts or keys. Compare repeated requests with the same WAV file directly against Groq and through the Worker to measure real network overhead; each provider with a cooldown incurs one KV read when reached for a supported file. No latency guarantee is implied.

See [Cohere transcription](https://docs.cohere.com/docs/audio-transcription-quickstart), [Cohere rate limits](https://docs.cohere.com/docs/rate-limits), [Groq speech to text](https://console.groq.com/docs/speech-to-text), and [Workers KV consistency](https://developers.cloudflare.com/kv/concepts/how-kv-works/).

### Provider order and credential rotation

The default order is Cohere → Groq → Deepgram. Without an explicit order, Groq is required and providers without optional keys are skipped. Set `ASR_PROVIDER_ORDER` to a comma-separated list to change priority. For example, `deepgram,cohere,groq` tries Nova-3 first. A shorter list enables only its named providers. Unknown names, duplicates, missing credentials for an explicit route or a combined timeout over 28 seconds return 503 before any audio upload. Keep the existing `ASR_STATE` KV binding for Cohere or Deepgram.

For each provider, retain the existing single API key or supply a Worker **Secret** containing a JSON array of approved credentials. For example, set `DEEPGRAM_ASR_KEYS` to `["first-key","second-key"]` with your own values. The equivalent names are `COHERE_ASR_KEYS` and `GROQ_ASR_KEYS`. Each array replaces its single key for speech only. Groq chat continues using `GROQ_API_KEY`. Update the array to remove a retired key, then revoke it with the provider.

Use only credentials authorized for the same workload. Successive attempts rotate within each warm Worker isolate. A restart resets that cursor, so traffic can be uneven across locations. Rotation does not increase quota. A 429 advances to the next provider, and a provider cooldown covers all its keys. Authentication errors remain visible. Never use trial accounts to combine quotas.

### Deepgram dictation settings

For Taiwan Mandarin, keep the default `zh` mapping to `zh-TW`. To test [Mandarin/English code-switching](https://developers.deepgram.com/docs/nova-3-language-prompting), set `DEEPGRAM_ASR_LANGUAGE=multi`. This overrides the input language for Deepgram alone. Nova-3 receives separate `zh` and `en` hints. Its multilingual Mandarin output may use simplified characters. Remove the override to follow OpenWhispr again.

For [Keyterm Prompting](https://developers.deepgram.com/docs/keyterm), set `DEEPGRAM_ASR_KEYTERMS` to a short list like `OpenWhispr,Cloudflare Workers,GitHub,Cohere,Groq`. The gateway deduplicates terms, rejects weights and limits the list to 500 UTF-8 bytes. Use public vocabulary only. These terms travel in the Deepgram query string and can appear in URL logs. Client prompts are never copied to this list. Both options are off by default and can increase [Deepgram charges](https://deepgram.com/pricing).

### Private daily and monthly speech statistics

1. Create a dedicated empty Cloudflare D1 database and bind it to the Worker as `ASR_STATS`. Keep `ASR_STATE` for cooldowns. No manual migration is needed.
2. Deploy the updated Worker and dictate a sentence. The first write or report creates `asr_daily`. There is no historical backfill. Without D1, dictation still works and reports return 503.
3. Set `WORKER_URL` to the Worker origin without `/v1` and supply `ASR_GATEWAY_KEY` through your local environment. Request today's report or replace the example date to select a different day and its calendar month.

```sh
curl -fsS -H "Authorization: Bearer $ASR_GATEWAY_KEY" "$WORKER_URL/v1/asr/stats"
curl -fsS -H "Authorization: Bearer $ASR_GATEWAY_KEY" "$WORKER_URL/v1/asr/stats?date=2026-12-21"
```

The JSON arrays `daily` and `monthly` include only providers with recorded attempts. Buckets use the attempt start time in Asia/Taipei. One dictation can count toward multiple providers. Skipped routes and client cancellations are excluded.

| Field | Interpretation |
| --- | --- |
| `attempts`, `successes`, `rateLimited` | Completed attempts, valid transcripts, HTTP 429 responses |
| `successPercent` | Successful transcripts divided by attempts, in percent |
| `avgSuccessMs` | Mean latency through transcript parsing for successful attempts, null without successes |
| `avgAttemptMs` | Mean latency including errors and timeouts |
| `audioSeconds`, `timedClips` | Sum and count of successful responses with reported duration. Zero timed clips means duration is unknown. Groq requests verbose JSON when statistics are enabled. |

The Worker saves aggregate counters in one background D1 batch per dictation. Recent requests can take a moment to appear. Database failures log `[asr-stats] write_failed` and may leave gaps. D1 stores no audio, transcripts, prompts, keys or per-user identifiers. These figures exclude chat and direct Cloudflare Whisper calls and are not provider billing totals.

## Deploy in Cloudflare

1. In your [Cloudflare dashboard](https://dash.cloudflare.com/), open **Workers AI → Use REST API**. Find your **Account ID** and create a **Workers AI API token** with access to that account.
2. Open **Workers & Pages**, create a Worker (for example, **Start with Hello World**), choose **Edit Code**, and replace the example with [`worker.js`](./worker.js).
3. Click **Deploy**.
4. Open your Worker **Settings → Variables and Secrets → Add** and configure the variables below. Deploy the updated settings.
5. Visit `https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/health`. A successful deployment returns JSON containing `"ok": true` and a version number.

**Required Worker variable**

| Name | Type | Value |
| --- | --- | --- |
| `CF_ACCOUNT_ID` | Text | Your Cloudflare Account ID (32 hexadecimal characters) |

**Optional Worker secret**

| Name | Type | Value |
| --- | --- | --- |
| `GROQ_API_KEY` | Secret | Your Groq API key, used for text-cleanup fallback and auto-ASR |
| `ASR_GATEWAY_KEY` | Secret | Private client token for auto-asr; required only for auto-ASR |
| `DEEPGRAM_API_KEY` | Secret | Optional final ASR fallback, requires `ASR_STATE` |
| `COHERE_API_KEY` | Secret | Optional Cohere API key; enables Cohere when `ASR_STATE` KV is bound |

**Where to put the Cloudflare API token:** Enter it in your dictation application's **language-model API Key** field (or the ASR API Key field only when using the Cloudflare Whisper adapter). Use the separate ASR gateway key for `auto-asr`. The Worker forwards `Authorization: Bearer <your Cloudflare Workers AI token>` to Cloudflare. There is no server-side Cloudflare token binding to configure. Never put a real token in `worker.js`, GitHub, a README, or screenshots.

### Optional model, limit, and language settings

All settings below can be added under **Settings → Variables and Secrets** as **Text** variables. Omit a variable to keep the default. The values shown here are the defaults and are applied without any configuration.

| Variable | Default | Meaning |
| --- | --- | --- |
| `CHAT_MODEL` | `@cf/google/gemma-4-26b-a4b-it` | Preferred Cloudflare model; appears first in the picker; not a restriction |
| `CHAT_MODELS` | *(empty)* | Optional comma-separated additional model IDs shown if the Cloudflare catalog is unavailable |
| `GROQ_CHAT_MODEL` | `qwen/qwen3.8-27b` | Groq text fallback model |
| `GROQ_CHAT_URL` | `https://api.groq.com/openai/v1/chat/completions` | HTTPS Groq chat-completions endpoint |
| `HEDGE_ON_SLOW` | `false` | Set to `true` to start Groq if Cloudflare has not produced usable text by the hedge delay; non-streaming chat only |
| `HEDGE_DELAY_MS` | `15000` | Delay in milliseconds before starting the parallel Groq request |
| `GROQ_TIMEOUT_MS` | `12000` | Maximum time to wait for a hedge-initiated Groq response |
| `HEDGE_OVERALL_TIMEOUT_MS` | `27000` | Total time budget for the race, including the delay; must be ≤ 28000ms to stay under OpenWhispr's 30-second deadline |
| `ASR_MODEL` | `@cf/openai/whisper-large-v3-turbo` | Cloudflare audio transcription model |
| `ASR_ALIASES` | `whisper-1,whisper-large-v3-turbo,<ASR_MODEL>` | Comma-separated model names accepted by the ASR adapter; `<ASR_MODEL>` is replaced with the actual `ASR_MODEL` value |
| `MAX_CHAT_BYTES` | `65536` | Maximum JSON chat request size (bytes) |
| `MAX_AUDIO_BYTES` | `5242880` | Maximum uploaded audio file size (bytes) |
| `MAX_MULTIPART_BYTES` | `MAX_AUDIO_BYTES + 65536` | Maximum multipart request size (bytes), including form overhead |
| `DEFAULT_ASR_LANGUAGE` | `zh` | Default Whisper language; set to an empty string for automatic detection |
| `ASR_VOCAB_HINT` | `model, Qwen3, Qwen3-30B-A3B, Cloudflare, Workers AI, Handy, API, LLM, ASR, reasoning_effort, prompt, token, OpenRouter, Ollama` | Comma-separated context vocabulary provided as a Whisper prompt; set to an empty string to disable |

If you change `MAX_AUDIO_BYTES` but omit `MAX_MULTIPART_BYTES`, the multipart limit automatically follows your audio limit plus 65,536 bytes. Explicit multipart limits must be at least the audio limit. Numeric limits must be positive integers. Invalid settings return a configuration error (503) instead of silently reverting to a default.

`ASR_ALIASES` is a list of accepted incoming names, not the Cloudflare model ID itself. For example, `whisper-1,my-whisper` permits those two identifiers. Changing the actual ASR model does not require changing the client model name if you keep an alias.

## Configure OpenWhispr (Windows)

### 1. Speech recognition

In **Settings → AI Models → Speech-to-text → Dictation**, choose a cloud provider such as **Groq**, or configure a custom OpenAI-compatible provider:

```text
Endpoint URL : https://api.groq.com/openai/v1
API Key      : your Groq API key
Model        : whisper-large-v3
```

You can try `whisper-large-v3-turbo` if you want faster transcription. Your Groq transcription settings are independent of the Worker's optional `GROQ_API_KEY` fallback secret.

### 2. AI dictation cleanup

In **Settings → AI Models → Language Model → Dictation Cleanup**, enable text cleanup, select **Self Hosted / OpenAI-compatible**, and configure:

```text
Endpoint URL    : https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/v1
API Key         : your Cloudflare Workers AI API token
Model           : @cf/google/gemma-4-26b-a4b-it
Disable thinking: on (if offered)
```

With an API token that has Workers AI Read permission, the model picker requests Cloudflare's **live text-generation model catalog**; `CHAT_MODEL` is listed first. Without a token or catalog permission, it lists `CHAT_MODEL` and any IDs in `CHAT_MODELS`. Refresh the list and **explicitly select** the model you want; changing `CHAT_MODEL` does not overwrite a model already saved in OpenWhispr. Specify the base URL ending in `/v1` — **do not** append `/chat/completions`.

The Worker accepts other syntactically valid `@cf/author/model` IDs even when they are not shown in the picker. Cloudflare decides whether a given model works with Chat Completions; image, embeddings, transcription and other incompatible models cannot be used for text cleanup here. Gemma 4 and Qwen3.8 use their chat templates to disable thinking; **other models keep their own request parameters**. To show Qwen3.8 even when model-catalog fetching is denied, set `CHAT_MODELS=@cf/qwen/qwen3.8-27b`.

Gemma 4 and Qwen3.8 both use `chat_template_kwargs.enable_thinking: false` for dictation cleanup. Qwen3.8 retains its low-temperature compatibility settings; Gemma 4 preserves the client's decoding/output-token settings. All supported Cloudflare models keep the existing daily-quota-only Groq fallback. Optionally, enable a delayed non-streaming hedge to race Cloudflare against Groq without canceling Cloudflare when Groq starts.

### Model retirement and migration (November 20, 2026)

Cloudflare has [announced retirement of several models](https://developers.cloudflare.com/changelog/post/2026-11-05-planned-model-deprecations/), including `@cf/qwen/qwen3-30b-a3b-fp8`, with HTTP 410 / error 5028. Version 3.1.0 changes the default to Gemma 4 and removes the legacy Qwen3 prompt-switch behavior. Update any explicitly configured `CHAT_MODEL` or `CHAT_MODELS` values that reference retired models, refresh the app's picker, and explicitly select a supported model. A retired model produces a clear error, not a silent retry with a different model or a Groq failover.

Gemma 4 is the recommended starting point for frequent dictation; Qwen3.8 remains selectable for comparison. Check the [current Cloudflare pricing table](https://developers.cloudflare.com/workers-ai/platform/pricing/) and actual `usage.neurons` counters before choosing a model. Costs depend on input, output, caching and actual usage; no quality or cost guarantee is implied.

Handy and OpenLess can use the same `/v1` URL, model ID, and their own Cloudflare Workers AI tokens. Chat cleanup accepts JSON responses and streaming SSE; the optional Cloudflare ASR adapter accepts model `whisper-1` by default.

### 3. Cleanup prompt (optional)

OpenWhispr's **Prompt Studio** can customize text cleanup. For example:

```text
請以台灣繁體中文整理語音逐字稿，保留原本意思和語氣。
移除無意義的「嗯、呃、就是」和意外重複，修正標點與明顯口誤。
說話者改口時，以最後明確表達的內容為準。
保留 model、Qwen3、API、Cloudflare 等技術詞及原本大小寫。
只輸出整理後的文字，不要補充解釋。
```

## API endpoints

| Method / path | Purpose | Authorization |
| --- | --- | --- |
| `GET /health` | Service status, model IDs and version | None; does not expose tokens |
| `GET /v1/models` | OpenAI-compatible model list; `auto-asr` for ASR gateway key, otherwise Cloudflare text-generation catalog | Optional Bearer token; catalog listing requires Workers AI Read permission |
| `POST /v1/chat/completions` | Text cleanup (JSON or SSE) | Your Cloudflare Workers AI Bearer token |
| `GET /v1/asr/stats` | Provider statistics for the selected date and month | ASR gateway Bearer token |
| `POST /v1/audio/transcriptions` | Auto ASR gateway or Cloudflare Whisper adapter | Dedicated ASR gateway key for `auto-asr`; Cloudflare Workers AI token for Cloudflare aliases |

The model, chat and audio paths also accept requests without the `/v1` prefix for compatibility.

## Groq fallback

- **Primary:** any compatible Cloudflare `@cf/...` chat model selected by the client; `CHAT_MODEL` controls picker order. For non-streaming requests, the Worker retries the same model once if Cloudflare produces no usable final text.
- **Fallback:** the configured Groq `GROQ_CHAT_MODEL` only on HTTP **429** indicating the Cloudflare daily free quota has been exhausted (error **3036** or the equivalent quota message), and only when `GROQ_API_KEY` is configured.
- **No automatic fallback with default settings:** model retirement/not found (including HTTP 410/5028 or 404/model_not_found), HTTP 400/401/403, generic 429, capacity error **3040**, or unrelated upstream failures. An unconfigured fallback returns a clear quota error.

### Optional delayed race (slow Cloudflare response)

To enable the behavior for OpenWhispr, add `HEDGE_ON_SLOW=true` under the Worker's Text variables and keep a valid `GROQ_API_KEY` Worker Secret. The default `HEDGE_DELAY_MS=15000` means Cloudflare starts at once; if it has not **finished producing usable text** after 15 seconds, the Worker sends the original cleanup messages to Groq **without cancelling Cloudflare**. Whichever provider first returns a valid non-empty final response wins. The losing request is then aborted on a best-effort basis. You may adjust `HEDGE_DELAY_MS` explicitly to shorten or lengthen the delay, provided it remains below the overall timeout. If an older `HEDGE_DELAY_MS` environment variable is already set, update or remove it to use the new 15-second default.

`GROQ_TIMEOUT_MS=12000` limits the secondary request; if it fails, the Cloudflare request continues. `HEDGE_OVERALL_TIMEOUT_MS=27000` bounds the combined wait to finish before the OpenWhispr 30-second non-streaming timeout. This mode applies **only to non-streaming chat completions**, not speech recognition or SSE streaming. Without the Groq secret it logs `[llm-hedge] skipped_missing_groq_secret` and uses the original Cloudflare path. A prompt quota error still triggers the original Groq fallback immediately, while a model-not-found error returned before the hedge delay still fails clearly rather than silently switching providers.

Observability logs include `[llm-hedge] started`, `[llm-hedge] winner` with provider and elapsed time, and timeout warnings; `[cf-chat]` still records usage for completed JSON responses. Both providers may count tokens or generate charges when a hedge starts, **even if one result is discarded and its request is aborted**. Groq has separate rate limits. Default hedging is OFF to avoid unexpected costs; enable it only when you explicitly accept possible duplicate inference charges. No prompt text or API keys are logged.

Cloudflare and Groq offer different models and have separate quotas, pricing and privacy terms. A fallback request forwards the text and cleanup instructions to Groq; it does not send the original audio recording. Model availability and free limits can change.

## Privacy and security

- This is **not** a fully local speech recognition pipeline. Audio passes through the Worker when using `auto-asr`, and may reach all three configured providers during fallback. Cloudflare Workers AI receives transcribed text for cleanup.
- A request with a Cloudflare API token is sent over HTTPS to your Worker. The Worker forwards the same token to Cloudflare, which validates it. Anyone with a valid token for your configured account could consume that account's inference quota; do not share tokens publicly.
- The optional Groq fallback and delayed hedge use `GROQ_API_KEY` stored as a Worker **Secret**. Keep it out of source control.
- The Worker logs model routing (`[llm-route] selected_model`) and limited response-status/shape metadata (`[cf-chat]` records both `requested_model` and `upstream_model` when Cloudflare provides it); it does **not** log transcript text, request headers, API tokens or full model outputs. Cloudflare's platform logs may still contain network metadata.
- Revoke any API token that has been posted in a public forum, repository or shared screenshot.

## Tests

Use Node.js 22.13+ with built-in SQLite for local statistics scenarios. The original suite exercises existing gateway contracts. The focused ASR flow suite sends real multipart HTTP requests to a local gateway server and simulates third-party responses and KV state when test accounts are not configured.

```bash
node --check worker.js
node --test tests/ASRFlowTest.mjs
node --test test.mjs tests/ASRFlowTest.mjs
```

The live speech test is opt-in. Set `DICTATION_CLEANER_TEST_AUDIO` to a local WAV file containing spoken audio and set `DICTATION_CLEANER_TEST_GROQ_API_KEY` to exercise Groq with a test account. Additionally set `DICTATION_CLEANER_TEST_COHERE_API_KEY` to exercise Cohere with Groq as fallback. To test Deepgram separately, set the WAV path and `DICTATION_CLEANER_TEST_DEEPGRAM_API_KEY`. The fixture puts Groq in cooldown without sending it audio. These variables must be provided via the environment; never commit credentials. Without the required credentials and fixture, the corresponding live tests are reported as skipped. GitHub Actions runs the syntax check and both scenario suites.

## References

- [Cloudflare Workers AI REST API](https://developers.cloudflare.com/workers-ai/get-started/rest-api/)
- [Cloudflare Worker variables](https://developers.cloudflare.com/workers/configuration/environment-variables/)
- [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Groq API](https://console.groq.com/docs/overview)
- [OpenWhispr](https://github.com/OpenWhispr/openwhispr)
### Verify the selected model

After deployment, use OpenWhispr for one dictation and inspect Cloudflare Observability logs for `[llm-route] selected_model`. `provider: cloudflare` and the `model` field identify the submitted model; `[cf-chat]` reports `requested_model`, `upstream_model` (if returned), and `upstream_status`. On quota-only Groq failover, `[llm-route] cloudflare_daily_quota_exhausted` explicitly reports the different `fallback_model`. For streaming requests, the gateway passes SSE bytes through unchanged and observes model and usage metadata when present. A stream that ends early or omits usage may not provide all counters.

### Monitor daily inference usage

Inspect Cloudflare Observability logs for `[cf-chat]`. Each JSON inference attempt, including the same-model retry, logs `prompt_tokens`, `completion_tokens`, `total_tokens`, `cached_tokens`, and `neurons` from the actual upstream `usage` object. Completed SSE streams also log available usage counters without buffering the whole response; usage is not forced on unsupported providers. An unavailable counter is `null`, not zero. Groq does not report Cloudflare Neurons; its corresponding field will normally be null. These diagnostic logs add no inference requests and do not record transcript or prompt text. Use the Cloudflare dashboard for account-level totals. A retry is a separate inference attempt, so count its usage too.

The live model catalog uses Cloudflare [`GET /accounts/{account_id}/ai/models/search`](https://developers.cloudflare.com/api/resources/ai/subresources/models/methods/list/) with the caller's API token, requesting `task=text-generation`. Listing supports up to five pages of 100 entries; if the request fails, the Worker lists the configured model IDs instead.
