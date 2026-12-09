'use strict';
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { lazy, isLoaded, createStartupGate, onDemandIpc } = require('../startup-phases.cjs');
const { createAccountViewPool } = require('../desktop-account-views.cjs');
const { createAccountStore, readAccountsFile } = require('../desktop-accounts.cjs');
const { readState, readStateAsync } = require('../desktop-state.cjs');
const { createScreenCapture, installScreenCapture, DISPLAY_MEDIA_OPTIONS } = require('../screen-capture.cjs');
const { createSnippetCapture, installSnippetCapture } = require('../snippet-capture.cjs');

function manualScheduler() {
  const queue = [];
  return { queue, schedule: fn => queue.push(fn), step: () => queue.shift()?.(), flush() { while (queue.length) queue.shift()(); } };
}

test('lazy() loads on first member access, once, and keeps call sites as they were', () => {
  let loads = 0;
  const mod = lazy(() => { loads++; return { answer: () => 42, CONSTANT: 7 }; });
  assert.equal(loads, 0);
  assert.equal(isLoaded(mod), false, 'asking whether it is loaded does not load it');
  assert.equal(mod.answer(), 42);
  assert.equal(mod.CONSTANT, 7);
  assert.equal('answer' in mod, true);
  assert.equal(loads, 1);
  assert.equal(isLoaded(mod), true);
  assert.throws(() => { mod.CONSTANT = 8; }, TypeError, 'a stand-in is read-only');
});

test('lazy() retries a load that threw', () => {
  let attempts = 0;
  const mod = lazy(() => { if (++attempts === 1) throw new Error('not yet'); return { ok: true }; });
  assert.throws(() => mod.ok, /not yet/);
  assert.equal(isLoaded(mod), false);
  assert.equal(mod.ok, true);
  assert.equal(attempts, 2);
});

test('lazy() objects keep their own closures, like the input tracker', () => {
  const tracker = lazy(() => {
    let last;
    return { key: value => { last = value; }, last: () => last };
  });
  tracker.key('a');
  assert.equal(tracker.last(), 'a');
});

test('the startup gate holds tasks until opened, then runs them in order, one per macrotask', () => {
  const clock = manualScheduler();
  const ran = [];
  const gate = createStartupGate({ schedule: clock.schedule, setTimer: () => ({}), clearTimer: () => {} });
  gate.whenOpen('first', () => ran.push('first'));
  gate.whenOpen('second', () => ran.push('second'));
  assert.equal(gate.isOpen(), false);
  assert.equal(clock.queue.length, 0, 'nothing is scheduled while closed');
  assert.equal(gate.open('interactive'), true);
  assert.equal(gate.open('again'), false, 'it opens once');
  assert.equal(gate.openedBy(), 'interactive');
  clock.step();
  assert.deepEqual(ran, ['first'], 'one task per turn, so input is handled between them');
  clock.step();
  assert.deepEqual(ran, ['first', 'second']);
  gate.whenOpen('late', () => ran.push('late'));
  clock.flush();
  assert.deepEqual(ran, ['first', 'second', 'late'], 'a task added once open runs at once');
});

test('one failing startup task neither stops the others nor escapes', () => {
  const clock = manualScheduler();
  const errors = [];
  const ran = [];
  const gate = createStartupGate({ schedule: clock.schedule, onError: (name, error) => errors.push([name, error.message]) });
  gate.whenOpen('broken', () => { throw new Error('boom'); });
  gate.whenOpen('fine', () => ran.push('fine'));
  gate.open();
  clock.flush();
  assert.deepEqual(errors, [['broken', 'boom']]);
  assert.deepEqual(ran, ['fine']);
});

