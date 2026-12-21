import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import gateway from '../worker.js';

const nativeFetch = globalThis.fetch;
const accountID = '0'.repeat(32);
const gatewayKey = 'test-asr-gateway-token';
const cloudflareKey = 'test-cloudflare-token';

class TestKV {
  constructor() {
    this.values = new Map();
  }

  async get(key) {
    return this.values.get(key) ?? null;
  }

  async put(key, value, options) {
    this.values.set(key, value);
    this.expirationTTL = options.expirationTtl;
  }
}

class ASRFlow {
  static createWAV() {
    const bytes = Buffer.alloc(3244);
    bytes.write('RIFF', 0);
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write('WAVEfmt ', 8);

    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(16000, 24);
    bytes.writeUInt32LE(32000, 28);
    bytes.writeUInt16LE(2, 32);
    bytes.writeUInt16LE(16, 34);

    bytes.write('data', 36);
    bytes.writeUInt32LE(bytes.length - 44, 40);
    return bytes;
  }

  constructor(t, env = {}) {
    this.calls = [];
    this.env = {
      CF_ACCOUNT_ID: accountID,
      ASR_GATEWAY_KEY: gatewayKey,
      GROQ_API_KEY: 'test-groq-key',
      ...env,
    };
    this.server = createServer(async (incoming, outgoing) => {
      try {
        const chunks = [];
        for await (const chunk of incoming) {
          chunks.push(chunk);
        }

        const request = new Request(this.url + incoming.url, {
          method: incoming.method,
          headers: incoming.headers,
          body: incoming.method === 'GET' ? undefined : Buffer.concat(chunks),
        });
        const pending = [];
        const response = await gateway.fetch(request, this.env, { waitUntil: task => pending.push(task) });
        await Promise.all(pending);

        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        outgoing.end(Buffer.from(await response.arrayBuffer()));
      } catch (error) {
        console.error(error);
        outgoing.writeHead(500);
        outgoing.end();
      }
    });
    t.after(async () => {
      globalThis.fetch = nativeFetch;
      this.server.closeAllConnections();
      await new Promise(resolve => this.server.close(resolve));
    });
  }

  async start() {
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    this.url = 'http://127.0.0.1:' + this.server.address().port;
  }

  simulateUpstream(handler) {
    globalThis.fetch = async (url, options) => {
      const endpoint = new URL(url);
      this.calls.push(endpoint.hostname);
      return handler(endpoint.hostname, options, endpoint);
    };
  }

  async transcribe({ token = gatewayKey, format = 'json', filename = 'dictation.wav',
    audio = ASRFlow.createWAV(), language = 'zh', model = 'auto-asr' } = {}) {
    const form = new FormData();
    form.set('model', model);
    form.set('language', language);
    form.set('prompt', 'Cloudflare, API');
    form.set('response_format', format);
    form.set('file', new Blob([audio]), filename);

    return nativeFetch(this.url + '/v1/audio/transcriptions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
      body: form,
    });
  }

  async stats(date = '', token = gatewayKey) {
    return nativeFetch(this.url + '/v1/asr/stats?date=' + date, {
      headers: { authorization: 'Bearer ' + token },
    });
  }

  async clean(text, token = cloudflareKey) {
    return nativeFetch(this.url + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: '@cf/google/gemma-4-26b-a4b-it',
        messages: [{ role: 'user', content: text }],
      }),
    });
  }

  async verifyTranscript(response, provider, expectedText) {
    assert.equal(response.status, 200, 'Dictation should succeed');
    assert.equal(response.headers.get('x-asr-provider'), provider, 'Expected ASR provider');

    const result = await response.json();
    assert.equal(result.text, expectedText, 'Transcript should reach the client');
    return result.text;
  }
}

