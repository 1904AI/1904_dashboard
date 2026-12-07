const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const {
  FIND_BAR_HEIGHT,
  FIND_BAR_MARGIN,
  FIND_BAR_WIDTH,
  findBarBounds,
  findBarKeyCommand,
  formatMatchStatus,
  isFindShortcut,
} = require('../find-in-page.cjs');

const root = join(__dirname, '..');
const main = readFileSync(join(root, 'main.cjs'), 'utf8');
const dashboardPreload = readFileSync(join(root, 'dashboard-preload.cjs'), 'utf8');
const findBarHtml = readFileSync(join(root, 'find-bar.html'), 'utf8');
const findBarPreload = readFileSync(join(root, 'find-bar-preload.cjs'), 'utf8');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

test('isFindShortcut matches Cmd+F on macOS and Ctrl+F elsewhere', () => {
  assert.equal(isFindShortcut({ type: 'keyDown', key: 'f', code: 'KeyF', meta: true }, 'darwin'), true);
  assert.equal(isFindShortcut({ type: 'keyDown', key: 'f', code: 'KeyF', control: true }, 'darwin'), false);
  assert.equal(isFindShortcut({ type: 'keyDown', key: 'f', code: 'KeyF', control: true }, 'win32'), true);
  assert.equal(isFindShortcut({ type: 'keyDown', key: 'f', code: 'KeyF', control: true }, 'linux'), true);
  assert.equal(isFindShortcut({ type: 'keyDown', key: 'f', code: 'KeyF', meta: true }, 'win32'), false);
  // DOM KeyboardEvent shape + non-Latin layout
  assert.equal(isFindShortcut({ type: 'keydown', key: 'а', code: 'KeyF', ctrlKey: true }, 'win32'), true);
  assert.equal(isFindShortcut({ type: 'keydown', key: 'F', code: 'KeyF', metaKey: true }, 'darwin'), true);
  // Reject Shift, Alt, repeat, composing, keyUp
  assert.equal(isFindShortcut({ type: 'keyDown', key: 'f', code: 'KeyF', control: true, shift: true }, 'win32'), false);
  assert.equal(isFindShortcut({ type: 'keyDown', key: 'f', code: 'KeyF', control: true, alt: true }, 'win32'), false);
  assert.equal(isFindShortcut({ type: 'keyDown', key: 'f', code: 'KeyF', control: true, isAutoRepeat: true }, 'win32'), false);
  assert.equal(isFindShortcut({ type: 'keydown', key: 'f', code: 'KeyF', ctrlKey: true, isComposing: true }, 'win32'), false);
  assert.equal(isFindShortcut({ type: 'keyUp', key: 'f', code: 'KeyF', control: true }, 'win32'), false);
});

test('findBarKeyCommand maps Escape, Enter, F3, Mod+G and Mod+F', () => {
  assert.equal(findBarKeyCommand({ key: 'Escape' }, 'win32'), 'close');
  assert.equal(findBarKeyCommand({ key: 'Enter' }, 'win32'), 'next');
  assert.equal(findBarKeyCommand({ key: 'Enter', shiftKey: true }, 'win32'), 'previous');
  assert.equal(findBarKeyCommand({ key: 'F3' }, 'win32'), 'next');
  assert.equal(findBarKeyCommand({ key: 'F3', shiftKey: true }, 'win32'), 'previous');
  assert.equal(findBarKeyCommand({ key: 'g', code: 'KeyG', metaKey: true }, 'darwin'), 'next');
  assert.equal(findBarKeyCommand({ key: 'g', code: 'KeyG', metaKey: true, shiftKey: true }, 'darwin'), 'previous');
  assert.equal(findBarKeyCommand({ key: 'g', code: 'KeyG', ctrlKey: true }, 'win32'), 'next');
  assert.equal(findBarKeyCommand({ key: 'f', code: 'KeyF', ctrlKey: true }, 'win32'), 'focus');
  assert.equal(findBarKeyCommand({ key: 'f', code: 'KeyF', metaKey: true }, 'darwin'), 'focus');
  assert.equal(findBarKeyCommand({ key: 'a', code: 'KeyA' }, 'win32'), undefined);
});

test('findBarBounds positions the bar top-right and clamps to small windows', () => {
  assert.deepEqual(findBarBounds([1200, 800], { fullHeight: false, chromeHeight: 44 }), {
    x: 1200 - FIND_BAR_WIDTH - FIND_BAR_MARGIN,
    y: 44 + FIND_BAR_MARGIN,
    width: FIND_BAR_WIDTH,
    height: FIND_BAR_HEIGHT,
  });
  assert.deepEqual(findBarBounds([1200, 800], { fullHeight: true, chromeHeight: 44 }), {
    x: 1200 - FIND_BAR_WIDTH - FIND_BAR_MARGIN,
    y: 44 + FIND_BAR_MARGIN,
    width: FIND_BAR_WIDTH,
    height: FIND_BAR_HEIGHT,
  });
  const narrow = findBarBounds([280, 400], { fullHeight: true, chromeHeight: 44 });
  assert.equal(narrow.width, 256);
  assert.equal(narrow.x, FIND_BAR_MARGIN);
});

test('formatMatchStatus formats empty, zero, and positive match counts', () => {
  assert.equal(formatMatchStatus(0, 0, false), '');
  assert.equal(formatMatchStatus(0, 0, true), '0 / 0');
  assert.equal(formatMatchStatus(2, 7, true), '2 / 7');
  assert.equal(formatMatchStatus(0, 3, true), '1 / 3');
});

test('wiring: main, preloads, HTML and package.json stay in sync and sandbox-safe', () => {
  assert.match(main, /findInPage\(/);
  assert.match(main, /stopFindInPage\('clearSelection'\)/);
  assert.match(main, /contents\.on\('found-in-page'/);
  assert.match(main, /ipcMain\.on\('1904:find-open'/);
  assert.match(main, /ipcMain\.on\('1904:find-query'/);
  assert.match(main, /ipcMain\.on\('1904:find-step'/);
  assert.match(main, /ipcMain\.on\('1904:find-close'/);
  assert.match(dashboardPreload, /if \(!event\.defaultPrevented\) ipcRenderer\.send\('1904:find-open'\);/);
  // Sandboxed preloads must not require local files
  assert.doesNotMatch(findBarPreload, /require\(['"]\.\//);
  assert.doesNotMatch(dashboardPreload, /require\(['"]\.\//);
  assert.match(findBarHtml, /default-src 'none'/);
  assert.match(findBarHtml, /id="find-input"/);
  assert.ok(pkg.build.files.includes('find-bar.html'), 'find-bar.html is packaged');
  assert.match(pkg.scripts.check, /find-in-page\.cjs/);
  assert.match(pkg.scripts.check, /find-bar-preload\.cjs/);
});
