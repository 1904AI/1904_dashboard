// Pure helpers for 1904 Desktop's in-page Find bar. Kept free of Electron so it can be tested with plain Node.

const FIND_BAR_WIDTH = 340;
const FIND_BAR_HEIGHT = 44;
const FIND_BAR_MARGIN = 12;
const FIND_BAR_MIN_WIDTH = 200;

/** The letter a key press names: the typed letter, or on a non-Latin layout the physical key. */
function letter(input) {
  const key = typeof input?.key === 'string' ? input.key : '';
  if (/^[a-z]$/i.test(key)) return key.toLowerCase();
  const code = typeof input?.code === 'string' ? /^Key([A-Z])$/.exec(input.code) : null;
  return code ? code[1].toLowerCase() : '';
}

/**
 * Whether a keyboard event is the platform Find shortcut (Cmd+F on macOS, Ctrl+F elsewhere).
 * Accepts both Electron `before-input-event` inputs (`control`/`meta`/`alt`/`shift`/`isAutoRepeat`)
 * and DOM `KeyboardEvent`-shaped objects (`ctrlKey`/`metaKey`/`altKey`/`shiftKey`/`repeat`).
 */
function isFindShortcut(input, platform) {
  if (!input) return false;
  if ('type' in input && input.type !== 'keyDown' && input.type !== 'keydown') return false;
  if (input.isComposing === true) return false;
  const repeat = input.isAutoRepeat === true || input.repeat === true;
  if (repeat) return false;
  const alt = input.alt === true || input.altKey === true;
  const shift = input.shift === true || input.shiftKey === true;
  if (alt || shift) return false;
  const control = input.control === true || input.ctrlKey === true;
  const meta = input.meta === true || input.metaKey === true;
  const mac = platform === 'darwin';
  if (mac ? !meta || control : !control || meta) return false;
  return letter(input) === 'f';
}

/**
 * Navigation command from a keydown inside the Find bar, or undefined.
 * - 'close': Escape
 * - 'focus': Cmd/Ctrl+F
 * - 'next': Enter, F3, Cmd/Ctrl+G
 * - 'previous': Shift+Enter, Shift+F3, Cmd/Ctrl+Shift+G
 */
function findBarKeyCommand(input, platform) {
  if (!input || input.isComposing === true) return undefined;
  const alt = input.alt === true || input.altKey === true;
  if (alt) return undefined;
  const shift = input.shift === true || input.shiftKey === true;
  const control = input.control === true || input.ctrlKey === true;
  const meta = input.meta === true || input.metaKey === true;
  const mac = platform === 'darwin';
  const mod = mac ? (meta && !control) : (control && !meta);
  const key = typeof input.key === 'string' ? input.key : '';
  if (key === 'Escape' && !control && !meta) return 'close';
  if (key === 'Enter' && !control && !meta) return shift ? 'previous' : 'next';
  if (key === 'F3' && !control && !meta) return shift ? 'previous' : 'next';
  const pressed = letter(input);
  if (mod && pressed === 'g') return shift ? 'previous' : 'next';
  if (mod && !shift && pressed === 'f') return 'focus';
  return undefined;
}

/**
 * Floating top-right bounds for the Find bar inside the main window's contentView.
 * Always clears the 44px title-bar band so it never collides with Windows' titleBarOverlay
 * buttons or the dashboard's task title bar.
 */
function findBarBounds(contentSize, { chromeHeight = 44, margin = FIND_BAR_MARGIN, width = FIND_BAR_WIDTH, height = FIND_BAR_HEIGHT } = {}) {
  const contentWidth = Math.max(0, Number(contentSize?.[0]) || 0);
  const contentHeight = Math.max(0, Number(contentSize?.[1]) || 0);
  const clampedWidth = Math.min(width, Math.max(FIND_BAR_MIN_WIDTH, contentWidth - margin * 2));
  const finalWidth = Math.min(clampedWidth, contentWidth);
  const x = Math.max(0, contentWidth - finalWidth - margin);
  const topOffset = Math.max(0, Number(chromeHeight) || 0);
  const y = Math.min(Math.max(0, contentHeight - height), topOffset + margin);
  return { x: Math.round(x), y: Math.round(y), width: Math.round(finalWidth), height: Math.round(height) };
}

/** Human-readable match counter for the Find bar status region. */
function formatMatchStatus(activeMatchOrdinal, matches, hasQuery) {
  if (!hasQuery) return '';
  const total = Number.isInteger(matches) && matches > 0 ? matches : 0;
  const active = Number.isInteger(activeMatchOrdinal) && activeMatchOrdinal > 0 ? activeMatchOrdinal : 0;
  if (total === 0) return '0 / 0';
  return `${Math.min(active || 1, total)} / ${total}`;
}

module.exports = {
  FIND_BAR_WIDTH,
  FIND_BAR_HEIGHT,
  FIND_BAR_MARGIN,
  isFindShortcut,
  findBarKeyCommand,
  findBarBounds,
  formatMatchStatus,
};