test('Groq-only rollout transcribes audio, then sends only text to the existing cleanup endpoint', async t => {
  const flow = new ASRFlow(t);
  await flow.start();
  flow.simulateUpstream(async (host, options) => {
    if (host === 'api.groq.com') {
      assert.equal(options.headers.authorization, 'Bearer test-groq-key', 'Use the server-side ASR secret');
      assert.equal(options.body.get('model'), 'whisper-large-v3', 'Use Groq Whisper');
      assert.match(options.body.get('prompt'), /Cloudflare, API/, 'Preserve vocabulary hints');
      assert.deepEqual(Buffer.from(await options.body.get('file').arrayBuffer()), ASRFlow.createWAV(), 'Preserve audio bytes');
      return Response.json({ text: '我想測試 API' });
    }

    assert.equal(host, 'api.cloudflare.com', 'Cleanup should still use Cloudflare');
    assert.equal(options.headers.authorization, 'Bearer ' + cloudflareKey, 'Preserve existing LLM authentication');
    assert.equal(JSON.parse(options.body).messages[0].content, '我想測試 API', 'Only transcript reaches LLM');
    return Response.json({ choices: [{ message: { role: 'assistant', content: '我想測試 API。' }, finish_reason: 'stop' }] });
  });

  const transcript = await flow.verifyTranscript(await flow.transcribe(), 'groq', '我想測試 API');

  const cleaned = await flow.clean(transcript);
  assert.equal(cleaned.status, 200, 'Cleanup should succeed');
  assert.equal((await cleaned.json()).choices[0].message.content, '我想測試 API。', 'User receives cleaned dictation');
  assert.deepEqual(flow.calls, ['api.groq.com', 'api.cloudflare.com'], 'No extra provider requests');
});

test('Cohere succeeds, then rate limiting switches to Groq until cooldown expires', async t => {
  const flow = new ASRFlow(t, { COHERE_API_KEY: 'test-cohere-key', ASR_STATE: new TestKV() });
  await flow.start();
  let cohereCalls = 0;
  flow.simulateUpstream(async (host, options) => {
    if (host === 'api.cohere.com') {
      assert.equal(options.headers.authorization, 'Bearer test-cohere-key', 'Use Cohere secret');
      assert.equal(options.body.get('model'), 'cohere-transcribe-2.0', 'Use Transcribe 2');
      assert.equal(options.body.get('language'), 'zh', 'Send language');
      assert.equal(options.body.has('prompt'), false, 'Do not send unsupported prompt');
      assert.equal([...options.body.keys()].at(-1), 'file', 'Audio must be the last form field');
      cohereCalls++;
      if (cohereCalls === 2) {
        return Response.json({ message: 'rate limited' }, { status: 429, headers: { 'retry-after': '1' } });
      }

      return Response.json({ text: 'Cohere transcript' });
    }

    assert.equal(host, 'api.groq.com', 'Use Groq for fallback');
    return Response.json({ text: 'Groq transcript' });
  });

  await flow.verifyTranscript(await flow.transcribe(), 'cohere', 'Cohere transcript');

  await flow.verifyTranscript(await flow.transcribe(), 'groq', 'Groq transcript');
  await flow.verifyTranscript(await flow.transcribe(), 'groq', 'Groq transcript');
  assert.deepEqual(flow.calls, ['api.cohere.com', 'api.cohere.com', 'api.groq.com', 'api.groq.com'], 'Do not retry Cohere during cooldown');

  await delay(1100);
  await flow.verifyTranscript(await flow.transcribe(), 'cohere', 'Cohere transcript');
  assert.equal(cohereCalls, 3, 'Recover automatically after cooldown');
});

test('exhausted Cohere quota without Retry-After persists the default cooldown across dictations', async t => {
  const state = new TestKV();
  const flow = new ASRFlow(t, { COHERE_API_KEY: 'test-cohere-key', ASR_STATE: state });
  await flow.start();
  flow.simulateUpstream(host => {
    if (host === 'api.cohere.com') {
      return Response.json({ message: 'quota exceeded' }, { status: 429 });
    }

    return Response.json({ text: 'Groq transcript' });
  });

  await flow.verifyTranscript(await flow.transcribe(), 'groq', 'Groq transcript');
  await flow.verifyTranscript(await flow.transcribe(), 'groq', 'Groq transcript');
  assert.deepEqual(flow.calls, ['api.cohere.com', 'api.groq.com', 'api.groq.com'], 'Avoid repeated quota requests');
  assert.equal(state.expirationTTL, 3600, 'Persist the default one-hour cooldown');
});

