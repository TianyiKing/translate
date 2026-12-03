const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const flush = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));

function createClock() {
    let now = 0;
    let nextId = 0;
    const timers = new Map();
    const add = (fn, delay, repeat) => {
        const id = ++nextId;
        timers.set(id, { fn, at: now + delay, delay, repeat });
        return id;
    };
    return {
        timers,
        setTimeout: (fn, delay) => add(fn, delay, false),
        setInterval: (fn, delay) => add(fn, delay, true),
        clearTimeout: id => timers.delete(id),
        clearInterval: id => timers.delete(id),
        async tick(ms) {
            const end = now + ms;
            while (true) {
                const next = [...timers].filter(([, timer]) => timer.at <= end)
                    .sort((a, b) => a[1].at - b[1].at)[0];
                if (!next) break;
                const [id, timer] = next;
                now = timer.at;
                if (timer.repeat) timer.at += timer.delay;
                else timers.delete(id);
                timer.fn();
                await flush();
            }
            now = end;
            await flush();
        }
    };
}

function load(file = 'background.js', settings = {}) {
    const clock = createClock();
    const store = { ...settings };
    const listeners = {};
    const pending = [];
    let keepalives = 0;
    const chrome = {
        runtime: {
            onInstalled: { addListener: fn => { listeners.install = fn; } },
            onMessage: { addListener: fn => { listeners.message = fn; } },
            getPlatformInfo: async () => { keepalives++; },
            getURL: path => `chrome-extension://test/${path}`,
            getContexts: async () => [{}],
            sendMessage: request => new Promise((resolve, reject) => pending.push({ request, resolve, reject }))
        },
        storage: {
            local: {
                get: (keys, callback) => {
                    const value = Object.fromEntries(keys.filter(key => key in store)
                        .map(key => [key, store[key]]));
                    if (callback) queueMicrotask(() => callback(value));
                    else return Promise.resolve(value);
                },
                set: async values => { Object.assign(store, values); },
                remove: async keys => { for (const key of keys) delete store[key]; }
            },
            onChanged: { addListener() {} }
        }
    };
    const nodes = [];
    const document = {
        addEventListener() {},
        createElement() {
            const node = {
                style: {}, textContent: '', isConnected: false,
                getBoundingClientRect: () => ({ width: 180, height: 40 }),
                remove() { this.isConnected = false; }
            };
            nodes.push(node);
            return node;
        },
        body: { appendChild(node) { node.isConnected = true; } }
    };
    const context = vm.createContext({
        chrome, ...clock, AbortController, document,
        window: { innerWidth: 1000, innerHeight: 800 },
        console: { log() {}, error() {} },
        fetch: async () => { throw new Error('Unexpected fetch'); }
    });
    const run = name => vm.runInContext(readFileSync(join(__dirname, '..', name), 'utf8'), context);
    context.importScripts = run;
    if (file !== 'background.js') run('translator.js');
    run(file);
    return {
        context, chrome, clock, store, listeners, pending, nodes,
        keepalives: () => keepalives,
        async send(request) {
            return await new Promise(resolve => {
                assert.equal(listeners.message(request, {}, resolve), true);
            });
        }
    };
}

const response = value => ({ ok: true, json: async () => value });
const waitForAbort = signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

test('settings default to the shared loopback port and validate stored values', () => {
    const { context } = load();
    const defaults = { port: 12345, timeoutSeconds: 32, ttsProvider: 'google', voice: 'af_heart' };
    for (const value of [undefined, null, '', true, [], 0, -1, 1.5, 'bad', Infinity, 999999]) {
        assert.deepEqual(plain(context.getMlxSettings({
            mlxGatewayPort: value, translationTimeoutSeconds: value, localTtsVoice: 'unknown'
        })), defaults);
    }
    for (const [port, timeoutSeconds] of [[1, 1], [65535, 120], [9000, 45]]) {
        assert.deepEqual(plain(context.getMlxSettings({
            mlxGatewayPort: String(port), translationTimeoutSeconds: String(timeoutSeconds)
        })), { ...defaults, port, timeoutSeconds });
    }
});

