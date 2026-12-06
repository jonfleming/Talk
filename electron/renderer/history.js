window.talkApi.getAppVersion().then(version => {
  const versionEl = document.getElementById('version');
  if (versionEl) versionEl.textContent = `Talk v${version}`;
});

const historyList = document.getElementById('historyList');
const emptyState = document.getElementById('emptyState');
const recordingState = document.getElementById('recordingState');
const modelName = document.getElementById('modelName');
const languageName = document.getElementById('languageName');
const toggleButton = document.getElementById('toggleButton');
const refreshButton = document.getElementById('refreshButton');
const hotkeyDisplay = document.getElementById('hotkeyDisplay');
const liveTranscriptSection = document.getElementById('liveTranscriptSection');
const liveTranscriptText = document.getElementById('liveTranscriptText');
const menuButton = document.getElementById('menuButton');
const dropdownMenu = document.getElementById('dropdownMenu');
const startDictationMenu = document.getElementById('startDictationMenu');
const settingsMenu = document.getElementById('settingsMenu');
const quitMenu = document.getElementById('quitMenu');

let currentState = null;
let refreshGeneration = 0;



async function refresh() {
  const generation = ++refreshGeneration;
  try {
    const [state, items, config] = await Promise.all([
      window.talkApi.getState().catch(() => ({ recording: false, model: 'small.en', language: 'en', connected: false })),
      window.talkApi.listHistory(100),
      window.talkApi.getConfig().catch(() => ({ hotkey: 'Ctrl+Alt+D', model: 'small.en', language: 'en', injectionMode: 'autohotkey' })),
    ]);
    if (generation !== refreshGeneration) {
      return;
    }
    if (items.length === 0 && state.connected === false) {
      emptyState.textContent = 'Connecting to daemon...';
      emptyState.hidden = false;
    } else if (items.length === 0) {
      emptyState.textContent = 'No transcripts yet. Record a short utterance to populate history.';
      emptyState.hidden = false;
    } else {
      emptyState.hidden = true;
    }
    renderItems(items);
    renderState(state);
    renderConfig(config);
    currentState = state;
  } catch (error) {
    if (generation !== refreshGeneration) {
      return;
    }
    console.error('Error refreshing history:', error);
    // Fallback: try to get config at least
    try {
      const config = await window.talkApi.getConfig().catch(() => ({ hotkey: 'Ctrl+Alt+D', model: 'small.en', language: 'en', injectionMode: 'autohotkey' }));
      renderConfig(config);
    } catch (e) {
      console.error('Error loading config:', e);
    }
    // Show specific error if daemon is not connected
    if (error.message && (error.message.includes('connect') || error.message.includes('ECONNREFUSED'))) {
      emptyState.hidden = false;
      emptyState.textContent = 'Daemon not connected. Please wait a moment and try again.';
    } else {
      emptyState.hidden = false;
      emptyState.textContent = 'Error loading history. Click refresh to try again.';
    }
  }
}

function renderConfig(config) {
  console.log('Config loaded:', config);
  if (config && config.hotkey) {
    hotkeyDisplay.textContent = config.hotkey;
  }
}

function renderState(state) {
  recordingState.textContent = state.recording ? 'Recording' : 'Idle';
  modelName.textContent = state.model;
  languageName.textContent = state.language;
  toggleButton.textContent = state.recording ? 'Stop Dictation' : 'Start Dictation';
  liveTranscriptSection.hidden = !state.recording;
  if (!state.recording) {
    liveTranscriptText.textContent = '';
  }
}

function formatFocusedApp(item) {
  const title = typeof item.focused_title === 'string' ? item.focused_title.trim() : '';
  const exe = typeof item.focused_exe === 'string' ? item.focused_exe.trim() : '';
  if (exe && title) {
    return `${exe} · ${title}`;
  }
  return exe || title;
}

function renderItems(items) {
  historyList.innerHTML = '';
  // emptyState.hidden is handled in refresh

  for (const item of items) {
    const article = document.createElement('article');
    article.className = 'entry';

    const meta = document.createElement('div');
    meta.className = 'entryMeta';
    const details = [
      new Date(item.created_at).toLocaleString(),
      `${item.duration_ms} ms`,
      `${item.latency_ms} ms latency`,
      item.model_name,
      item.injected ? 'Injected' : 'Not injected',
    ];
    for (const detail of details) {
      const span = document.createElement('span');
      span.textContent = detail;
      meta.append(span);
    }

    const text = document.createElement('p');
    text.className = 'entryText';
    text.textContent = item.text;

    const appLabel = formatFocusedApp(item);
    if (appLabel) {
      const app = document.createElement('div');
      app.className = 'entryApp';
      app.title = appLabel;
      app.textContent = appLabel.length > 140 ? `${appLabel.slice(0, 137)}…` : appLabel;
      article.append(app);
    }

    article.append(meta, text);
    historyList.append(article);
  }
}

toggleButton.addEventListener('click', async () => {
  await window.talkApi.toggleDictation();
});

refreshButton.addEventListener('click', refresh);

menuButton.addEventListener('click', (event) => {
  event.stopPropagation();
  dropdownMenu.hidden = !dropdownMenu.hidden;
});

startDictationMenu.addEventListener('click', async (event) => {
  event.stopPropagation();
  await window.talkApi.toggleDictation();
  dropdownMenu.hidden = true;
});

settingsMenu.addEventListener('click', async (event) => {
  event.stopPropagation();
  await window.talkApi.openSettings();
  dropdownMenu.hidden = true;
});

quitMenu.addEventListener('click', async (event) => {
  event.stopPropagation();
  await window.talkApi.quitApp();
});

// Close menu when clicking outside
document.addEventListener('click', (event) => {
  if (!menuButton.contains(event.target) && !dropdownMenu.contains(event.target)) {
    dropdownMenu.hidden = true;
  }
});

window.talkApi.onState((newState) => {
  renderState(newState);
  if (newState.connected && (!currentState || !currentState.connected)) {
    refresh();
  }
  currentState = newState;
});
window.talkApi.onTranscript(() => refresh());
window.talkApi.onHistoryRefresh(() => refresh());
window.talkApi.onPartialTranscript((data) => {
  liveTranscriptText.textContent = data.text;
});

// Load config immediately on startup
window.talkApi.getConfig().then(config => {
  renderConfig(config);
  // Now load history after config is loaded
  refresh();
}).catch(error => {
  console.error('Error loading initial config:', error);
  // Fallback to defaults if API call fails
  renderConfig({ hotkey: 'Ctrl+Alt+D', model: 'small.en', language: 'en', injectionMode: 'autohotkey' });
  // Still try to refresh to get history
  refresh().catch(err => console.error('Error initial refresh:', err));
});