test('untrusted clients cannot spend server-side ASR keys and authenticated model discovery stays private', async t => {
  const flow = new ASRFlow(t);
  await flow.start();
  flow.simulateUpstream(() => {
    assert.fail('Unauthorized request must not reach an upstream');
  });

  const rejected = await flow.transcribe({ token: 'incorrect' });
  assert.equal(rejected.status, 401, 'Reject arbitrary Bearer token');

  const wrongModel = await flow.transcribe({ model: 'whisper-1' });
  assert.equal(wrongModel.status, 401, 'Do not forward the dedicated ASR key to Cloudflare Whisper');
  const wrongRoute = await flow.clean('dictation', gatewayKey);
  assert.equal(wrongRoute.status, 401, 'Do not forward the dedicated ASR key to Cloudflare chat');

  const models = await nativeFetch(flow.url + '/v1/models', {
    headers: { authorization: 'Bearer ' + gatewayKey },
  });
  assert.equal(models.status, 200, 'ASR model discovery should work');
  assert.deepEqual((await models.json()).data.map(item => item.id), ['auto-asr'], 'Expose the virtual model without forwarding the ASR key');
  assert.deepEqual(flow.calls, [], 'No provider traffic');
});

test('WebM bypasses Cohere and Groq returns requested plain text', async t => {
  const flow = new ASRFlow(t, { COHERE_API_KEY: 'test-cohere-key', ASR_STATE: new TestKV() });
  await flow.start();
  flow.simulateUpstream((host, options) => {
    assert.equal(host, 'api.groq.com', 'Cohere does not accept WebM');
    assert.equal(options.body.get('file').name, 'dictation.webm', 'Do not rename or transcode the upload');
    return Response.json({ text: 'WebM transcript' });
  });

  const response = await flow.transcribe({ filename: 'dictation.webm', format: 'text' });
  assert.equal(response.status, 200, 'Groq should process WebM');
  assert.equal(await response.text(), 'WebM transcript', 'Preserve OpenAI plain text response');
  assert.deepEqual(flow.calls, ['api.groq.com'], 'Avoid an unnecessary failed request');
});

test('Cohere client errors surface without hiding bad requests behind fallback', async t => {
  const flow = new ASRFlow(t, { COHERE_API_KEY: 'test-cohere-key', ASR_STATE: new TestKV() });
  await flow.start();
  flow.simulateUpstream(() => Response.json({ message: 'invalid audio' }, { status: 400 }));

  const response = await flow.transcribe();
  assert.equal(response.status, 400, 'Surface invalid request');
  assert.deepEqual(flow.calls, ['api.cohere.com'], 'No fallback for invalid input');
});

test('Cohere timeout falls back once and the next dictation goes straight to Groq', async t => {
  const flow = new ASRFlow(t, { COHERE_API_KEY: 'test-cohere-key', ASR_STATE: new TestKV(), COHERE_ASR_TIMEOUT_MS: '30' });
  await flow.start();
  flow.simulateUpstream(async (host, options) => {
    if (host === 'api.cohere.com') {
      await delay(5000, undefined, { signal: options.signal });
      assert.fail('Cohere should have timed out');
    }

    return Response.json({ text: 'Recovered transcript' });
  });

  await flow.verifyTranscript(await flow.transcribe(), 'groq', 'Recovered transcript');
  await flow.verifyTranscript(await flow.transcribe(), 'groq', 'Recovered transcript');
  assert.deepEqual(flow.calls, ['api.cohere.com', 'api.groq.com', 'api.groq.com'], 'Do not repeatedly wait for a failing provider');
});

test('both providers failing returns an error rather than a fake transcript', async t => {
  const flow = new ASRFlow(t, { COHERE_API_KEY: 'test-cohere-key', ASR_STATE: new TestKV() });
  await flow.start();
  flow.simulateUpstream(() => Response.json({ message: 'unavailable' }, { status: 503 }));

  const response = await flow.transcribe();
  assert.equal(response.status, 503, 'Return the final provider error');
  assert.ok((await response.json()).error, 'Error must be visible to the client');
  assert.deepEqual(flow.calls, ['api.cohere.com', 'api.groq.com'], 'Only one fallback attempt');
});

class DeepgramFlow extends ASRFlow {
  constructor(t, env = {}) {
    super(t, {
      ASR_STATE: new TestKV(),
      COHERE_API_KEY: 'test-cohere-key',
      DEEPGRAM_API_KEY: 'test-deepgram-key',
      ...env,
    });
  }

  simulateDualLimit(respond) {
    this.simulateUpstream((host, options, url) => {
      if (host === 'api.deepgram.com') {
        return respond(options, url);
      }

      return Response.json({}, { status: 429, headers: { 'retry-after': host === 'api.groq.com' ? '60' : '3600' } });
    });
  }
}