test('the fallback timer opens the gate for a dashboard that never reports interactive, and is cleared otherwise', () => {
  const timers = [];
  const cleared = [];
  const make = () => createStartupGate({
    fallbackMs: 10_000, schedule: fn => fn(),
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimer: timer => cleared.push(timer),
  });
  const offline = make();
  offline.arm();
  offline.arm();
  assert.equal(timers.length, 1, 'armed once');
  assert.equal(timers[0].ms, 10_000);
  timers[0].fn();
  assert.equal(offline.isOpen(), true);
  assert.equal(offline.openedBy(), 'fallback');

  const online = make();
  online.arm();
  online.open('interactive');
  assert.deepEqual(cleared, [timers[1]], 'opening early clears the fallback');
  online.arm();
  assert.equal(timers.length, 2, 'an open gate is not armed again');
});

test('onDemandIpc starts its subsystem before every handler and listener', async () => {
  const handlers = new Map();
  const calls = [];
  const ipc = onDemandIpc({ handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => handlers.set(name, fn) }, () => calls.push('ensure'));
  ipc.handle('state', (event, value) => { calls.push(['state', event, value]); return 'answer'; });
  ipc.on('ping', event => calls.push(['ping', event]));
  assert.deepEqual(calls, [], 'registering starts nothing');
  assert.equal(await handlers.get('state')('event', 1), 'answer');
  handlers.get('ping')('event');
  assert.deepEqual(calls, ['ensure', ['state', 'event', 1], 'ensure', ['ping', 'event']]);
});

test('waitForInteractive keeps background accounts cold until the active dashboard is interactive', () => {
  const accounts = [
    { id: 'default', signedIn: true, lastUsedAt: 2 },
    { id: 'acct_0000000000000001', signedIn: true, lastUsedAt: 1 },
  ];
  const pool = createAccountViewPool({ waitForInteractive: true });
  assert.equal(pool.isInteractive(), false);
  assert.equal(pool.nextAccountToWarm({ accounts, activeId: 'default' }), null);
  pool.markInteractive();
  assert.equal(pool.isInteractive(), true);
  assert.equal(pool.nextAccountToWarm({ accounts, activeId: 'default' })?.id, 'acct_0000000000000001');
  assert.equal(createAccountViewPool().isInteractive(), true, 'without the option, warming works as before');
});

test('saved window state and accounts read asynchronously the same as synchronously', async () => {
  const dir = mkdtempSync(join(os.tmpdir(), '1904-startup-files-'));
  const state = join(dir, 'window-state.json');
  writeFileSync(state, JSON.stringify({ bounds: { x: 1, y: 2, width: 800, height: 600 }, maximized: true }));
  assert.deepEqual(await readStateAsync(state), readState(state));
  assert.deepEqual(await readStateAsync(join(dir, 'missing.json')), {});
  writeFileSync(join(dir, 'broken.json'), '[1,2]');
  assert.deepEqual(await readStateAsync(join(dir, 'broken.json')), {});

  const file = join(dir, 'accounts.json');
  const saved = { version: 1, activeId: 'acct_00000000000000aa', accounts: [
    { id: 'default', email: 'a@example.com', signedIn: true },
    { id: 'acct_00000000000000aa', email: 'b@example.com', signedIn: true },
  ] };
  writeFileSync(file, JSON.stringify(saved));
  const stored = await readAccountsFile(file);
  const prefetched = createAccountStore({ file, stored, now: () => 5 });
  const direct = createAccountStore({ file, now: () => 5 });
  assert.deepEqual(prefetched.snapshot(), direct.snapshot());
  assert.equal(prefetched.active().id, 'acct_00000000000000aa');
  assert.equal(await readAccountsFile(join(dir, 'none.json')), null, 'none is null, so the store does not read again');
  assert.equal(createAccountStore({ file: join(dir, 'none.json'), stored: null }).active().id, 'default');
});

