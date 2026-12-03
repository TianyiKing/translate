importScripts('translator.js');

const HY_MT3_MODEL = 'Hy-MT3-30B-A3B-MLX-BF16';
const KOKORO_MODEL = 'mlx-community/Kokoro-82M-bf16';

// Cover model loading, inference and reading the body with one deadline.
async function requestMlx(port, path, body, timeoutSeconds, readResponse) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
    const keepAliveId = setInterval(() => {
        chrome.runtime.getPlatformInfo().catch(error => console.error('Worker keepalive failed:', error));
    }, 20000);
    try {
        let response;
        try {
            response = await fetch(`http://127.0.0.1:${port}/v1/${path}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: controller.signal
            });
        } catch (error) {
            if (controller.signal.aborted) throw error;
            return { error: 'ERROR:MLX_CONNREFUSED' };
        }
        if (!response.ok) {
            console.error('mlx_gateway request failed:', path, response.status);
            return { error: 'ERROR:FAILED' };
        }
        return { value: await readResponse(response) };
    } catch (error) {
        if (controller.signal.aborted) return { error: 'ERROR:TIMEOUT' };
        console.error('mlx_gateway response error:', error);
        return { error: 'ERROR:FAILED' };
    } finally {
        clearTimeout(timeoutId);
        clearInterval(keepAliveId);
    }
}

async function translateWithHyMt3(text, mode) {
    const settings = await chrome.storage.local.get(['mlxGatewayPort', 'mlxServePort', 'translationTimeoutSeconds']);
    const { port, timeoutSeconds } = getMlxSettings(settings);
    const prompt = mode !== 'page' && isEnglishWord(text)
        ? '你正在为英汉词典编写词条。请解释以下英文词的常用中文含义。常见的不同含义分别列出，最多三项；只给确有的义项。' +
          '每项使用“词性｜中文释义（简短用法）”格式，单独一行。若是缩写或缩约词，注明常见原形。' +
          '最后单独给出一个自然的英文例句及其中文译文。使用简体中文和纯文本。'
        : '将以下文本翻译为简体中文，注意只需要输出翻译后的结果，不要额外解释：';
    const body = {
        model: HY_MT3_MODEL,
        messages: [{
            role: 'user',
            content: `${prompt}\n\n${text}`
        }],
        stream: false,
        temperature: 0,
        max_tokens: 4096
    };
    const { value, error } = await requestMlx(port, 'chat/completions', body, timeoutSeconds, res => res.json());
    if (error) return error;
    if (value?.model && value.model !== HY_MT3_MODEL) return 'ERROR:FAILED';
    const choice = value?.choices?.[0];
    if (choice?.finish_reason === 'length') return 'ERROR:INCOMPLETE';
    if (choice?.finish_reason !== 'stop') return 'ERROR:FAILED';
    const content = choice?.message?.content;
    return typeof content === 'string' && content.trim() ? content.trim() : 'ERROR:FAILED';
}

async function readAudio(response) {
    const blob = await response.blob();
    if (!blob.size) throw new Error('Empty audio response');
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
}

async function fetchGoogleTTS(text) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    try {
        const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(text)}&tl=en&client=tw-ob`;
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error('Google TTS request failed');
        return await readAudio(response);
    } finally {
        clearTimeout(timeoutId);
    }
}

let creatingOffscreen = null;
async function ensureOffscreenDocument() {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (contexts.length) return;
    if (!creatingOffscreen) {
        creatingOffscreen = chrome.offscreen.createDocument({
            url: 'offscreen.html',
            reasons: ['AUDIO_PLAYBACK'],
            justification: 'Play TTS audio in the extension context'
        }).finally(() => { creatingOffscreen = null; });
    }
    await creatingOffscreen;
}

async function speakText(text) {
    const settings = await chrome.storage.local.get(['ttsProvider', 'mlxGatewayPort', 'mlxServePort', 'localTtsVoice']);
    const { port, voice, ttsProvider } = getMlxSettings(settings);
    let audioData;
    if (ttsProvider === 'local') {
        const body = {
            model: KOKORO_MODEL, input: text, voice,
            lang_code: voice.startsWith('b') ? 'b' : 'a',
            response_format: 'wav'
        };
        const result = await requestMlx(port, 'audio/speech', body, 30, readAudio);
        if (result.error) {
            const messages = {
                'ERROR:TIMEOUT': 'Kokoro speech request timed out.',
                'ERROR:MLX_CONNREFUSED': 'Cannot reach mlx_gateway. Check the service and port.',
                'ERROR:FAILED': 'Kokoro speech request failed. Check that mlx_gateway lists the Kokoro model.'
            };
            return { success: false, error: messages[result.error] };
        }
        audioData = result.value;
    } else {
        audioData = await fetchGoogleTTS(text);
    }
    await ensureOffscreenDocument();
    return await chrome.runtime.sendMessage({ action: 'PLAY_AUDIO', audioData })
        || { success: false, error: 'No response from audio playback' };
}

chrome.runtime.onInstalled.addListener(async () => {
    const settings = await chrome.storage.local.get([
        'mlxGatewayPort', 'mlxServePort', 'ttsProvider', 'translationTimeoutSeconds', 'hyMt2TimeoutSeconds'
    ]);
    const updates = {};
    if (settings.mlxGatewayPort === undefined && settings.mlxServePort !== undefined) {
        updates.mlxGatewayPort = getMlxSettings(settings).port;
    }
    if (settings.ttsProvider !== 'local' && settings.ttsProvider !== 'google') updates.ttsProvider = 'google';
    if (settings.translationTimeoutSeconds === undefined && validInteger(settings.hyMt2TimeoutSeconds, 120)) {
        updates.translationTimeoutSeconds = Number(settings.hyMt2TimeoutSeconds);
    }
    if (Object.keys(updates).length) await chrome.storage.local.set(updates);
    await chrome.storage.local.remove([
        'provider', 'useBaidu', 'baiduAppId', 'baiduSecret', 'localModelName', 'localModelPort',
        'hyMt2Port', 'hyMt2TimeoutSeconds', 'localTtsUrl', 'mlxServePort'
    ]);
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'TRANSLATE_TEXT') {
        translateWithHyMt3(request.text, request.mode)
            .then(translation => sendResponse({ translation }))
            .catch(() => sendResponse({ translation: 'ERROR:FAILED' }));
        return true;
    }
    if (request.action === 'SPEAK_TEXT') {
        speakText(request.text).then(sendResponse).catch(error =>
            sendResponse({ success: false, error: error.message || 'Failed to play audio' }));
        return true;
    }
});
