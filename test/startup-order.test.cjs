'use strict';
// Startup order (ADEMark A1 cold start, A2 relaunch, A5 weigh-in): the real main.cjs runs against a fake Electron in
// a child process of this file, and the tests check what was loaded and done before the window showed, before the
// dashboard was interactive, and on the first use of each feature that waits.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const HARNESS = 'DESKTOP_STARTUP_HARNESS';

// What the window, the active dashboard view and its first page need, and nothing more.
const CRITICAL = [
  'context-menu.cjs', 'desktop-account-views.cjs', 'desktop-accounts.cjs', 'desktop-links.cjs', 'desktop-recovery.cjs',
  'desktop-state.cjs', 'desktop-wake.cjs', 'main.cjs', 'microphone-permission.cjs', 'startup-guard.cjs',
  'startup-phases.cjs', 'task-tab-keys.cjs',
];
// Loaded on first use or once the dashboard is interactive; never before the window shows.
const DEFERRED = [
  'browser-bridge.cjs', 'computer-approval.cjs', 'computer-away.cjs', 'computer-bridge.cjs', 'computer-deploy-ssh.cjs',
  'computer-deploy.cjs', 'computer-link.cjs', 'computer-log.cjs', 'computer-policy.cjs', 'computer-proof.cjs',
  'computer-runner.cjs', 'computer-sandbox.cjs', 'device-info.cjs', 'find-in-page.cjs', 'screen-capture.cjs',
  'snippet-capture.cjs', 'task-notice.cjs', 'updater.cjs',
];
const OTHER_ACCOUNT = 'acct_0123456789abcdef';
const SAVED_BOUNDS = { x: 120, y: 80, width: 1100, height: 720 };
const TWO_ACCOUNTS = {
  version: 1,
  // Not the default account, so the active view's partition shows the prefetched list was used.
  activeId: OTHER_ACCOUNT,
  accounts: [
    { id: 'default', email: 'one@example.com', signedIn: true, addedAt: 1, lastUsedAt: 2 },
    { id: OTHER_ACCOUNT, email: 'two@example.com', signedIn: true, addedAt: 1, lastUsedAt: 1 },
  ],
};

if (process.env[HARNESS]) {
  harness(JSON.parse(process.env[HARNESS])).then(
    result => {
      process.stdout.write(JSON.stringify(result));
      process.exit(0);
    },
    error => {
      process.stderr.write(String(error?.stack || error));
      process.exit(1);
    },
  );
} else {
  tests();
}