test('dictation survives both quotas and returns to Groq before Cohere recovers', async t => {
  const flow = new DeepgramFlow(t);
  await flow.start();
  flow.simulateDualLimit(async (options, url) => {
    assert.equal(url.pathname, '/v1/listen');
    assert.equal(url.searchParams.get('model'), 'nova-3');
    assert.equal(url.searchParams.get('language'), 'zh-TW');
    assert.equal(url.searchParams.has('prompt'), false);
    assert.equal(url.searchParams.has('keyterm'), false);
    assert.equal(url.searchParams.has('language_hint'), false);
    assert.equal(options.headers.authorization, 'Token test-deepgram-key');
    assert.deepEqual(Buffer.from(await options.body.arrayBuffer()), ASRFlow.createWAV());

    return Response.json({ results: { channels: [{ alternatives: [{ transcript: '語音測試' }] }] } });
  });

  const first = await flow.transcribe();
  await flow.verifyTranscript(first, 'deepgram', '語音測試');
  assert.equal(first.headers.get('x-asr-model'), 'nova-3');

  const second = await flow.transcribe({ format: 'text' });
  assert.equal(second.status, 200);
  assert.equal(await second.text(), '語音測試');
  assert.deepEqual(flow.calls, ['api.cohere.com', 'api.groq.com', 'api.deepgram.com', 'api.deepgram.com']);

  flow.env.ASR_STATE.values.set('groq-asr-retry-until', String(Date.now() - 1));
  flow.simulateUpstream(() => Response.json({ text: '恢復' }));
  await flow.verifyTranscript(await flow.transcribe(), 'groq', '恢復');
  assert.equal(flow.calls.at(-1), 'api.groq.com');
});

test('all providers rate limited return 429 without repeating requests during cooldown', async t => {
  const flow = new DeepgramFlow(t);
  await flow.start();
  flow.simulateDualLimit(() => Response.json({}, { status: 429 }));

  assert.equal((await flow.transcribe()).status, 429);
  const retry = await flow.transcribe();
  assert.equal(retry.status, 429);
  assert.ok((await retry.json()).error);
  assert.deepEqual(flow.calls, ['api.cohere.com', 'api.groq.com', 'api.deepgram.com']);
});

test('unusable Deepgram results fail visibly during automatic language detection', async t => {
  const flow = new DeepgramFlow(t, { COHERE_API_KEY: '' });
  await flow.start();
  let query;
  flow.simulateDualLimit((options, url) => {
    query = url.searchParams;
    return Response.json({ results: { channels: [] } });
  });

  const response = await flow.transcribe({ language: 'auto' });
  assert.equal(response.status, 502);
  assert.match((await response.json()).error.message, /deepgram/);
  assert.equal(query.get('detect_language'), 'true');
  assert.equal(query.has('language'), false);
});

test('bad Groq credentials stop the request before audio reaches Deepgram', async t => {
  const flow = new DeepgramFlow(t);
  await flow.start();
  flow.simulateUpstream(() => Response.json({}, { status: 401 }));

  const response = await flow.transcribe({ filename: 'dictation.webm' });
  assert.equal(response.status, 502);
  assert.match((await response.json()).error.message, /groq ASR returned HTTP 401/);
  assert.deepEqual(flow.calls, ['api.groq.com']);
});

test('Deepgram requires cooldown storage and a combined timeout within the client budget', async t => {
  const flow = new DeepgramFlow(t, { ASR_STATE: undefined });
  await flow.start();
  flow.simulateUpstream(() => Response.json({ text: 'unexpected' }));

  const missingStorage = await flow.transcribe();
  assert.equal(missingStorage.status, 503);
  assert.match((await missingStorage.json()).error.message, /ASR_STATE/);

  flow.env.ASR_STATE = new TestKV();
  flow.env.DEEPGRAM_ASR_TIMEOUT_MS = '12000';
  const excessiveBudget = await flow.transcribe();
  assert.equal(excessiveBudget.status, 503);
  assert.match((await excessiveBudget.json()).error.message, /28000/);
  assert.deepEqual(flow.calls, []);
});

class UsageDatabase {
  constructor(t) {
    this.db = new DatabaseSync(':memory:');
    t.after(() => this.db.close());
  }

  prepare(sql) {
    return { sql, bind: (...args) => ({ sql, args }) };
  }

  async batch(statements) {
    return statements.map(({ sql, args = [] }) => ({
      results: this.db.prepare(sql).all(...args),
    }));
  }
}

