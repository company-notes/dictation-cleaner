# Repository instructions

Keep `worker.js` a self-contained ES module that can be pasted into the Cloudflare dashboard. Keep ASR provider transport, cooldown state, and routing responsibilities separate from the existing LLM pipeline. Never log speech, prompts, authorization headers, or secrets.

Run the focused HTTP dictation scenarios before the full suite:

```sh
node --test tests/ASRFlowTest.mjs
node --check worker.js
node --test test.mjs tests/ASRFlowTest.mjs
```

Node.js 22+ is required. Use real provider test accounts when configured: see the README's Tests section for `DICTATION_CLEANER_TEST_AUDIO`, `DICTATION_CLEANER_TEST_GROQ_API_KEY`, and `DICTATION_CLEANER_TEST_COHERE_API_KEY`. Without them, external-provider scenarios use simulated third-party responses and real-provider tests are explicitly skipped. Do not commit keys or audio containing private information.

Use scenario-based tests, share fixtures and flow helpers, and rerun tests after refactoring or formatting.
