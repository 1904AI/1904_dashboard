// Warm view pool and quiet background-refresh scheduling for multi-account 1904 Desktop.
// Keeps signed-in account WebContentsViews alive (LRU-capped) so switching accounts is instant,
// and staggers quiet ~60-second refresh pulses to inactive warm views so their UI stays current.
// No Electron imports here: main.cjs owns WebContentsView creation, visibility, and disposal.
// With `waitForInteractive`, no background account is warmed until main.cjs calls markInteractive(), once the
// active dashboard has loaded and gone idle: a second renderer never competes with the first paint or composer.

const MAX_WARM_VIEWS = 4;
const BACKGROUND_REFRESH_INTERVAL_MS = 60_000;
const BACKGROUND_REFRESH_TICK_MS = 10_000;
// After the active dashboard is interactive (or after it loads, without waitForInteractive).
const WARM_STARTUP_DELAY_MS = 4_000;
const WARM_STAGGER_MS = 2_500;

function emptyChromeState() {
  return {
    titleBar: false,
    dashboardTheme: undefined,
    challengeUrl: undefined,
    recovery: undefined,
  };
}

function createAccountViewPool({
  maxWarmViews = MAX_WARM_VIEWS,
  refreshIntervalMs = BACKGROUND_REFRESH_INTERVAL_MS,
  waitForInteractive = false,
  now = Date.now,
} = {}) {
  const cap = Math.max(1, Number.isFinite(maxWarmViews) ? Math.floor(maxWarmViews) : MAX_WARM_VIEWS);
  const interval = Math.max(5_000, Number.isFinite(refreshIntervalMs) ? Math.floor(refreshIntervalMs) : BACKGROUND_REFRESH_INTERVAL_MS);
  const entries = new Map();
  let interactive = !waitForInteractive;

  return {
    maxWarmViews: cap,
    refreshIntervalMs: interval,

    size() {
      return entries.size;
    },

    /** The active dashboard is interactive: background accounts may be warmed from now on. */
    markInteractive() {
      interactive = true;
    },

    isInteractive() {
      return interactive;
    },

    has(accountId) {
      return entries.has(accountId);
    },

    get(accountId) {
      return entries.get(accountId);
    },

    findByContents(contents) {
      if (!contents) return undefined;
      for (const entry of entries.values()) {
        if (entry.contents === contents) return entry;
      }
      return undefined;
    },

    findByPartition(partition) {
      if (!partition) return [];
      const matches = [];
      for (const entry of entries.values()) {
        if (entry.partition === partition) matches.push(entry);
      }
      return matches;
    },

    set(accountId, { partition, view, contents, active = false }) {
      const at = now();
      const entry = {
        accountId,
        partition,
        view,
        contents,
        createdAt: at,
        lastActiveAt: active ? at : 0,
        lastRefreshedAt: at,
        ready: false,
        chromeState: emptyChromeState(),
      };
      entries.set(accountId, entry);
      return entry;
    },

    markActive(accountId) {
      const entry = entries.get(accountId);
      if (!entry) return undefined;
      const at = now();
      entry.lastActiveAt = at;
      entry.lastRefreshedAt = at;
      return entry;
    },

    markInactive(accountId) {
      const entry = entries.get(accountId);
      if (!entry) return undefined;
      const at = now();
      entry.lastActiveAt = at;
      entry.lastRefreshedAt = at;
      return entry;
    },

    markReady(accountId) {
      const entry = entries.get(accountId);
      if (!entry) return undefined;
      entry.ready = true;
      entry.lastRefreshedAt = now();
      return entry;
    },

    markRefreshed(accountId) {
      const entry = entries.get(accountId);
      if (!entry) return undefined;
      entry.lastRefreshedAt = now();
      return entry;
    },

    delete(accountId) {
      const entry = entries.get(accountId);
      if (entry) entries.delete(accountId);
      return entry;
    },

    all() {
      return [...entries.values()];
    },

    inactive(activeId) {
      return [...entries.values()].filter(entry => entry.accountId !== activeId);
    },

    /** Returns excess inactive entries to dispose so pool size stays within `maxWarmViews`. */
    evictable(activeId) {
      if (entries.size <= cap) return [];
      const candidates = [...entries.values()]
        .filter(entry => entry.accountId !== activeId)
        .sort((a, b) => Math.max(a.lastActiveAt, a.createdAt) - Math.max(b.lastActiveAt, b.createdAt));
      return candidates.slice(0, Math.max(0, entries.size - cap));
    },

    /** Picks the single most overdue ready inactive view for a staggered background refresh pulse. */
    nextDueRefresh(activeId) {
      const at = now();
      let selected = null;
      let oldestAge = -1;
      for (const entry of entries.values()) {
        if (entry.accountId === activeId || !entry.ready) continue;
        const lastTouch = Math.max(entry.lastRefreshedAt, entry.lastActiveAt);
        const age = at - lastTouch;
        if (age >= interval && age > oldestAge) {
          oldestAge = age;
          selected = entry;
        }
      }
      return selected;
    },

    /** Picks the next signed-in inactive account to pre-warm while capacity remains. */
    nextAccountToWarm({ accounts, activeId }) {
      if (!interactive || entries.size >= cap || !Array.isArray(accounts)) return null;
      const candidates = accounts
        .filter(account => account && account.id !== activeId && account.signedIn === true && !entries.has(account.id))
        .sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
      return candidates[0] || null;
    },

    clear() {
      const all = [...entries.values()];
      entries.clear();
      return all;
    },
  };
}

module.exports = {
  MAX_WARM_VIEWS,
  BACKGROUND_REFRESH_INTERVAL_MS,
  BACKGROUND_REFRESH_TICK_MS,
  WARM_STARTUP_DELAY_MS,
  WARM_STAGGER_MS,
  emptyChromeState,
  createAccountViewPool,
};
