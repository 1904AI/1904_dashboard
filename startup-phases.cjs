'use strict';
// Startup phases for 1904 Desktop's main process. Only what the main window and the active dashboard need is
// loaded before the window shows; everything else is loaded on first use (lazy) or once the dashboard says it
// is interactive (the startup gate). No Electron imports, so the scheduling is tested with plain Node.

const LOADED = Symbol('1904.lazy.loaded');

/**
 * A stand-in for a module (or any object) that is created on first property access, so `name.member(...)`
 * call sites stay as they were. A load that throws is retried on the next access.
 */
function lazy(load) {
  let value;
  let loaded = false;
  const current = () => {
    if (!loaded) {
      value = load();
      loaded = true;
    }
    return value;
  };
  return new Proxy(Object.create(null), {
    get: (_target, key) => (key === LOADED ? loaded : Reflect.get(current(), key)),
    has: (_target, key) => key in current(),
    set: () => { throw new TypeError('A lazily loaded module is read-only.'); },
  });
}

/** Whether a `lazy()` stand-in has been loaded yet, without loading it. */
function isLoaded(stand) {
  return stand?.[LOADED] === true;
}

/**
 * Background work that waits until the active dashboard is interactive. `open()` runs every queued task, one
 * per macrotask so input and IPC are handled between them; tasks added after that run the same way at once.
 * `arm()` opens it anyway after `fallbackMs`, for a dashboard that never loads (offline, recovering).
 */
function createStartupGate({
  fallbackMs = 10_000,
  schedule = fn => setImmediate(fn),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onError = (name, error) => console.warn(`1904 Desktop could not start ${name}:`, error?.message),
} = {}) {
  let opened = false;
  let openedBy;
  let timer;
  let draining = false;
  const queue = [];

  function drain() {
    const task = queue.shift();
    if (!task) {
      draining = false;
      return;
    }
    try {
      task.fn();
    } catch (error) {
      onError(task.name, error);
    }
    schedule(drain);
  }

  function kick() {
    if (draining || !queue.length) return;
    draining = true;
    schedule(drain);
  }

  const gate = {
    isOpen: () => opened,
    /** 'interactive', 'fallback' or whatever opened it; undefined while closed. */
    openedBy: () => openedBy,
    whenOpen(name, fn) {
      queue.push({ name, fn });
      if (opened) kick();
    },
    arm() {
      if (opened || timer) return;
      timer = setTimer(() => { timer = undefined; gate.open('fallback'); }, fallbackMs);
      timer?.unref?.();
    },
    open(reason = 'interactive') {
      if (opened) return false;
      opened = true;
      openedBy = reason;
      if (timer) clearTimer(timer);
      timer = undefined;
      kick();
      return true;
    },
  };
  return gate;
}

/**
 * An `ipcMain` look-alike whose handlers first make sure a subsystem is running, so a feature started after the
 * dashboard is interactive still answers its first request the way it always did.
 */
function onDemandIpc(ipc, ensure) {
  return {
    handle: (channel, handler) => ipc.handle(channel, (...args) => {
      ensure();
      return handler(...args);
    }),
    on: (channel, listener) => ipc.on(channel, (...args) => {
      ensure();
      listener(...args);
    }),
  };
}

module.exports = { lazy, isLoaded, createStartupGate, onDemandIpc };