test('bilingual dictation selects Deepgram first, then falls back in configured order', async t => {
  const flow = new DeepgramFlow(t, {
    ASR_PROVIDER_ORDER: 'deepgram,groq,cohere',
    DEEPGRAM_ASR_LANGUAGE: 'multi',
    DEEPGRAM_ASR_KEYTERMS: 'OpenWhispr, Cloudflare Workers, OpenWhispr',
  });
  await flow.start();
  let query;

  flow.simulateUpstream((host, options, url) => {
    if (host === 'api.deepgram.com') {
      query = url.searchParams;
      return Response.json({}, { status: 503 });
    }

    return Response.json({ text: '完成' });
  });

  await flow.verifyTranscript(await flow.transcribe(), 'groq', '完成');
  assert.deepEqual(flow.calls, ['api.deepgram.com', 'api.groq.com']);
  assert.equal(query.get('language'), 'multi');
  assert.deepEqual(query.getAll('language_hint'), ['zh', 'en']);
  assert.deepEqual(query.getAll('keyterm'), ['OpenWhispr', 'Cloudflare Workers']);
  assert.equal(query.has('detect_language'), false);
});

test('approved credentials rotate across dictations but a quota error skips the whole provider', async t => {
  const flow = new DeepgramFlow(t, { COHERE_ASR_KEYS: '["alpha","beta"]' });
  await flow.start();
  const credentials = [];

  flow.simulateUpstream((host, options) => {
    if (host === 'api.cohere.com') {
      credentials.push(options.headers.authorization);
      if (credentials.length === 3) {
        return Response.json({}, { status: 429 });
      }
    }

    return Response.json({ text: '測試' });
  });

  for (const provider of ['cohere', 'cohere', 'groq', 'groq']) {
    await flow.verifyTranscript(await flow.transcribe(), provider, '測試');
  }

  assert.deepEqual(credentials, ['Bearer alpha', 'Bearer beta', 'Bearer alpha']);
  assert.deepEqual(flow.calls.slice(3), ['api.groq.com', 'api.groq.com']);
});

test('unsafe configuration never sends audio or exposes credential values', async t => {
  const flow = new DeepgramFlow(t);
  await flow.start();
  flow.simulateUpstream(() => Response.json({ text: 'unexpected' }));

  for (const [name, value] of Object.entries({
    ASR_PROVIDER_ORDER: 'deepgram,groq,groq',
    GROQ_ASR_KEYS: '["secret","secret"]',
    COHERE_ASR_KEYS: 'secret',
    DEEPGRAM_ASR_KEYS: '[]',
    DEEPGRAM_ASR_KEYTERMS: 'secret:5',
  })) {
    flow.env[name] = value;
    const response = await flow.transcribe();
    assert.equal(response.status, 503, name);
    assert.doesNotMatch(await response.text(), /secret/);
    delete flow.env[name];
  }

  assert.deepEqual(flow.calls, []);
});

test('private daily and monthly usage includes fallback attempts, latency and concurrent dictations', async t => {
  const flow = new DeepgramFlow(t, { ASR_STATS: new UsageDatabase(t) });
  await flow.start();

  assert.equal((await flow.stats('', cloudflareKey)).status, 401);
  assert.equal((await flow.stats('2026-02-30')).status, 400);

  flow.simulateDualLimit(async () => {
    await delay(10);
    return Response.json({
      metadata: { duration: 1.25 },
      results: { channels: [{ alternatives: [{ transcript: 'private text' }] }] },
    });
  });
  await flow.verifyTranscript(await flow.transcribe(), 'deepgram', 'private text');
  await Promise.all(Array.from({ length: 3 }, async () => {
    await flow.verifyTranscript(await flow.transcribe(), 'deepgram', 'private text');
  }));

  const report = await flow.stats();
  assert.equal(report.status, 200);
  assert.equal(report.headers.get('cache-control'), 'no-store');

  const data = await report.json();
  assert.doesNotMatch(JSON.stringify(data), /private text|test-deepgram-key|Cloudflare/);

  for (const rows of [data.daily, data.monthly]) {
    const providers = Object.fromEntries(rows.map(row => [row.provider, row]));
    assert.equal(providers.cohere.rateLimited, 1);
    assert.equal(providers.groq.successPercent, 0);
    assert.equal(providers.groq.avgSuccessMs, null);
    assert.equal(providers.deepgram.attempts, 4);
    assert.equal(providers.deepgram.successPercent, 100);
    assert.equal(providers.deepgram.audioSeconds, 5);
    assert.ok(providers.deepgram.avgSuccessMs >= 8);
  }

  assert.deepEqual((await (await flow.stats('2020-01-01')).json()).monthly, []);
});