async function harness({ platform, files = {}, onDemandBeforeInteractive = false, neverInteractive = false }) {
  if (platform) Object.defineProperty(process, 'platform', { value: platform });
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), '1904-startup-'));
  for (const [name, value] of Object.entries(files)) {
    fs.writeFileSync(path.join(userData, name), typeof value === 'string' ? value : JSON.stringify(value));
  }
  const events = [];
  const stages = {};
  const answers = {};
  const isLocal = file => typeof file === 'string' && file.startsWith(ROOT + path.sep) &&
    !file.includes(`${path.sep}node_modules${path.sep}`) && !file.startsWith(__dirname + path.sep);
  const loaded = () => Object.keys(require.cache).filter(isLocal).map(file => path.relative(ROOT, file)).sort();
  const ticks = async (count = 30) => { for (let i = 0; i < count; i++) await new Promise(resolve => setImmediate(resolve)); };
  // Waits on a condition, not a number of turns: file reads on the thread pool take longer under a busy test run.
  const until = async (ready, what, ms = 10_000) => {
    const deadline = Date.now() + ms;
    while (!ready()) {
      assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
      await new Promise(resolve => setImmediate(resolve));
    }
  };

  // Synchronous reads of saved state or bundled assets before the window shows (module source excluded).
  let windowShown = false;
  const readFileSync = fs.readFileSync;
  fs.readFileSync = function (file, ...rest) {
    if (!windowShown && typeof file === 'string' && (file.startsWith(userData) || (isLocal(file) && !file.endsWith('.cjs')))) {
      events.push(`readFileSync:${path.basename(file)}`);
    }
    return readFileSync.call(this, file, ...rest);
  };

  // Timers of a second or more are held so the test decides when they fire.
  const held = [];
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  global.setTimeout = (fn, ms, ...args) => {
    if (!(ms >= 1000)) return realSetTimeout(fn, ms, ...args);
    const timer = { ms, fn: () => fn(...args), done: false, unref: () => timer, ref: () => timer, hasRef: () => false };
    held.push(timer);
    return timer;
  };
  global.clearTimeout = timer => {
    if (held.includes(timer)) timer.done = true;
    else realClearTimeout(timer);
  };
  const pending = ms => held.filter(timer => timer.ms === ms && !timer.done).length;
  const fire = ms => {
    for (const timer of held.filter(entry => entry.ms === ms && !entry.done)) {
      timer.done = true;
      timer.fn();
    }
  };

  const fake = fakeElectron({ userData, events, onShow: () => { windowShown = true; } });
  const load = Module._load;
  Module._load = function (request, parent) {
    if (request === 'electron') return fake.electron;
    let file;
    try { file = Module._resolveFilename(request, parent); } catch { /* left to the real loader */ }
    if (isLocal(file) && !require.cache[file]) events.push(`load:${path.relative(ROOT, file)}`);
    return load.apply(this, arguments);
  };

  require(path.join(ROOT, 'main.cjs'));
  stages.top = loaded();
  fake.ready();
  await until(() => fake.windows.some(win => win.kind === 'chrome'), 'the main window');
  const chrome = fake.windows.find(win => win.kind === 'chrome');
  chrome.emit('ready-to-show');
  stages.shown = loaded();

  const dashboard = fake.views.find(view => view.webContents.kind === 'dashboard').webContents;
  dashboard.emit('dom-ready');
  await until(() => events.includes('dashboard:insertCSS'), 'the dashboard CSS');
  stages.domReady = loaded();

  // The first request to 1904 carries a header a page tried to set itself.
  const forged = 'X-1904-Computer-Proof';
  dashboard.session.hooks.beforeSendHeaders(
    { id: 1, url: 'https://1904.ai/agents', webContentsId: dashboard.id, requestHeaders: { [forged]: 'page-made', Accept: '*/*' } },
    result => { answers.firstRequest = result; },
  );
  stages.firstRequest = loaded();
  answers.warmTimersBeforeInteractive = pending(4000);

  const dashEvent = { sender: dashboard, senderFrame: dashboard.mainFrame };
  const invoke = (channel, event, ...args) => fake.ipc.handlers.get(channel)(event, ...args);
  const emit = (channel, event, ...args) => { for (const listener of fake.ipc.listeners.get(channel) ?? []) listener(event, ...args); };

  async function useDeferredFeatures() {
    answers.deviceInfo = await Promise.resolve(invoke('1904:device-info', dashEvent)).then(() => 'answered', () => 'answered');
    answers.bridgeAfterDeviceInfo = loaded().includes('computer-bridge.cjs');
    answers.computerState = await invoke('1904:computer-state', dashEvent);
    answers.bridgeAfterComputerState = loaded().includes('computer-bridge.cjs');
    answers.browserState = await invoke('1904:browser-state', dashEvent);
    answers.browserBridgeAfterState = loaded().includes('browser-bridge.cjs');
    answers.snippetOverlay = await invoke('1904:snippet-overlay', dashEvent, 'initial');
    answers.snippetAfterOverlay = loaded().includes('snippet-capture.cjs');
    answers.snippetStart = await invoke('1904:snippet-start', dashEvent, 'not-a-request-id');
    answers.snippetAfterStart = loaded().includes('snippet-capture.cjs');
    emit('1904:find-open', dashEvent);
    answers.findBarViews = fake.views.filter(view => view.webContents.kind === 'find-bar').length;
    answers.findAfterOpen = loaded().includes('find-in-page.cjs');
    answers.notification = await invoke('1904:task-notification', dashEvent, { id: 'n1', title: 'Done', body: 'A task finished.' });
    answers.noticeAfterNotification = loaded().includes('task-notice.cjs');
    dashboard.session.hooks.displayMedia(
      { userGesture: false, videoRequested: true, audioRequested: false, frame: dashboard.mainFrame, securityOrigin: 'https://1904.ai' },
      source => { answers.displayMedia = source; },
    );
    answers.screenCaptureAfterRequest = loaded().includes('screen-capture.cjs');
    answers.appInfo = await invoke('1904:app-info', dashEvent);
    answers.updaterAfterAppInfo = loaded().includes('updater.cjs');
    answers.warmTimersAfterFeatures = pending(4000);
  }

  if (onDemandBeforeInteractive) {
    await useDeferredFeatures();
    stages.onDemand = loaded();
  }

  // A signal from anything but the active dashboard's main frame changes nothing.
  emit('1904:dashboard-interactive', { sender: chrome.webContents, senderFrame: chrome.webContents.mainFrame });
  await ticks();
  stages.afterOtherSignal = loaded();
  answers.warmTimersAfterOtherSignal = pending(4000);

  if (neverInteractive) {
    answers.fallbackTimers = pending(10_000);
    fire(10_000);
  } else {
    emit('1904:dashboard-interactive', dashEvent);
  }
  await ticks();
  stages.interactive = loaded();
  answers.warmTimersAfterInteractive = pending(4000);
  answers.dashboardViewsBeforeWarm = fake.views.filter(view => view.webContents.kind === 'dashboard').length;
  fire(4000);
  await ticks();

  return {
    events, stages, answers,
    displayMediaOptions: dashboard.session.displayMediaOptions,
    windows: fake.windows.map(win => ({ kind: win.kind, bounds: pick(win.options, ['x', 'y', 'width', 'height']), webPreferences: win.options.webPreferences })),
    views: fake.views.map(view => ({ kind: view.webContents.kind, visible: view.visible, webPreferences: view.webContents.webPreferences })),
  };
}