test('upgrade removes obsolete endpoints and credentials, preserving TTS, UI state and timeout', async () => {
    for (const ttsProvider of ['google', 'baidu', 'local', undefined]) {
        const env = load('background.js', {
            provider: 'local', useBaidu: true, baiduAppId: 'fixture', baiduSecret: 'fixture',
            localModelPort: 8099, localModelName: 'old', hyMt2Port: 8096, hyMt2TimeoutSeconds: 48,
            localTtsUrl: 'http://localhost:8098/v1/audio/speech', ttsProvider,
            localTtsVoice: 'bf_emma', floatingMode: true, lastInput: 'saved'
        });
        await env.listeners.install();
        await env.listeners.install();
        assert.deepEqual(env.store, {
            ttsProvider: ttsProvider === 'local' ? 'local' : 'google', localTtsVoice: 'bf_emma',
            translationTimeoutSeconds: 48, floatingMode: true, lastInput: 'saved'
        });
    }
    const env = load('background.js', { mlxGatewayPort: 9001, translationTimeoutSeconds: 10, hyMt2TimeoutSeconds: 60 });
    await env.listeners.install();
    assert.equal(env.store.mlxGatewayPort, 9001);
    assert.equal(env.store.translationTimeoutSeconds, 10);
});

test('migrates the old default port once and preserves explicitly configured gateway ports', async () => {
    for (const [settings, port] of [
        [{ mlxServePort: '11234' }, 12345],
        [{ mlxServePort: 9001 }, 9001],
        [{ mlxServePort: 'invalid' }, 12345],
        [{ mlxGatewayPort: 11234, mlxServePort: 9001 }, 11234]
    ]) {
        const env = load('background.js', settings);
        assert.equal(env.context.getMlxSettings(env.store).port, port);
        await env.listeners.install();
        await env.listeners.install();
        assert.equal(env.store.mlxGatewayPort, port);
        assert.equal(env.store.mlxServePort, undefined);
    }
});

test('all current and legacy senders route exclusively to Hy-MT3', async () => {
    const env = load('background.js', { mlxGatewayPort: 9001, provider: 'baidu' });
    let calls = 0;
    env.context.fetch = async (url, options) => {
        calls++;
        assert.equal(url, 'http://127.0.0.1:9001/v1/chat/completions');
        assert.equal(options.method, 'POST');
        assert.equal(options.headers['Content-Type'], 'application/json');
        assert.deepEqual(JSON.parse(options.body), {
            model: 'Hy-MT3-30B-A3B-MLX-BF16',
            messages: [{ role: 'user', content: '将以下文本翻译为简体中文，注意只需要输出翻译后的结果，不要额外解释：\n\nHello\nworld' }],
            stream: false, temperature: 0, max_tokens: 4096
        });
        return response({ choices: [{ finish_reason: 'stop', message: { content: '  你好，世界。\n' } }] });
    };
    for (const provider of ['baidu', 'google', 'local', 'hy_mt2', undefined]) {
        assert.equal((await env.send({ action: 'TRANSLATE_TEXT', text: 'Hello\nworld', provider })).translation, '你好，世界。');
    }
    assert.equal(calls, 5);
    assert.equal(env.clock.timers.size, 0);
});

test('interactive English words request dictionary entries, while phrases and page segments request translations', async () => {
    const env = load();
    let prompt;
    env.context.fetch = async (url, options) => {
        prompt = JSON.parse(options.body).messages[0].content;
        return response({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] });
    };
    for (const [text, mode, lookup] of [
        [' bank ', 'auto', true], ['I', 'auto', true], ['a', 'auto', true], ['well-known', 'auto', true],
        ["don't", 'auto', true], ['don’t', 'auto', true], ['café', 'auto', true],
        ['river bank', 'auto', false], ['Stop!', 'auto', false], ['10.5', 'auto', false],
        ['苹果', 'auto', false], ['bank', 'page', false]
    ]) {
        await env.send({ action: 'TRANSLATE_TEXT', text, mode });
        assert.equal(prompt.includes('英汉词典'), lookup, text);
        assert.ok(prompt.endsWith('\n\n' + text));
    }
});

