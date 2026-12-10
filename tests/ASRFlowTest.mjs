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
        const response = await gateway.fetch(request, this.env);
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
      const host = new URL(url).hostname;
      this.calls.push(host);
      return handler(host, options);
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

const liveAudio = process.env.DICTATION_CLEANER_TEST_AUDIO;
const liveGroq = process.env.DICTATION_CLEANER_TEST_GROQ_API_KEY;
const liveCohere = process.env.DICTATION_CLEANER_TEST_COHERE_API_KEY;

const liveProviders = [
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