test('a failed stats write leaves dictation usable and reports unavailable data', async t => {
  const flow = new ASRFlow(t, { ASR_STATS: new UsageDatabase(t) });
  await flow.start();
  flow.env.ASR_STATS.batch = async () => { throw new Error('offline'); };
  flow.simulateUpstream(() => Response.json({ text: '可用' }));

  await flow.verifyTranscript(await flow.transcribe(), 'groq', '可用');
  assert.equal((await flow.stats()).status, 503);
});

test('Taipei midnight splits days and months and monthly rates weight every attempt', async t => {
  const flow = new ASRFlow(t, { ASR_STATS: new UsageDatabase(t) });
  await flow.start();

  let now = Date.parse('2026-01-31T15:59:59Z');
  t.mock.method(Date, 'now', () => now);
  let status = 200;
  flow.simulateUpstream((host, options) => {
    assert.equal(options.body.get('response_format'), 'verbose_json');
    return Response.json({ text: 'OK', duration: 2.5 }, { status });
  });

  await flow.verifyTranscript(await flow.transcribe(), 'groq', 'OK');

  now += 1000;
  status = 429;
  assert.equal((await flow.transcribe()).status, 429);

  now += 86400000;
  status = 200;
  await flow.verifyTranscript(await flow.transcribe(), 'groq', 'OK');
  await flow.verifyTranscript(await flow.transcribe(), 'groq', 'OK');

  const current = await (await flow.stats()).json();
  assert.equal(current.date, '2026-02-02');
  assert.equal(current.daily[0].attempts, 2);
  assert.equal(current.monthly[0].attempts, 3);
  assert.equal(current.monthly[0].successPercent, 66.67);
  assert.equal(current.monthly[0].audioSeconds, 5);
  assert.equal(current.monthly[0].timedClips, 2);

  const previous = await (await flow.stats('2026-01-31')).json();
  assert.equal(previous.monthly[0].attempts, 1);
  assert.equal(previous.monthly[0].rateLimited, 0);
});

test('only configured routes can receive audio and unsupported formats cause no upload', async t => {
  const flow = new DeepgramFlow(t, { ASR_PROVIDER_ORDER: 'cohere' });
  await flow.start();
  flow.simulateUpstream(() => Response.json({ text: 'OK' }));

  const webm = await flow.transcribe({ filename: 'dictation.webm' });
  assert.equal(webm.status, 415);
  assert.deepEqual(flow.calls, []);

  await flow.verifyTranscript(await flow.transcribe(), 'cohere', 'OK');
  assert.deepEqual(flow.calls, ['api.cohere.com']);
});

const liveAudio = process.env.DICTATION_CLEANER_TEST_AUDIO;
const liveGroq = process.env.DICTATION_CLEANER_TEST_GROQ_API_KEY;
const liveCohere = process.env.DICTATION_CLEANER_TEST_COHERE_API_KEY;
const liveDeepgram = process.env.DICTATION_CLEANER_TEST_DEEPGRAM_API_KEY;
const liveState = new TestKV();
liveState.values.set('groq-asr-retry-until', String(Date.now() + 600000));

const liveProviders = [
  { name: 'deepgram', enabled: liveAudio && liveDeepgram,
    env: { DEEPGRAM_API_KEY: liveDeepgram, ASR_STATE: liveState } },
  { name: 'groq', enabled: liveAudio && liveGroq, env: { GROQ_API_KEY: liveGroq } },
  { name: 'cohere', enabled: liveAudio && liveGroq && liveCohere,
    env: { GROQ_API_KEY: liveGroq, COHERE_API_KEY: liveCohere, ASR_STATE: new TestKV() } },
];

for (const provider of liveProviders) {
  test('live speech sample reaches real ' + provider.name + ' test account', {
    skip: !provider.enabled,
  }, async t => {
    const flow = new ASRFlow(t, provider.env);
    await flow.start();
    const audio = await readFile(liveAudio);

    const response = await flow.transcribe({ audio });
    assert.equal(response.status, 200, 'Live provider should transcribe');
    assert.equal(response.headers.get('x-asr-provider'), provider.name, 'The intended provider must succeed');
    assert.ok((await response.json()).text.trim(), 'Real spoken audio should produce a nonempty transcript');
  });
}