test('failed, malformed, wrong-model and truncated responses do not return successful translations', async t => {
    const cases = [
        ['connection', async () => { throw new TypeError('offline'); }, 'ERROR:MLX_CONNREFUSED'],
        ['HTTP', async () => ({ ok: false, status: 500 }), 'ERROR:FAILED'],
        ['JSON', async () => ({ ok: true, json: async () => { throw new SyntaxError(); } }), 'ERROR:FAILED'],
        ['truncated', async () => response({ choices: [{ message: { content: 'partial' }, finish_reason: 'length' }] }), 'ERROR:INCOMPLETE'],
        ['missing finish reason', async () => response({ choices: [{ message: { content: 'partial' } }] }), 'ERROR:FAILED'],
        ['wrong model', async () => response({ model: 'other', choices: [{ finish_reason: 'stop', message: { content: 'wrong' } }] }), 'ERROR:FAILED'],
        ...[null, {}, { choices: [] }, { choices: [{ finish_reason: 'stop', message: { content: '  ' } }] }]
            .map((value, i) => [`invalid ${i}`, async () => response(value), 'ERROR:FAILED'])
    ];
    for (const [name, fetch, expected] of cases) {
        await t.test(name, async () => {
            const env = load();
            env.context.fetch = fetch;
            assert.equal(await env.context.translateWithHyMt3('Hello'), expected);
            assert.equal(env.clock.timers.size, 0);
        });
    }
});

for (const bodyPending of [false, true]) {
    test(`32 second deadline covers ${bodyPending ? 'response body' : 'queue and headers'}`, async () => {
        const env = load();
        env.context.fetch = async (url, { signal }) => bodyPending
            ? { ok: true, json: () => waitForAbort(signal) } : waitForAbort(signal);
        let completed = false;
        const result = env.context.translateWithHyMt3('Hello')
            .then(value => { completed = true; return value; });
        await flush();
        await env.clock.tick(31000);
        assert.equal(completed, false);
        assert.equal(env.keepalives(), 1);
        await env.clock.tick(1000);
        assert.equal(await result, 'ERROR:TIMEOUT');
        assert.equal(env.clock.timers.size, 0);
    });
}

test('custom timeout is honored and a long success releases keepalive', async () => {
    const env = load();
    env.context.fetch = async (url, { signal }) => waitForAbort(signal);
    env.store.translationTimeoutSeconds = 1;
    const timeout = env.context.translateWithHyMt3('Hello');
    await flush();
    await env.clock.tick(1000);
    assert.equal(await timeout, 'ERROR:TIMEOUT');
    assert.equal(env.clock.timers.size, 0);

    let finish;
    env.context.fetch = () => new Promise(resolve => { finish = resolve; });
    env.store.translationTimeoutSeconds = 60;
    const success = env.context.translateWithHyMt3('Hello');
    await flush();
    await env.clock.tick(41000);
    assert.equal(env.keepalives(), 2);
    finish(response({ choices: [{ finish_reason: 'stop', message: { content: 'done' } }] }));
    assert.equal(await success, 'done');
    assert.equal(env.clock.timers.size, 0);
});

