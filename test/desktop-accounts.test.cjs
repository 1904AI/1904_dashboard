const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  DEFAULT_ACCOUNT_ID,
  DEFAULT_PARTITION,
  MAX_ACCOUNTS,
  accountInitials,
  accountLabel,
  createAccountStore,
  isAccountId,
  partitionForAccount,
} = require('../desktop-accounts.cjs');
const {
  MAX_WARM_VIEWS,
  BACKGROUND_REFRESH_INTERVAL_MS,
  createAccountViewPool,
} = require('../desktop-account-views.cjs');
const { createDesktopBrowserBridge } = require('../browser-bridge.cjs');
const { startSignIn } = require('../desktop-links.cjs');

function tempFile() {
  const dir = mkdtempSync(path.join(os.tmpdir(), '1904-accounts-'));
  return { dir, file: path.join(dir, 'accounts.json'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('starts with the legacy default partition and never exposes partitions in snapshot', () => {
  const tmp = tempFile();
  try {
    let t = 1000;
    const store = createAccountStore({ file: tmp.file, now: () => ++t });
    assert.equal(store.active().id, DEFAULT_ACCOUNT_ID);
    assert.equal(store.active().partition, DEFAULT_PARTITION);
    const snap = store.snapshot();
    assert.equal(snap.activeId, DEFAULT_ACCOUNT_ID);
    assert.equal(snap.canAdd, true);
    assert.equal(snap.accounts.length, 1);
    assert.equal('partition' in snap.accounts[0], false);
  } finally {
    tmp.cleanup();
  }
});

test('supports adding accounts, one-click switching, persistence, and pruning abandoned adds', () => {
  const tmp = tempFile();
  try {
    let t = 1000;
    let seq = 0;
    const store = createAccountStore({
      file: tmp.file,
      now: () => ++t,
      randomId: () => `acct_${String(++seq).padStart(16, '0')}`,
    });

    const syncedA = store.syncActive({ userId: 'u_alice', email: 'alice@example.com', name: 'Alice Smith', workspaceName: 'Acme' });
    assert.equal(syncedA.changed, true);
    assert.equal(store.active().email, 'alice@example.com');

    // Start adding account 2
    const addedB = store.beginAdd();
    assert.equal(addedB.ok, true);
    assert.equal(addedB.account.id, 'acct_0000000000000001');
    assert.equal(addedB.account.partition, 'persist:1904-agents-acct_0000000000000001');
    assert.equal(store.active().id, addedB.account.id);

    // Sync account 2
    store.syncActive({ userId: 'u_bob', email: 'bob@studio.dev', name: 'Bob Jones', workspaceName: 'Studio' });
    assert.equal(store.snapshot().accounts.length, 2);

    // One-click switch back to Alice
    const back = store.switchTo(DEFAULT_ACCOUNT_ID);
    assert.equal(back.ok, true);
    assert.equal(back.changed, true);
    assert.equal(back.account.email, 'alice@example.com');
    assert.deepEqual(back.removedPartitions, []);

    // Start adding account 3, then abandon by switching to Bob: empty pending slot is pruned
    const pendingC = store.beginAdd();
    assert.equal(pendingC.ok, true);
    assert.equal(store.snapshot().accounts.length, 3);
    const toBob = store.switchTo(addedB.account.id);
    assert.equal(toBob.ok, true);
    assert.equal(toBob.changed, true);
    assert.deepEqual(toBob.removedPartitions, [pendingC.account.partition]);
    assert.equal(store.snapshot().accounts.length, 2);

    // Persists across restarts
    const reloaded = createAccountStore({ file: tmp.file, now: () => ++t });
    assert.equal(reloaded.active().id, addedB.account.id);
    assert.equal(reloaded.snapshot().accounts.length, 2);
    assert.equal(reloaded.partitionForEmail('ALICE@example.com'), DEFAULT_PARTITION);
    assert.equal(reloaded.partitionForEmail('bob@studio.dev'), addedB.account.partition);
  } finally {
    tmp.cleanup();
  }
});

test('deduplicates when adding an account that is already saved', () => {
  const tmp = tempFile();
  try {
    let t = 2000;
    let seq = 0;
    const store = createAccountStore({
      file: tmp.file,
      now: () => ++t,
      randomId: () => `acct_${String(++seq).padStart(16, '0')}`,
    });

    store.syncActive({ userId: 'u_alice', email: 'alice@example.com', name: 'Alice' });
    const pending = store.beginAdd();
    const dup = store.syncActive({ userId: 'u_alice', email: 'alice@example.com', name: 'Alice Updated' });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.active.id, DEFAULT_ACCOUNT_ID);
    assert.equal(dup.active.name, 'Alice Updated');
    assert.deepEqual(dup.removedPartitions, [pending.account.partition]);
    assert.equal(store.snapshot().accounts.length, 1);

    // When the earlier duplicate was signed out, keep the freshly signed-in slot and drop the stale one
    store.markSignedOut(DEFAULT_ACCOUNT_ID);
    const fresh = store.beginAdd();
    const reauthed = store.syncActive({ userId: 'u_alice', email: 'alice@example.com', name: 'Alice Fresh' });
    assert.equal(reauthed.deduplicated, false);
    assert.equal(reauthed.active.id, fresh.account.id);
    assert.equal(reauthed.active.signedIn, true);
    assert.deepEqual(reauthed.removedPartitions, [DEFAULT_PARTITION]);
    assert.equal(store.snapshot().accounts.length, 1);
  } finally {
    tmp.cleanup();
  }
});

test('enforces max accounts, removes accounts cleanly, and sanitizes tampered disk state', () => {
  const tmp = tempFile();
  try {
    let t = 3000;
    let seq = 0;
    const store = createAccountStore({
      file: tmp.file,
      now: () => ++t,
      randomId: () => `acct_${String(++seq).padStart(16, '0')}`,
    });

    store.syncActive({ userId: 'u_0', email: 'u0@example.com', name: 'User 0' });
    for (let i = 1; i < MAX_ACCOUNTS; i++) {
      const added = store.beginAdd();
      assert.equal(added.ok, true);
      store.syncActive({ userId: `u_${i}`, email: `u${i}@example.com`, name: `User ${i}` });
    }
    assert.equal(store.snapshot().canAdd, false);
    assert.deepEqual(store.beginAdd(), { ok: false, reason: 'limit' });

    // Remove active account -> switches to most recently used remaining account
    const activeBefore = store.active();
    const removed = store.remove(activeBefore.id);
    assert.equal(removed.ok, true);
    assert.equal(removed.switched, true);
    assert.deepEqual(removed.removedPartitions, [activeBefore.partition]);
    assert.notEqual(store.active().id, activeBefore.id);

    // Tampered disk file: rejects invalid ids and strips control characters
    writeFileSync(tmp.file, JSON.stringify({
      version: 1,
      activeId: '../evil',
      accounts: [
        { id: '../evil', partition: 'persist:hacked', email: 'evil@example.com', signedIn: true },
        { id: 'default', partition: 'persist:override-ignored', userId: 'u_safe', email: 'safe@example.com', name: 'Safe\u0007\nName', signedIn: true },
      ],
    }));
    const safeStore = createAccountStore({ file: tmp.file, now: () => ++t });
    assert.equal(safeStore.snapshot().accounts.length, 1);
    assert.equal(safeStore.active().id, DEFAULT_ACCOUNT_ID);
    assert.equal(safeStore.active().partition, DEFAULT_PARTITION);
    assert.equal(safeStore.active().name, 'Safe Name');
    assert.equal(isAccountId('../evil'), false);
    assert.throws(() => partitionForAccount('../evil'));
  } finally {
    tmp.cleanup();
  }
});

test('account labels, initials, addAccount sign-in link, and browser bridge resetLease', () => {
  assert.equal(accountLabel({ name: 'Alice Smith', email: 'alice@example.com', signedIn: true }), 'Alice Smith');
  assert.equal(accountLabel({ name: '', email: 'bob@studio.dev', signedIn: true }), 'bob');
  assert.equal(accountLabel({ name: '', email: '', signedIn: false }), 'Add account');
  assert.equal(accountInitials({ name: 'Alice Smith' }), 'AS');
  assert.equal(accountInitials({ email: 'bob@studio.dev' }), 'BO');

  const signIn = startSignIn('https://1904.ai', { addAccount: true });
  const parsed = new URL(signIn.url);
  assert.equal(parsed.pathname, '/desktop/sign-in');
  assert.equal(parsed.searchParams.get('addAccount'), '1');

  const tmp = tempFile();
  try {
    const bridge = createDesktopBrowserBridge({
      file: path.join(tmp.dir, 'browser-settings.json'),
      fetch: async () => new Response('{}'),
      origin: 'https://1904.ai',
      confirm: async () => true,
    });
    assert.equal(typeof bridge.resetLease, 'function');
    assert.doesNotThrow(() => bridge.resetLease());
  } finally {
    tmp.cleanup();
  }
});

test('main.cjs wires multi-account partition isolation, warm view pooling, background refresh, input gates, and resetLease', () => {
  const main = readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
  const preload = readFileSync(path.join(__dirname, '..', 'dashboard-preload.cjs'), 'utf8');
  assert.match(main, /require\('\.\/desktop-accounts\.cjs'\)/);
  assert.match(main, /require\('\.\/desktop-account-views\.cjs'\)/);
  assert.match(main, /ipcMain\.handle\('1904:accounts-switch'/);
  assert.match(main, /ipcMain\.handle\('1904:accounts-add'/);
  assert.match(main, /ipcMain\.handle\('1904:accounts-remove'/);
  assert.match(main, /desktopBrowserBridge\?\.resetLease\(\)/);
  assert.match(main, /clearPartitions\(/);
  assert.match(main, /1904:background-refresh/);
  assert.match(main, /accountViews\.findByPartition\(/);
  assert.match(main, /accountStore\.syncAccount\(/);
  assert.match(preload, /1904:background-refresh/);
  assert.match(preload, /shipt:background-refresh/);
  assert.match(preload, /onBackgroundRefresh:/);
});

test('syncAccount updates background warm account metadata without changing active account', () => {
  const tmp = tempFile();
  try {
    let t = 4000;
    let seq = 0;
    const store = createAccountStore({
      file: tmp.file,
      now: () => ++t,
      randomId: () => `acct_${String(++seq).padStart(16, '0')}`,
    });
    store.syncActive({ userId: 'u_alice', email: 'alice@example.com', name: 'Alice', workspaceName: 'Acme' });
    const bob = store.beginAdd();
    store.syncActive({ userId: 'u_bob', email: 'bob@studio.dev', name: 'Bob', workspaceName: 'Studio' });
    assert.equal(store.active().id, bob.account.id);

    // Background sync for inactive Alice updates her workspace name without stealing activeId.
    const bg = store.syncAccount(DEFAULT_ACCOUNT_ID, { userId: 'u_alice', email: 'alice@example.com', name: 'Alice S.', workspaceName: 'Acme Pro' });
    assert.equal(bg.changed, true);
    assert.equal(store.active().id, bob.account.id);
    assert.equal(store.get(DEFAULT_ACCOUNT_ID).workspaceName, 'Acme Pro');
    assert.equal(store.get(DEFAULT_ACCOUNT_ID).name, 'Alice S.');

    // Colliding identity from an inactive slot is ignored without disturbing active account.
    const collide = store.syncAccount(DEFAULT_ACCOUNT_ID, { userId: 'u_bob', email: 'bob@studio.dev', name: 'Impostor' });
    assert.equal(collide.changed, false);
    assert.equal(store.active().id, bob.account.id);
    assert.equal(store.get(DEFAULT_ACCOUNT_ID).email, 'alice@example.com');

    // records() exposes partition and lastUsedAt for main-process scheduling while snapshot() never exposes partition.
    assert.equal(store.records().length, 2);
    assert.equal(store.records()[0].partition, DEFAULT_PARTITION);
    assert.equal('partition' in store.snapshot().accounts[0], false);
  } finally {
    tmp.cleanup();
  }
});

test('account view pool enforces LRU cap, staggers 60s background refreshes, and picks signed-in warm candidates', () => {
  let clock = 100_000;
  const pool = createAccountViewPool({
    maxWarmViews: 3,
    refreshIntervalMs: BACKGROUND_REFRESH_INTERVAL_MS,
    now: () => clock,
  });
  assert.equal(MAX_WARM_VIEWS, 4);
  assert.equal(BACKGROUND_REFRESH_INTERVAL_MS, 60_000);

  const cA = { id: 'cA' };
  const cB = { id: 'cB' };
  const cC = { id: 'cC' };
  const cD = { id: 'cD' };

  pool.set('default', { partition: DEFAULT_PARTITION, view: { id: 'vA' }, contents: cA, active: true });
  pool.markReady('default');
  clock += 1_000;
  pool.set('acct_0000000000000001', { partition: 'persist:1904-agents-acct_0000000000000001', view: { id: 'vB' }, contents: cB, active: false });
  pool.markReady('acct_0000000000000001');
  clock += 1_000;
  pool.set('acct_0000000000000002', { partition: 'persist:1904-agents-acct_0000000000000002', view: { id: 'vC' }, contents: cC, active: false });
  // Not ready yet: must not be selected for background refresh.
  assert.equal(pool.findByContents(cB).accountId, 'acct_0000000000000001');
  assert.equal(pool.findByPartition(DEFAULT_PARTITION).length, 1);

  // Before 60s elapses, nothing is due.
  clock += 58_000;
  assert.equal(pool.nextDueRefresh('default'), null);

  // Past 60s, ready inactive acct_1 is due (active default is never due, unready acct_2 is skipped).
  clock += 5_000;
  const due1 = pool.nextDueRefresh('default');
  assert.equal(due1?.accountId, 'acct_0000000000000001');
  pool.markRefreshed(due1.accountId);
  assert.equal(pool.nextDueRefresh('default'), null);

  // Mark acct_2 ready, advance past interval: acct_2 becomes due; if both are due, picks the oldest one.
  pool.markReady('acct_0000000000000002');
  clock += 65_000;
  const dueOldest = pool.nextDueRefresh('default');
  assert.equal(dueOldest?.accountId, 'acct_0000000000000001');
  pool.markRefreshed('acct_0000000000000001');
  assert.equal(pool.nextDueRefresh('default')?.accountId, 'acct_0000000000000002');

  // Adding a 4th view over cap=3 evicts the oldest inactive view (never the active view).
  clock += 1_000;
  pool.markActive('acct_0000000000000002');
  clock += 1_000;
  pool.set('acct_0000000000000003', { partition: 'persist:1904-agents-acct_0000000000000003', view: { id: 'vD' }, contents: cD, active: true });
  const evicted = pool.evictable('acct_0000000000000003');
  assert.equal(evicted.length, 1);
  assert.equal(evicted[0].accountId, 'default');
  assert.notEqual(evicted[0].accountId, 'acct_0000000000000003');
  pool.delete(evicted[0].accountId);

  // nextAccountToWarm stops when pool is at cap and picks most-recently-used signed-in account when below cap.
  const accounts = [
    { id: 'acct_0000000000000003', signedIn: true, lastUsedAt: 500 },
    { id: 'acct_0000000000000002', signedIn: true, lastUsedAt: 400 },
    { id: 'default', signedIn: true, lastUsedAt: 350 },
    { id: 'acct_0000000000000004', signedIn: false, lastUsedAt: 999 },
    { id: 'acct_0000000000000005', signedIn: true, lastUsedAt: 200 },
  ];
  assert.equal(pool.nextAccountToWarm({ accounts, activeId: 'acct_0000000000000003' }), null);
  pool.delete('acct_0000000000000001');
  assert.equal(pool.nextAccountToWarm({ accounts, activeId: 'acct_0000000000000003' })?.id, 'default');
});

test('chrome.html places the native title-bar account switcher next to the app menu on the left', () => {
  const chrome = readFileSync(path.join(__dirname, '..', 'chrome.html'), 'utf8');
  assert.doesNotMatch(chrome, /#account-switcher\s*\{[^}]*margin-left:\s*auto/, 'account switcher should stay beside the app menu instead of jumping to the far right');
  const appMenuIndex = chrome.indexOf('id="app-menu"');
  const switcherIndex = chrome.indexOf('id="account-switcher"');
  const activityIndex = chrome.indexOf('id="computer-activity"');
  assert.ok(appMenuIndex > 0 && switcherIndex > appMenuIndex && switcherIndex < activityIndex, 'account switcher sits immediately after the app menu button');
});
