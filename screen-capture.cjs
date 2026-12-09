// Source selection stays in the main process. The page never receives a source list or an automatic grant.

// Options for session.setDisplayMediaRequestHandler. main.cjs registers its own forwarding handler with the same
// options before this module is loaded; test/startup-order.test.cjs keeps the two in step.
const DISPLAY_MEDIA_OPTIONS = Object.freeze({ useSystemPicker: true });

// The permission rule and the display-media request handler for one session.
function createScreenCapture({ getContents, getWindow, desktopCapturer, Menu, is1904, onError, platform = process.platform }) {
  let picking = false;
  const escapeLabel = text => (platform === 'darwin' ? String(text) : String(text).replaceAll('&', '&&'));
  const allowed = (contents, origin, isMainFrame) => Boolean(
    contents && contents === getContents() && !contents.isDestroyed() &&
    isMainFrame && is1904(contents.getURL()) && is1904(origin),
  );
  const handleRequest = (request, callback) => {
    const contents = getContents();
    const frame = request.frame;
    const initialUrl = frame?.url;
    const current = () => allowed(contents, request.securityOrigin, frame && frame === contents?.mainFrame) &&
      frame.url === initialUrl;
    if (picking || !request.userGesture || !request.videoRequested || request.audioRequested || !current()) {
      callback(null);
      return;
    }
    picking = true;
    let answered = false;
    const finish = source => {
      if (answered) return;
      answered = true;
      picking = false;
      // A navigation or window close while the picker was open revokes the request.
      try { callback(source && current() ? { video: source } : null); } catch {}
    };
    void desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } }).then(sources => {
      if (!current()) { finish(); return; }
      const win = getWindow();
      if (!win || win.isDestroyed() || !sources.length) { finish(); return; }
      const group = (label, prefix) => ({
        label,
        submenu: sources.filter(source => source.id.startsWith(prefix)).map(source => ({
          label: escapeLabel(source.name), click: () => finish(source),
        })),
      });
      const groups = [group('Screens', 'screen:'), group('Windows', 'window:')].filter(item => item.submenu.length);
      Menu.buildFromTemplate([
        { label: 'Choose what to attach', enabled: false },
        ...groups, { type: 'separator' }, { label: 'Cancel', click: () => finish() },
      ]).popup({ window: win, callback: () => finish() });
    }).catch(() => {
      finish();
      onError();
    });
  };
  return { allowed, handleRequest };
}

function installScreenCapture(profile, options) {
  const { allowed, handleRequest } = createScreenCapture(options);
  profile.setDisplayMediaRequestHandler(handleRequest, DISPLAY_MEDIA_OPTIONS);
  return allowed;
}

module.exports = { DISPLAY_MEDIA_OPTIONS, createScreenCapture, installScreenCapture };
