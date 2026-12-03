// Shared by the service worker, popup and isolated content script.
const MLX_DEFAULT_PORT = 12345;
const DEFAULT_TRANSLATION_TIMEOUT = 32;
const KOKORO_VOICES = ['af_heart', 'am_michael', 'bf_emma', 'bm_george'];

function validInteger(value, max) {
    if (typeof value !== 'number' && typeof value !== 'string') return false;
    const number = Number(value);
    return Number.isInteger(number) && number >= 1 && number <= max;
}

function getMlxSettings(settings) {
    // Until the upgrade migration finishes, honor a previously customized port.
    let port = settings.mlxGatewayPort;
    if (port === undefined && Number(settings.mlxServePort) !== 11234) port = settings.mlxServePort;
    return {
        port: validInteger(port, 65535) ? Number(port) : MLX_DEFAULT_PORT,
        timeoutSeconds: validInteger(settings.translationTimeoutSeconds, 120)
            ? Number(settings.translationTimeoutSeconds) : DEFAULT_TRANSLATION_TIMEOUT,
        voice: KOKORO_VOICES.includes(settings.localTtsVoice) ? settings.localTtsVoice : KOKORO_VOICES[0],
        ttsProvider: settings.ttsProvider === 'local' ? 'local' : 'google'
    };
}

function isEnglishWord(text) {
    return typeof text === 'string' && /^\p{Script=Latin}+(?:['’‐‑-]\p{Script=Latin}+)*$/u.test(text.trim().normalize('NFC'));
}

async function translateText(text, mode = 'auto') {
    try {
        const response = await chrome.runtime.sendMessage({ action: 'TRANSLATE_TEXT', text, mode });
        return response?.translation || 'ERROR:FAILED';
    } catch (error) {
        console.error('Translation request failed:', error);
        return 'ERROR:FAILED';
    }
}

function translationMessage(result) {
    switch (result) {
        case 'ERROR:TIMEOUT': return 'Translation Timed Out';
        case 'ERROR:MLX_CONNREFUSED': return 'Cannot reach mlx_gateway. Check the service and port.';
        case 'ERROR:INCOMPLETE': return 'Translation is incomplete. Try a shorter passage.';
        default: return result.startsWith('ERROR:') ? 'Translation Failed' : result;
    }
}
