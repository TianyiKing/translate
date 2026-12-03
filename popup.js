document.addEventListener('DOMContentLoaded', () => {
  const inputText = document.getElementById('inputText');
  const outputText = document.getElementById('outputText');
  const listenBtn = document.getElementById('listenBtn');
  const translateBtn = document.getElementById('translateBtn');
  const selectionToggle = document.getElementById('selectionToggle');
  const floatingToggle = document.getElementById('floatingToggle');
  const shortcutsToggle = document.getElementById('shortcutsToggle');
  const ttsRadios = document.querySelectorAll('input[name="ttsProvider"]');
  const voiceSettings = document.getElementById('localTtsSettings');
  const voiceSelect = document.getElementById('localTtsVoice');
  const portInput = document.getElementById('mlxGatewayPort');
  const timeoutInput = document.getElementById('translationTimeoutSeconds');
  const mlxInputs = document.getElementById('mlxGatewayInputs');
  const saveMlx = document.getElementById('saveMlxGateway');

  chrome.storage.local.get([
    'selectionMode', 'floatingMode', 'shortcutsEnabled', 'lastInput', 'lastOutput',
    'ttsProvider', 'localTtsVoice', 'mlxGatewayPort', 'mlxServePort', 'translationTimeoutSeconds'
  ], result => {
    const settings = getMlxSettings(result);
    selectionToggle.checked = !!result.selectionMode;
    floatingToggle.checked = !!result.floatingMode;
    shortcutsToggle.checked = !!result.shortcutsEnabled;
    inputText.value = result.lastInput || '';
    outputText.textContent = result.lastOutput || '';
    portInput.value = settings.port;
    timeoutInput.value = settings.timeoutSeconds;
    voiceSelect.value = settings.voice;
    for (const radio of ttsRadios) radio.checked = radio.value === settings.ttsProvider;
    voiceSettings.classList.toggle('hidden', settings.ttsProvider !== 'local');
  });

  // Save input text on change
  inputText.addEventListener('input', () => {
    chrome.storage.local.set({ lastInput: inputText.value });
  });

  // Toggle selection mode
  selectionToggle.addEventListener('change', () => {
    chrome.storage.local.set({ selectionMode: selectionToggle.checked });
  });

  // Toggle floating mode
  floatingToggle.addEventListener('change', async () => {
    const isChecked = floatingToggle.checked;
    chrome.storage.local.set({ floatingMode: isChecked });
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      chrome.tabs.sendMessage(tab.id, { action: 'TOGGLE_FLOATING', value: isChecked })
        .catch(err => console.log('Could not send message to tab:', err));
    }
  });

  // Toggle shortcuts
  shortcutsToggle.addEventListener('change', async () => {
    const isChecked = shortcutsToggle.checked;
    chrome.storage.local.set({ shortcutsEnabled: isChecked });
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      chrome.tabs.sendMessage(tab.id, { action: 'TOGGLE_SHORTCUTS', value: isChecked })
        .catch(err => console.log('Could not send message to tab:', err));
    }
  });

  for (const radio of ttsRadios) {
    radio.addEventListener('change', () => {
      chrome.storage.local.set({ ttsProvider: radio.value });
      voiceSettings.classList.toggle('hidden', radio.value !== 'local');
    });
  }
  voiceSelect.addEventListener('change', () => {
    chrome.storage.local.set({ localTtsVoice: voiceSelect.value });
  });

  saveMlx.addEventListener('click', async () => {
    const editing = !mlxInputs.classList.contains('hidden');
    if (editing) {
      if (!portInput.reportValidity() || !timeoutInput.reportValidity()) return;
      try {
        await chrome.storage.local.set({
          mlxGatewayPort: portInput.valueAsNumber,
          translationTimeoutSeconds: timeoutInput.valueAsNumber
        });
      } catch {
        alert('Could not save mlx_gateway settings.');
        return;
      }
    }
    mlxInputs.classList.toggle('hidden', editing);
    saveMlx.setAttribute('aria-expanded', String(!editing));
    saveMlx.textContent = editing ? 'Edit mlx_gateway Settings' : 'Save mlx_gateway Settings';
  });

  let latestRequest = 0;
  translateBtn.addEventListener('click', async () => {
    const request = ++latestRequest;
    const text = inputText.value.trim();
    let output = '';
    if (text) {
      outputText.textContent = 'Translating...';
      output = translationMessage(await translateText(text));
    }
    if (request === latestRequest) {
      outputText.textContent = output;
      chrome.storage.local.set({ lastOutput: output });
    }
  });

  listenBtn.addEventListener('click', () => {
    const text = inputText.value.trim();
    if (!text) return;

    chrome.runtime.sendMessage({ action: 'SPEAK_TEXT', text }, (response) => {
      if (chrome.runtime.lastError) {
        console.error('TTS Error:', chrome.runtime.lastError);
        alert('TTS Error: ' + chrome.runtime.lastError.message);
        return;
      }
      if (!response || !response.success) {
        const errorMsg = response?.error || 'Unknown error';
        console.error('TTS playback failed:', errorMsg);
        alert('Audio playback failed: ' + errorMsg);
      }
    });
  });
});