function pick(value, keys) {
  return Object.fromEntries(keys.filter(key => key in value).map(key => [key, value[key]]));
}

// Just enough of Electron for main.cjs to start, show its window and answer its IPC.
function fakeElectron({ userData, events, onShow }) {
  let ids = 0;
  const windows = [];
  const views = [];
  const sessions = new Map();
  const app = new EventEmitter();
  let ready;
  const whenReady = new Promise(resolve => { ready = resolve; });
  Object.assign(app, {
    isPackaged: false,
    commandLine: { hasSwitch: () => false },
    getPath: () => userData,
    getAppPath: () => ROOT,
    getVersion: () => '0.0.0-test',
    setName() {},
    setAppUserModelId() {},
    requestSingleInstanceLock: () => true,
    setAsDefaultProtocolClient: () => true,
    whenReady: () => whenReady,
    quit() {},
    exit() {},
  });
  const session = {
    fromPartition(partition) {
      if (!sessions.has(partition)) {
        const hooks = {};
        sessions.set(partition, Object.assign(new EventEmitter(), {
          partition, hooks,
          webRequest: {
            onBeforeRequest: (_filter, fn) => { hooks.beforeRequest = fn; },
            onBeforeSendHeaders: (_filter, fn) => { hooks.beforeSendHeaders = fn; },
            onHeadersReceived: (_filter, fn) => { hooks.headersReceived = fn; },
          },
          setPermissionCheckHandler: fn => { hooks.permissionCheck = fn; },
          setPermissionRequestHandler: fn => { hooks.permissionRequest = fn; },
          setDisplayMediaRequestHandler(fn, options) { hooks.displayMedia = fn; this.displayMediaOptions = options; },
          clearStorageData: async () => {},
          closeAllConnections: async () => {},
          fetch: async () => { throw new Error('No network in this test.'); },
        }));
      }
      return sessions.get(partition);
    },
  };
  const kindOf = preload => path.basename(preload || '').replace(/-preload\.cjs$/, '') || 'window';
  class WebContents extends EventEmitter {
    constructor(kind, webPreferences = {}) {
      super();
      this.id = ++ids;
      this.kind = kind;
      this.webPreferences = webPreferences;
      this.url = '';
      this.mainFrame = { url: '', processId: 1, routingId: this.id };
      this.session = session.fromPartition(webPreferences.partition || 'default');
      app.emit('web-contents-created', {}, this);
    }
    loadURL(url) { this.url = url; this.mainFrame.url = url; events.push(`${this.kind}:loadURL ${url}`); return Promise.resolve(); }
    loadFile(file) { this.url = pathToFileURL(file).href; this.mainFrame.url = this.url; return Promise.resolve(); }
    getURL() { return this.url; }
    isDestroyed() { return false; }
    isFocused() { return true; }
    focus() { events.push(`${this.kind}:focus`); }
    send() {}
    insertCSS() { events.push(`${this.kind}:insertCSS`); return Promise.resolve(); }
    setWindowOpenHandler() {}
    setAudioMuted() {}
    close() {}
    findInPage() {}
    stopFindInPage() {}
  }
  class WebContentsView {
    constructor({ webPreferences } = {}) {
      const kind = kindOf(webPreferences?.preload);
      this.webContents = new WebContents(kind === 'dashboard' ? 'dashboard' : kind, webPreferences);
      this.visible = true;
      views.push(this);
    }
    setBackgroundColor() {}
    setBounds(bounds) { this.bounds = bounds; }
    setVisible(visible) { this.visible = visible; }
  }
  class BrowserWindow extends EventEmitter {
    constructor(options = {}) {
      super();
      this.options = options;
      this.kind = kindOf(options.webPreferences?.preload);
      this.webContents = new WebContents(this.kind, options.webPreferences);
      this.contentView = { addChildView() {}, removeChildView() {} };
      this.visible = false;
      windows.push(this);
      events.push(`${this.kind}:create`);
    }
    show() { this.visible = true; events.push(`${this.kind}:show`); if (this.kind === 'chrome') onShow(); }
    focus() { events.push(`${this.kind}:window-focus`); }
    showInactive() { this.visible = true; }
    hide() {}
    destroy() {}
    close() {}
    isDestroyed() { return false; }
    getContentSize() { return [1280, 800]; }
    getBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
    getNormalBounds() { return this.getBounds(); }
    isMaximized() { return false; }
    maximize() {}
    isMinimized() { return false; }
    restore() {}
    isFocused() { return true; }
    isVisible() { return this.visible; }
    isFullScreen() { return false; }
    setBackgroundColor() {}
    setTitleBarOverlay() {}
    setAlwaysOnTop() {}
    setBounds() {}
    loadFile(file) { return this.webContents.loadFile(file); }
    static getFocusedWindow() { return null; }
    static fromWebContents() { return null; }
  }
  const display = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, bounds: { x: 0, y: 0, width: 1920, height: 1080 } };
  const ipc = {
    handlers: new Map(),
    listeners: new Map(),
    handle(channel, fn) {
      assert.ok(!this.handlers.has(channel), `one handler for ${channel}`);
      this.handlers.set(channel, fn);
    },
    on(channel, fn) {
      if (!this.listeners.has(channel)) this.listeners.set(channel, []);
      this.listeners.get(channel).push(fn);
    },
  };
  const electron = {
    app, BrowserWindow, WebContentsView, session, ipcMain: ipc,
    screen: Object.assign(new EventEmitter(), {
      getAllDisplays: () => [display], getPrimaryDisplay: () => display, getDisplayMatching: () => display,
    }),
    nativeTheme: Object.assign(new EventEmitter(), { shouldUseDarkColors: true, themeSource: 'system' }),
    Menu: { buildFromTemplate: template => ({ template, popup() {} }), setApplicationMenu() {}, getApplicationMenu: () => null },
    net: { isOnline: () => true },
    powerMonitor: new EventEmitter(),
    dialog: { showMessageBox: async () => ({ response: 0 }), showErrorBox() {} },
    shell: { openExternal: async () => {} },
    clipboard: { readText: () => '', writeText() {} },
    desktopCapturer: { getSources: async () => [] },
    nativeImage: { createFromPath: () => ({ resize: () => ({ toDataURL: () => '' }) }) },
    Notification: class { static isSupported() { return false; } },
    safeStorage: { isEncryptionAvailable: () => false },
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
  };
  return { electron, ipc, windows, views, ready: () => ready() };
}

