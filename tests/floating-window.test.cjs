'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWindowState, selectedProjectId } = require('../desktop/window-state.cjs');
const { ballShape, dragPosition, fitPosition } = require('../desktop/floating-position.cjs');

test('悬浮球持续使用固定圆形点击区，透明边角和圆形外部排除在外', () => {
  const shape = ballShape();
  const includes = (x, y) => shape.some(rect => x >= rect.x && x < rect.x + rect.width && y === rect.y);
  for (const [x, y] of [[38, 38], [9, 38], [66, 38], [38, 9], [38, 66]]) assert.ok(includes(x, y));
  for (const [x, y] of [[0, 0], [9, 9], [65, 65], [38, 8], [67, 38], [38, 67]]) assert.ok(!includes(x, y));
  const scaleAdjusted = ballShape({ x: 160, y: 150, width: 82, height: 81 }, { x: 160, y: 150, width: 82, height: 80 });
  const middle = scaleAdjusted.find(row => row.y === 40);
  assert.equal(middle.x + middle.width / 2, 41);
  assert.equal(middle.width, 62);
});

test('从相邻屏幕边缘按固定抓取偏移移动，松手后才校正到目标屏幕范围', () => {
  const start = { x: 1890, y: 400 };
  const origin = { x: 1844, y: 370, width: 76, height: 76 };
  assert.deepEqual(dragPosition(origin, start, { x: 1940, y: 420 }), { x: 1894, y: 390 });
  const crossing = dragPosition(origin, start, { x: 2020, y: 430 });
  const area = { x: 1920, y: 0, width: 1280, height: 1000 };
  assert.deepEqual(fitPosition({ ...origin, ...crossing }, area), { x: 1974, y: 400 });
  assert.deepEqual(fitPosition({ ...origin, ...crossing, x: 3220, y: 970 }, area), { x: 3124, y: 924 });
});

test('窗口设置跨重启恢复，保存位置和选择不会接触项目档案', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fde-window-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const archive = path.join(temp, 'store.json');
  fs.writeFileSync(archive, 'archive fixture');
  const runtime = path.join(temp, 'runtime');
  const prefs = createWindowState(runtime);
  prefs.save({ activeProjectId: 'b' });
  prefs.save({ ballPosition: { x: 24, y: 80 } });
  assert.deepEqual(createWindowState(runtime).get(), { activeProjectId: 'b', ballPosition: { x: 24, y: 80 } });
  assert.equal(fs.readFileSync(archive, 'utf8'), 'archive fixture');
  assert.deepEqual(fs.readdirSync(runtime), ['window-state.json']);
  const projects = [{ id: 'a' }, { id: 'b', archivedAt: 'archived' }, { id: 'c' }];
  assert.equal(selectedProjectId(projects, 'b', 'c'), 'c');
  assert.equal(selectedProjectId(projects, 'missing', 'b'), 'a');
});