test('screen and snippet capture keep their install APIs on top of the new create APIs', () => {
  const registered = [];
  const profile = { setDisplayMediaRequestHandler: (fn, options) => registered.push([typeof fn, options]) };
  const options = { getContents: () => null, getWindow: () => null, desktopCapturer: {}, Menu: {}, is1904: () => true, onError() {} };
  const allowed = installScreenCapture(profile, options);
  assert.deepEqual(registered, [['function', DISPLAY_MEDIA_OPTIONS]]);
  assert.equal(allowed(null, 'https://1904.ai', true), false);
  const created = createScreenCapture(options);
  let answer = 'unanswered';
  created.handleRequest({ userGesture: false, videoRequested: true }, value => { answer = value; });
  assert.equal(answer, null, 'a capture without a user gesture is refused');

  const channels = [];
  const ipcMain = { handle: name => channels.push(['handle', name]), on: name => channels.push(['on', name]) };
  const deps = { BrowserWindow: class {}, desktopCapturer: {}, nativeImage: {}, screen: {}, getContents: () => null, getWindow: () => null, is1904: () => true, permission: () => 'granted', theme: () => 'dark' };
  const capture = installSnippetCapture({ ipcMain, ...deps });
  assert.deepEqual(channels, [['handle', '1904:snippet-start'], ['on', '1904:snippet-cancel'], ['handle', '1904:snippet-overlay']]);
  assert.deepEqual(Object.keys(capture).sort(), ['cancel', 'overlay', 'start']);
  assert.deepEqual(Object.keys(createSnippetCapture(deps)).sort(), ['cancel', 'overlay', 'start']);
});

test('the dashboard preload reports interactive once the page has loaded and gone idle, from 1904 only', () => {
  const source = readFileSync(join(__dirname, '..', 'dashboard-preload.cjs'), 'utf8');
  const run = ({ origin = 'https://1904.ai', idle = true } = {}) => {
    const sent = [];
    const listeners = new Map();
    const idleCallbacks = [];
    const window = {
      location: { origin },
      addEventListener: (name, fn, options) => listeners.set(name, { fn, options }),
    };
    const context = vm.createContext({
      require: name => {
        assert.equal(name, 'electron');
        return {
          contextBridge: { exposeInMainWorld() {} },
          ipcRenderer: { send: channel => sent.push(channel), invoke: async () => null, on() {} },
        };
      },
      process: { isMainFrame: true, platform: 'darwin' },
      window,
      navigator: { userActivation: { isActive: false } },
      setTimeout: fn => fn(),
      queueMicrotask,
      requestAnimationFrame: () => {},
      MutationObserver: class { observe() {} disconnect() {} },
      Event: class {},
      console,
      ...(idle ? { requestIdleCallback: (fn, options) => idleCallbacks.push({ fn, options }) } : {}),
    });
    vm.runInContext(source, context);
    return { sent, listeners, idleCallbacks };
  };

  const loading = run();
  assert.deepEqual(loading.sent.filter(channel => channel === '1904:dashboard-interactive'), [], 'not before load');
  assert.equal(loading.listeners.get('load').options.once, true);
  loading.listeners.get('load').fn();
  assert.deepEqual(loading.sent.filter(channel => channel === '1904:dashboard-interactive'), [], 'not before the renderer is idle');
  assert.equal(loading.idleCallbacks.length, 1);
  assert.equal(loading.idleCallbacks[0].options.timeout, 3000, 'a busy page still reports within a few seconds');
  loading.idleCallbacks[0].fn();
  assert.deepEqual(loading.sent.filter(channel => channel === '1904:dashboard-interactive'), ['1904:dashboard-interactive']);

  const withoutIdle = run({ idle: false });
  withoutIdle.listeners.get('load').fn();
  assert.deepEqual(withoutIdle.sent.filter(channel => channel === '1904:dashboard-interactive'), ['1904:dashboard-interactive'], 'without idle callbacks it reports after load');

  const elsewhere = run({ origin: 'https://example.com' });
  assert.equal(elsewhere.listeners.size, 0, 'other origins get nothing');
});
