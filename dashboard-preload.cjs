const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame && window.location.origin === 'https://1904.ai') {
  // What the mounted page last asked for. In-page navigation replays it, including Settings overlays;
  // the main process still restricts task keys to Agents routes.
  let titleBarWanted = false;
  // The same for the tab keys: whether Ctrl/Cmd+T, Ctrl/Cmd+W and Ctrl+Tab should drive the task's tabs now.
  let tabKeysWanted = false;
  const TAB_COMMANDS = ['new', 'close', 'next', 'previous'];
  const tabCommandListeners = new Set();
  const openTaskListeners = new Set();
  const accountsListeners = new Set();
  const backgroundRefreshListeners = new Set();
  const syncOpenTaskReady = () => {
    ipcRenderer.send('1904:task-navigation-ready', openTaskListeners.size > 0);
  };
  contextBridge.exposeInMainWorld('desktop1904', {
    snippet: {
      capture: requestId => navigator.userActivation.isActive
        ? ipcRenderer.invoke('1904:snippet-start', requestId) : Promise.resolve(null),
      cancel: requestId => ipcRenderer.send('1904:snippet-cancel', requestId),
    },
    notifyTask: item => ipcRenderer.invoke('1904:task-notification', item),
    onOpenTask: listener => {
      if (typeof listener !== 'function') return () => {};
      const entry = { listener };
      openTaskListeners.add(entry);
      syncOpenTaskReady();
      return () => {
        openTaskListeners.delete(entry);
        syncOpenTaskReady();
      };
    },
    onBackgroundRefresh: listener => {
      if (typeof listener !== 'function') return () => {};
      const entry = { listener };
      backgroundRefreshListeners.add(entry);
      return () => { backgroundRefreshListeners.delete(entry); };
    },
    // Multi-account switching: each account lives in its own isolated Electron partition.
    // The page can read account display info, report the signed-in profile, and ask Desktop
    // to add, switch, or remove accounts (gated by real user input in main.cjs).
    accounts: {
      state: () => ipcRenderer.invoke('1904:accounts-state'),
      sync: profile => ipcRenderer.invoke('1904:accounts-sync', {
        userId: profile?.userId, email: profile?.email, name: profile?.name, workspaceName: profile?.workspaceName,
      }),
      markSignedOut: () => ipcRenderer.send('1904:accounts-signed-out'),
      switch: id => ipcRenderer.invoke('1904:accounts-switch', id),
      add: () => ipcRenderer.invoke('1904:accounts-add'),
      remove: id => ipcRenderer.invoke('1904:accounts-remove', id),
      onChange: listener => {
        if (typeof listener !== 'function') return () => {};
        const entry = { listener };
        accountsListeners.add(entry);
        return () => { accountsListeners.delete(entry); };
      },
    },
    taskTitleBar: {
      platform: process.platform === 'darwin' ? 'macos' : 'windows',
      setActive: active => {
        if (typeof active !== 'boolean') return;
        titleBarWanted = active;
        ipcRenderer.send('1904:task-title-bar', active);
      },
      showAppMenu: coords => ipcRenderer.send('1904:task-title-bar-menu',
        coords && Number.isFinite(coords.x) && Number.isFinite(coords.y) ? { x: coords.x, y: coords.y } : undefined),
    },
    // Task tabs: the page says when the tab keys apply, and hears which of four commands was pressed.
    // Nothing else crosses: no key events, no other keys, nothing from Electron.
    taskTabs: {
      setActive: active => {
        if (typeof active !== 'boolean') return;
        tabKeysWanted = active;
        ipcRenderer.send('1904:task-tab-keys', active);
      },
      onCommand: listener => {
        if (typeof listener !== 'function') return () => {};
        const entry = { listener };
        tabCommandListeners.add(entry);
        return () => { tabCommandListeners.delete(entry); };
      },
    },
    // Use My Computer: whether this computer is connected or paused, and ways to start connecting it
    // or start away mode for a task (the person answers every question natively). Nothing here can
    // run a command, answer a request, read output, or end the person's control.
    browser: {
      state: () => ipcRenderer.invoke('1904:browser-state'),
      setPreference: value => ipcRenderer.invoke('1904:browser-preference', value),
      setup: () => ipcRenderer.invoke('1904:browser-setup'),
      execute: input => ipcRenderer.invoke('1904:browser-execute', {appId:input?.appId,taskId:input?.taskId,taskTab:input?.taskTab,session:input?.session,requestId:input?.requestId}),
      focus: input => ipcRenderer.invoke('1904:browser-focus', {appId:input?.appId,taskId:input?.taskId,taskTab:input?.taskTab,session:input?.session}),
      release: input => ipcRenderer.invoke('1904:browser-release', {appId:input?.appId,taskId:input?.taskId,taskTab:input?.taskTab,session:input?.session}),
    },
    computer: {
      state: () => ipcRenderer.invoke('1904:computer-state'),
      connect: () => ipcRenderer.invoke('1904:computer-connect'),
      disconnect: () => ipcRenderer.invoke('1904:computer-disconnect'),
      away: task => ipcRenderer.invoke('1904:computer-away', {
        taskId: task?.taskId, appId: task?.appId, taskTitle: task?.taskTitle,
      }),
      showActivity: () => ipcRenderer.send('1904:computer-activity'),
      // Opens 1904 Desktop's own window for an app's deploy commands. The page cannot read or change them.
      deploys: appId => ipcRenderer.send('1904:computer-deploys', typeof appId === 'string' ? appId : undefined),
      // Non-secret list of apps configured to deploy from this computer (never commands, host, or secrets).
      deployRecipes: () => ipcRenderer.invoke('1904:computer-deploy-recipes'),
      // Pause from Settings. Pausing happens at once; turning it off asks the person in Desktop's own dialog first.
      setPaused: paused => typeof paused === 'boolean' ? ipcRenderer.invoke('1904:computer-pause', paused) : Promise.resolve(null),
    },
    // 1904 Desktop itself, for Settings → 1904 Desktop: its version and whether an update is waiting, and a way to
    // start the Help menu's update check. Desktop answers that in its own dialog; nothing comes back to the page.
    app: {
      info: () => ipcRenderer.invoke('1904:app-info'),
      checkForUpdates: () => ipcRenderer.send('1904:app-check-updates'),
    },
    // Non-sensitive OS and hardware model only, read by the dashboard only when the person enabled
    // opt-in product usage tracking in Settings → General.
    deviceInfo: () => ipcRenderer.invoke('1904:device-info'),
  });
  ipcRenderer.on('1904:resume', () => window.dispatchEvent(new Event('shipt:retry-connection')));
  ipcRenderer.on('1904:background-refresh', () => {
    window.dispatchEvent(new Event('shipt:background-refresh'));
    for (const { listener } of [...backgroundRefreshListeners]) {
      try {
        listener();
      } catch (error) {
        console.error(error);
      }
    }
  });
  ipcRenderer.on('1904:task-title-bar-replay', () => {
    ipcRenderer.send('1904:task-title-bar', titleBarWanted);
    ipcRenderer.send('1904:task-tab-keys', tabKeysWanted);
    if (openTaskListeners.size > 0) syncOpenTaskReady();
  });
  ipcRenderer.on('1904:task-tab-command', (_event, command) => {
    if (!TAB_COMMANDS.includes(command)) return;
    for (const { listener } of [...tabCommandListeners]) {
      try {
        listener(command);
      } catch (error) {
        console.error(error);
      }
    }
  });
  ipcRenderer.on('1904:open-task', (_event, targetPath) => {
    if (typeof targetPath !== 'string' || !targetPath.startsWith('/agents?')) return;
    for (const { listener } of [...openTaskListeners]) {
      try {
        listener(targetPath);
      } catch (error) {
        console.error(error);
      }
    }
  });
  ipcRenderer.on('1904:accounts-changed', (_event, state) => {
    if (!state || typeof state !== 'object') return;
    for (const { listener } of [...accountsListeners]) {
      try {
        listener(state);
      } catch (error) {
        console.error(error);
      }
    }
  });
  // Once the page has loaded and the renderer has first gone idle (hydrated, so the composer takes keystrokes),
  // 1904 Desktop starts its background work: updates, Use My Computer and warming other accounts. Carries nothing.
  // A preload runs at document start, so 'load' is always still ahead.
  window.addEventListener('load', () => {
    const send = () => ipcRenderer.send('1904:dashboard-interactive');
    if (typeof requestIdleCallback === 'function') requestIdleCallback(send, { timeout: 3000 });
    else setTimeout(send, 0);
  }, { once: true });
  // In-page Find fallback: when the dashboard declines Ctrl/Cmd+F (e.g. New Task, evidence panel,
  // overview, or Settings), open 1904 Desktop's own Find bar after synchronous page handlers run.
  window.addEventListener('keydown', event => {
    if (event.isComposing || event.repeat || event.altKey || event.shiftKey) return;
    const mac = process.platform === 'darwin';
    if (mac ? (!event.metaKey || event.ctrlKey) : (!event.ctrlKey || event.metaKey)) return;
    const key = typeof event.key === 'string' ? event.key : '';
    const isF = /^[f]$/i.test(key) || event.code === 'KeyF';
    if (!isF) return;
    queueMicrotask(() => {
      if (!event.defaultPrevented) ipcRenderer.send('1904:find-open');
    });
  });
  window.addEventListener('DOMContentLoaded', () => {
    let previousTheme;
    let scheduled = false;
    let observedRoot = null;
    const attrObserver = new MutationObserver(() => scheduleRead());
    const mountObserver = new MutationObserver(() => scheduleRead());
    const bindRoot = () => {
      const root = document.querySelector('.shipt-product[data-dashboard-theme]');
      if (root === observedRoot) return root;
      attrObserver.disconnect();
      observedRoot = root || null;
      if (observedRoot) {
        // Once mounted, observe only the root's theme attribute instead of every DOM mutation in the document.
        mountObserver.disconnect();
        attrObserver.observe(observedRoot, { attributes: true, attributeFilter: ['data-dashboard-theme'] });
      } else if (document.body) {
        mountObserver.observe(document.body, { subtree: true, childList: true });
      }
      return observedRoot;
    };
    const readTheme = () => {
      scheduled = false;
      if (observedRoot && !observedRoot.isConnected) observedRoot = null;
      const root = bindRoot();
      const value = root?.dataset.dashboardTheme;
      const theme = value === 'dark' || value === 'light' ? value : null;
      if (theme === previousTheme) return;
      previousTheme = theme;
      ipcRenderer.send('1904:dashboard-theme', theme);
    };
    const scheduleRead = () => {
      if (!scheduled) {
        scheduled = true;
        requestAnimationFrame(readTheme);
      }
    };
    readTheme();
  });
}