function run(options) {
  const child = spawnSync(process.execPath, [__filename], {
    env: { ...process.env, [HARNESS]: JSON.stringify(options) },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

function tests() {
  const { test } = require('node:test');
  const files = { 'window-state.json': { bounds: SAVED_BOUNDS }, 'accounts.json': TWO_ACCOUNTS };
  let cold;
  const coldStart = () => (cold ??= run({ platform: 'darwin', files }));

  test('only the critical path is loaded before the main window shows and takes focus', () => {
    const { stages, events } = coldStart();
    assert.deepEqual(stages.top, CRITICAL, 'main.cjs requires nothing else at the top level');
    assert.deepEqual(stages.shown, CRITICAL, 'nor while the window and the dashboard view are created');
    const shown = events.indexOf('chrome:show');
    assert.ok(shown > 0 && events[shown + 1] === 'chrome:window-focus', 'the window shows and takes focus');
    assert.ok(events.indexOf('dashboard:loadURL https://1904.ai/agents') < shown, 'the dashboard is already loading');
    for (const name of DEFERRED) {
      const at = events.indexOf(`load:${name}`);
      assert.ok(at === -1 || at > shown, `${name} is not loaded before the window shows`);
    }
  });

  test('saved state is read asynchronously before the app is ready, never synchronously before the window', () => {
    const { events, windows, views } = coldStart();
    const shown = events.indexOf('chrome:show');
    assert.deepEqual(events.slice(0, shown).filter(entry => entry.startsWith('readFileSync:')), []);
    assert.deepEqual(windows.find(win => win.kind === 'chrome').bounds, SAVED_BOUNDS, 'the prefetched window state is used');
    const active = views.find(view => view.kind === 'dashboard');
    assert.equal(active.webPreferences.partition, `persist:1904-agents-${OTHER_ACCOUNT}`, 'the prefetched accounts list picks the active account');
    assert.ok(events.indexOf('dashboard:insertCSS') > shown, 'the dashboard CSS still goes in on dom-ready');
  });

  test('the first request still loses a forged proof header, loading only the proof module and its policy', () => {
    const { stages, answers } = coldStart();
    const headers = Object.keys(answers.firstRequest.requestHeaders).map(name => name.toLowerCase());
    assert.ok(!headers.includes('x-1904-computer-proof'), 'a page cannot send its own proof');
    assert.ok(headers.includes('accept'));
    assert.deepEqual(stages.firstRequest.filter(name => !stages.domReady.includes(name)), ['computer-policy.cjs', 'computer-proof.cjs']);
  });

  test('background work waits for the active dashboard’s own interactive signal', () => {
    const { stages, answers, views } = coldStart();
    for (const name of ['updater.cjs', 'computer-bridge.cjs', 'browser-bridge.cjs']) {
      assert.ok(!stages.afterOtherSignal.includes(name), `${name} waits: another page cannot open the gate`);
    }
    assert.equal(answers.warmTimersBeforeInteractive, 0, 'no other account is warmed before the dashboard is interactive');
    assert.equal(answers.warmTimersAfterOtherSignal, 0);
    assert.ok(stages.interactive.includes('updater.cjs'), 'the updater starts once the dashboard is interactive');
    assert.ok(!stages.interactive.includes('computer-bridge.cjs'), 'an unpaired computer leaves Use My Computer for first use');
    assert.ok(!stages.interactive.includes('browser-bridge.cjs'), 'the desktop browser waits for first use');
    assert.equal(answers.warmTimersAfterInteractive, 1, 'warming the other account is scheduled');
    assert.equal(answers.dashboardViewsBeforeWarm, 1);
    const warmed = views.filter(view => view.kind === 'dashboard');
    assert.equal(warmed.length, 2, 'the other account is warmed after the delay');
    assert.equal(warmed[1].visible, false);
    assert.equal(warmed[1].webPreferences.partition, 'persist:1904-agents', 'in its own partition');
  });

  test('a paired computer starts Use My Computer once the dashboard is interactive', () => {
    const { stages } = run({ platform: 'darwin', files: { ...files, 'computer-link.json': '{}' } });
    assert.ok(!stages.firstRequest.includes('computer-bridge.cjs'));
    assert.ok(stages.interactive.includes('computer-bridge.cjs'));
  });

  test('a dashboard that never reports interactive still gets its background work after the fallback', () => {
    const { stages, answers } = run({ platform: 'darwin', files, neverInteractive: true });
    assert.equal(answers.fallbackTimers, 1);
    assert.ok(!stages.afterOtherSignal.includes('updater.cjs'));
    assert.ok(stages.interactive.includes('updater.cjs'));
    assert.equal(answers.warmTimersAfterInteractive, 1);
  });

  test('every deferred feature answers its first request before the dashboard is interactive', () => {
    const { answers, stages, displayMediaOptions } = run({ platform: 'darwin', files, onDemandBeforeInteractive: true });
    assert.equal(answers.bridgeAfterDeviceInfo, false, 'device info never starts Use My Computer');
    assert.deepEqual(answers.computerState, { connected: false, paused: false });
    assert.equal(answers.bridgeAfterComputerState, true, 'Use My Computer starts for its first request');
    assert.deepEqual(answers.browserState, { preference: 'auto', available: false, browser: 'Chrome / Edge' });
    assert.equal(answers.browserBridgeAfterState, true);
    assert.equal(answers.snippetOverlay, null, 'no snippet is active before one starts');
    assert.equal(answers.snippetAfterOverlay, false);
    assert.equal(answers.snippetStart, null, 'the real sender and request checks answer');
    assert.equal(answers.snippetAfterStart, true);
    assert.equal(answers.findBarViews, 1, 'Find opens its bar');
    assert.equal(answers.findAfterOpen, true);
    assert.equal(answers.notification, false, 'notifications are unsupported in this fake');
    assert.equal(answers.noticeAfterNotification, true);
    assert.equal(answers.displayMedia, null, 'a capture without a user gesture is refused');
    assert.equal(answers.screenCaptureAfterRequest, true);
    assert.deepEqual(displayMediaOptions, require('../screen-capture.cjs').DISPLAY_MEDIA_OPTIONS);
    assert.deepEqual(answers.appInfo, { version: '0.0.0-test', updates: false, updateReady: false });
    assert.equal(answers.updaterAfterAppInfo, true);
    assert.equal(answers.warmTimersAfterFeatures, 0, 'the gate is still closed');
    assert.ok(stages.onDemand.includes('computer-sandbox.cjs') && stages.onDemand.includes('computer-deploy.cjs'));
  });

  test('every window and view keeps the sandboxed, isolated preferences', () => {
    const runs = [coldStart(), run({ platform: 'darwin', files, onDemandBeforeInteractive: true })];
    for (const { windows, views } of runs) {
      for (const { kind, webPreferences } of [...windows, ...views]) {
        assert.equal(webPreferences.sandbox, true, kind);
        assert.equal(webPreferences.contextIsolation, true, kind);
        assert.equal(webPreferences.nodeIntegration, false, kind);
        assert.equal(webPreferences.webSecurity, true, kind);
      }
    }
  });

  test('main.cjs registers the display-media handler with screen-capture.cjs’s options', () => {
    const main = fs.readFileSync(path.join(ROOT, 'main.cjs'), 'utf8');
    const { DISPLAY_MEDIA_OPTIONS } = require('../screen-capture.cjs');
    assert.deepEqual(DISPLAY_MEDIA_OPTIONS, { useSystemPicker: true });
    assert.match(main, /profile\.setDisplayMediaRequestHandler\(\(request, callback\) => screenCaptureFor\(\)\.handleRequest\(request, callback\), \{ useSystemPicker: true \}\);/);
  });
}
