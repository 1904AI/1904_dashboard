const { ipcRenderer } = require('electron');

let theme = 'dark';
let lastResult = { activeMatchOrdinal: 0, matches: 0, hasQuery: false };

function renderTheme() {
  document.documentElement.dataset.theme = theme;
}

function formatStatus(activeMatchOrdinal, matches, hasQuery) {
  if (!hasQuery) return '';
  const total = Number.isInteger(matches) && matches > 0 ? matches : 0;
  const active = Number.isInteger(activeMatchOrdinal) && activeMatchOrdinal > 0 ? activeMatchOrdinal : 0;
  if (total === 0) return '0 / 0';
  return `${Math.min(active || 1, total)} / ${total}`;
}

function renderResult() {
  const count = document.getElementById('find-count');
  const prev = document.getElementById('find-prev');
  const next = document.getElementById('find-next');
  if (!count || !prev || !next) return;
  count.textContent = formatStatus(lastResult.activeMatchOrdinal, lastResult.matches, lastResult.hasQuery);
  count.toggleAttribute('data-empty', Boolean(lastResult.hasQuery && lastResult.matches === 0));
  const hasMatches = Number(lastResult.matches) > 0;
  prev.disabled = !hasMatches;
  next.disabled = !hasMatches;
}

function keyLetter(event) {
  const key = typeof event.key === 'string' ? event.key : '';
  if (/^[a-z]$/i.test(key)) return key.toLowerCase();
  const code = typeof event.code === 'string' ? /^Key([A-Z])$/.exec(event.code) : null;
  return code ? code[1].toLowerCase() : '';
}

window.addEventListener('DOMContentLoaded', () => {
  renderTheme();
  renderResult();
  const input = document.getElementById('find-input');
  const prev = document.getElementById('find-prev');
  const next = document.getElementById('find-next');
  const close = document.getElementById('find-close');
  let queryTimer;
  const sendQueryNow = () => {
    clearTimeout(queryTimer);
    queryTimer = undefined;
    ipcRenderer.send('1904:find-query', input.value);
  };
  input.addEventListener('input', () => {
    clearTimeout(queryTimer);
    if (!input.value) {
      sendQueryNow();
      return;
    }
    queryTimer = setTimeout(sendQueryNow, 80);
  });
  prev.addEventListener('click', () => { if (queryTimer) sendQueryNow(); ipcRenderer.send('1904:find-step', 'previous'); });
  next.addEventListener('click', () => { if (queryTimer) sendQueryNow(); ipcRenderer.send('1904:find-step', 'next'); });
  close.addEventListener('click', () => { clearTimeout(queryTimer); ipcRenderer.send('1904:find-close'); });
  window.addEventListener('keydown', event => {
    if (event.isComposing || event.altKey) return;
    const mac = process.platform === 'darwin';
    const mod = mac ? (event.metaKey && !event.ctrlKey) : (event.ctrlKey && !event.metaKey);
    if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      clearTimeout(queryTimer);
      ipcRenderer.send('1904:find-close');
      return;
    }
    if ((event.key === 'Enter' || event.key === 'F3') && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      if (queryTimer) sendQueryNow();
      ipcRenderer.send('1904:find-step', event.shiftKey ? 'previous' : 'next');
      return;
    }
    const pressed = keyLetter(event);
    if (mod && pressed === 'g') {
      event.preventDefault();
      ipcRenderer.send('1904:find-step', event.shiftKey ? 'previous' : 'next');
      return;
    }
    if (mod && !event.shiftKey && pressed === 'f') {
      event.preventDefault();
      input.focus();
      input.select();
    }
  });
});

ipcRenderer.on('1904:find-theme', (_event, nextTheme) => {
  theme = nextTheme === 'light' ? 'light' : 'dark';
  renderTheme();
});

ipcRenderer.on('1904:find-focus', (_event, payload) => {
  const input = document.getElementById('find-input');
  if (!input) return;
  if (typeof payload?.query === 'string' && payload.query !== input.value) {
    input.value = payload.query;
  }
  input.focus();
  input.select();
});

ipcRenderer.on('1904:find-result', (_event, result) => {
  lastResult = {
    activeMatchOrdinal: Number(result?.activeMatchOrdinal) || 0,
    matches: Number(result?.matches) || 0,
    hasQuery: Boolean(result?.hasQuery),
  };
  renderResult();
});
