const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'media', 'panel.js'), 'utf8').replace(/\r\n/g, '\n');
const part = src.match(/const FULL_SLOT_MS[\s\S]*?\n {2}}\n/)[0];
const slotSizes = new Function(`${part}; return slotSizes;`)();
const H = 3600000;
const slot = (hours) => ({ start: 0, end: hours * H });

test('a window is as long as its share of 5 hours', () => {
  const { share, units } = slotSizes([[slot(2), slot(5), slot(5), slot(1)]]);
  assert.deepEqual(share, [[0.4, 1, 1, 0.2]]);
  assert.ok(Math.abs(units - 2.6) < 1e-9);
});

test('every row has one scale, and a short window alone does not fill its row', () => {
  const { share, units } = slotSizes([[slot(5), slot(5), slot(5)], [slot(2.5)]]);
  assert.deepEqual(share, [[1, 1, 1], [0.5]]);
  assert.equal(units, 3);
  assert.equal(slotSizes([[slot(1)]]).units, 1);
  assert.deepEqual(slotSizes([[slot(-1), slot(9)]]).share, [[0, 1]]);
});

test('the timeline keeps no minimum length that hides the real one', () => {
  assert.doesNotMatch(src, /Math\.max\(0\.45/);
});
