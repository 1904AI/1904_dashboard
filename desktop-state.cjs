const { readFileSync, renameSync, writeFileSync } = require('node:fs');
const { readFile } = require('node:fs/promises');

function parseState(text) {
  const value = JSON.parse(text);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function unreadable(error) {
  if (error.code !== 'ENOENT') console.warn('1904 Desktop could not read window preferences.');
  return {};
}

function readState(file) {
  try {
    return parseState(readFileSync(file, 'utf8'));
  } catch (error) {
    return unreadable(error);
  }
}

/** readState without blocking: main.cjs starts it before the app is ready, so the first window never waits on disk. */
async function readStateAsync(file) {
  try {
    return parseState(await readFile(file, 'utf8'));
  } catch (error) {
    return unreadable(error);
  }
}

function saveState(file, state) {
  try {
    writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600 });
    renameSync(file + '.tmp', file);
  } catch {
    console.warn('1904 Desktop could not save window preferences.');
  }
}

function windowOptions(saved, displays, primary, minimum) {
  const valid = saved && ['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(saved[key])) &&
    saved.width > 0 && saved.height > 0;
  const overlap = ({ workArea: area }) => Math.max(0, Math.min(area.x + area.width, saved.x + saved.width) - Math.max(area.x, saved.x)) *
    Math.max(0, Math.min(area.y + area.height, saved.y + saved.height) - Math.max(area.y, saved.y));
  const display = valid ? displays.reduce((best, current) => overlap(current) > overlap(best) ? current : best, primary) : primary;
  const { x, y, width, height } = display.workArea;
  const minWidth = Math.min(minimum.width, width);
  const minHeight = Math.min(minimum.height, height);
  const fittedWidth = Math.max(minWidth, Math.min(valid ? saved.width : 1440, width));
  const fittedHeight = Math.max(minHeight, Math.min(valid ? saved.height : 960, height));
  return {
    width: fittedWidth, height: fittedHeight, minWidth, minHeight,
    x: valid && overlap(display) > 0 ? Math.max(x, Math.min(saved.x, x + width - fittedWidth)) : x + Math.floor((width - fittedWidth) / 2),
    y: valid && overlap(display) > 0 ? Math.max(y, Math.min(saved.y, y + height - fittedHeight)) : y + Math.floor((height - fittedHeight) / 2),
  };
}

module.exports = { readState, readStateAsync, saveState, windowOptions };