test('Kokoro receives OpenAI speech fields, Google keeps its English TTS URL, both use offscreen', async () => {
    for (const [provider, voice, language] of [
        ['local', 'af_heart', 'a'], ['local', 'am_michael', 'a'],
        ['local', 'bf_emma', 'b'], ['local', 'bm_george', 'b'], ['google']
    ]) {
        const env = load('background.js', { ttsProvider: provider, mlxGatewayPort: 9002, localTtsVoice: voice });
        env.context.readAudio = async () => 'data:audio/test;base64,AA==';
        env.context.fetch = async (url, options) => {
            if (provider === 'local') {
                assert.equal(url, 'http://127.0.0.1:9002/v1/audio/speech');
                assert.deepEqual(JSON.parse(options.body), {
                    model: 'mlx-community/Kokoro-82M-bf16', input: 'Hello & bye', voice, lang_code: language, response_format: 'wav'
                });
            } else {
                const target = new URL(url);
                assert.equal(target.origin + target.pathname, 'https://translate.google.com/translate_tts');
                assert.equal(target.searchParams.get('q'), 'Hello & bye');
                assert.equal(target.searchParams.get('tl'), 'en');
            }
            return { ok: true };
        };
        const outcome = env.send({ action: 'SPEAK_TEXT', text: 'Hello & bye' });
        await flush();
        assert.deepEqual(plain(env.pending[0].request), { action: 'PLAY_AUDIO', audioData: 'data:audio/test;base64,AA==' });
        env.pending[0].resolve({ success: true });
        assert.equal((await outcome).success, true);
        assert.equal(env.clock.timers.size, 0);
    }
});

test('Kokoro timeout, connection, HTTP and empty audio failures skip playback', async () => {
    for (const [fetch, expected] of [
        [async (url, { signal }) => ({ ok: true, blob: () => waitForAbort(signal) }), /timed out/],
        [async () => { throw new TypeError(); }, /reach mlx_gateway/],
        [async () => ({ ok: false }), /Kokoro speech request failed/],
        [async () => ({ ok: true, blob: async () => new Blob([]) }), /Kokoro speech request failed/]
    ]) {
        const env = load('background.js', { ttsProvider: 'local' });
        env.context.fetch = fetch;
        const outcome = env.send({ action: 'SPEAK_TEXT', text: 'test' });
        await flush();
        await env.clock.tick(30000);
        assert.match((await outcome).error, expected);
        assert.equal(env.pending.length, 0);
        assert.equal(env.clock.timers.size, 0);
    }
});

test('page waits for the background deadline and handles broken channels', async () => {
    const env = load('content.js', { provider: 'google' });
    let completed = false;
    const result = env.context.translateText('Hello').then(value => { completed = true; return value; });
    assert.deepEqual(plain(env.pending[0].request), { action: 'TRANSLATE_TEXT', text: 'Hello', mode: 'auto' });
    await env.clock.tick(31000);
    assert.equal(completed, false);
    env.pending[0].resolve({ translation: 'done' });
    assert.equal(await result, 'done');
    const missing = env.context.translateText('missing');
    env.pending[1].resolve(undefined);
    assert.equal(await missing, 'ERROR:FAILED');
    const closed = env.context.translateText('closed');
    env.pending[2].reject(new Error('channel closed'));
    assert.equal(await closed, 'ERROR:FAILED');
});

for (const method of ['showTranslationBubble', 'showTranslationBubbleAtMouse']) {
    test(`${method}: closing keeps request pending; old reply cannot overwrite new bubble`, async () => {
        const env = load('content.js');
        const show = text => method === 'showTranslationBubble'
            ? env.context[method](() => ({ x: 100, top: 90, bottom: 100 }), text) : env.context[method](text);
        const old = show('First');
        await flush();
        env.context.removeBubble();
        assert.equal(env.nodes[0].isConnected, false);
        assert.equal(env.pending.length, 1);
        const current = show('Second');
        await flush();
        const bubble = env.nodes[1];
        env.pending[1].resolve({ translation: 'new result' });
        await current;
        env.pending[0].resolve({ translation: 'old result' });
        await old;
        assert.equal(bubble.textContent, 'new result');
        assert.equal(bubble.isConnected, true);
        assert.equal(env.pending.length, 2);
    });
}
