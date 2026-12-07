import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { createMotionFrames, createTypingPace } from './motionFrames.ts';
import { createX11InputReader } from './x11Input.ts';
import { createX11WindowDrag } from './x11WindowDrag.ts';

let frames;
let timers;
let nextId;
let now;

beforeEach((t) => {
  nextId = 0;
  now = 0;
  t.mock.method(performance, 'now', () => now);
  frames = new Map();
  timers = new Map();
  globalThis.document = { hidden: false };
  globalThis.window = Object.assign(new EventTarget(), {
    setTimeout(callback, delay) {
      timers.set(++nextId, { callback, delay, at: now + delay });
      return nextId;
    },
    clearTimeout: (id) => timers.delete(id),
  });
  globalThis.requestAnimationFrame = (callback) => {
    frames.set(++nextId, callback);
    return nextId;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);
});

function frame(time = 0) {
  now = time;
  for (const [id, timer] of [...timers]) {
    if (timer.at > now) continue;
    timers.delete(id);
    timer.callback();
  }
  const pending = [...frames.values()];
  frames.clear();
  return Promise.all(pending.map((callback) => callback(time)));
}

function expireTimer(delay) {
  const [[id, timer]] = timers;
  assert.equal(timer.delay, delay);
  timers.delete(id);
  now = timer.at;
  return timer.callback();
}

test('coalesces X11 wakes and stays parked after the last nonempty drain', async () => {
  const batches = [];
  let reads = 0;
  let completeRead;
  const reader = createX11InputReader(() => {
    if (++reads === 1) return new Promise((resolve) => { completeRead = resolve; });
    return Promise.resolve(['up']);
  }, (batch) => batches.push(batch), assert.fail);
  for (let count = 0; count < 100; count++) reader.notify();
  assert.equal(timers.size, 1);
  const first = expireTimer(0);
  reader.notify();
  assert.equal(timers.size, 0);
  completeRead(['down']);
  await first;
  await expireTimer(33);
  assert.deepEqual(batches, [['down'], ['up']]);
  assert.equal(reads, 2);
  assert.equal(frames.size, 0);
  assert.equal(timers.size, 0);
});

test('input wakes survive hiding, and a former Settings generation is discarded', async () => {
  let completeRead;
  const batches = [];
  const reader = createX11InputReader(
    () => new Promise((resolve) => { completeRead = resolve; }),
    (batch) => batches.push(batch),
    assert.fail,
  );
  reader.notify();
  const first = expireTimer(0);
  document.hidden = true;
  reader.invalidate();
  reader.notify();
  completeRead(['stale']);
  await first;
  assert.equal(timers.size, 0);
  document.hidden = false;
  reader.notify();
  const second = expireTimer(33);
  completeRead(['fresh']);
  await second;
  assert.deepEqual(batches, [['fresh']]);
});

test('retries a failed X11 drain with backoff without requiring a second wake', async () => {
  let reads = 0;
  const errors = [];
  const batches = [];
  const reader = createX11InputReader(async () => {
    if (++reads < 3) throw new Error('temporary IPC failure');
    return ['key'];
  }, (batch) => batches.push(batch), (error) => errors.push(error));
  reader.notify();
  await expireTimer(0);
  await expireTimer(100);
  await expireTimer(200);
  assert.equal(errors.length, 1);
  assert.deepEqual(batches, [['key']]);
  assert.equal(frames.size, 0);
  assert.equal(timers.size, 0);
});

test('an idle transition requesting motion inside a frame keeps one frame chain', async () => {
  const rendered = [];
  const motion = createMotionFrames((time) => {
    rendered.push(time);
    if (rendered.length === 1) motion.request();
    return rendered.length < 3;
  }, () => 1000 / 30);
  motion.request();
  await frame(0);
  assert.equal(frames.size, 0);
  assert.equal(timers.size, 1);
  await frame(17);
  assert.deepEqual(rendered, [0]);
  await frame(34);
  await frame(51);
  await frame(68);
  assert.deepEqual(rendered, [0, 34, 68]);
  assert.equal(frames.size, 0);
  assert.equal(timers.size, 0);
});

test('a costly typing frame yields before scheduling another animation frame and recovers', async () => {
  const pace = createTypingPace();
  const painted = [];
  const motion = createMotionFrames((time) => {
    painted.push(time);
    if (time === 0) pace.recordPaint(time, 19);
    return painted.length < 2;
  }, pace.interval);
  motion.request();
  await frame(0);
  assert.equal(frames.size, 0);
  assert.equal(timers.size, 1);
  await frame(50);
  assert.deepEqual(painted, [0]);
  await frame(67);
  assert.deepEqual(painted, [0, 67]);
  assert.equal(pace.interval(250), 1000 / 30);
  assert.equal(frames.size + timers.size, 0);
});

test('rapid one-shot paints respect the interval even with no looping animation', async () => {
  const painted = [];
  const motion = createMotionFrames((time) => {
    painted.push(time);
    return false;
  }, () => 1000 / 18);
  motion.request();
  await frame(0);
  assert.equal(timers.size + frames.size, 0);
  for (let at = 8; at <= 64; at += 8) {
    motion.request();
    await frame(at);
  }
  assert.deepEqual(painted, [0, 56]);
  motion.cancel();
  assert.equal(timers.size + frames.size, 0);
});

test('sustained 250 edges per second switch to burst pacing before a quiet interval', () => {
  const pace = createTypingPace();
  for (let at = 0; at < 1000; at += 4) pace.recordEdges(1, at);
  assert.equal(pace.burst(999), true);
  assert.equal(pace.interval(999), 1000 / 18);
  assert.equal(pace.interval(1200), 1000 / 30);
});

function pointer(type, { id = 1, screenX = 140, screenY = 240, clientX = 40, button = 0, buttons = 1 } = {}) {
  return Object.assign(new Event(type), { pointerId: id, screenX, screenY, clientX, clientY: 40, button, buttons });
}

function canvasWithCapture() {
  const held = new Set();
  return Object.assign(new EventTarget(), {
    hasPointerCapture: (id) => held.has(id),
    setPointerCapture: (id) => held.add(id),
    releasePointerCapture: (id) => held.delete(id),
  });
}

test('X11 drag after unfocus replaces the canceled gesture and uses root coordinates', async () => {
  const canvas = canvasWithCapture();
  const moves = [];
  const drag = createX11WindowDrag(canvas, async (position) => { moves.push(position); });
  drag.start(pointer('pointerdown'));
  window.dispatchEvent(pointer('pointermove', { screenX: 160 }));
  window.dispatchEvent(new Event('blur'));
  assert.equal(canvas.hasPointerCapture(1), false);
  await frame();
  assert.deepEqual(moves, []);

  drag.start(pointer('pointerdown', { id: 2 }));
  window.dispatchEvent(pointer('pointermove', { id: 2, screenX: 180, screenY: 300 }));
  await frame();
  assert.deepEqual(moves, [{ x: 140, y: 260 }]);
});

test('X11 keyboard drag recaptures after a native move breaks capture, then cancels on button loss', async () => {
  const canvas = canvasWithCapture();
  const moves = [];
  const drag = createX11WindowDrag(canvas, async (position) => { moves.push(position); });
  drag.start(pointer('pointermove', { screenX: 160 }), pointer('pointerdown'));
  await frame();
  canvas.releasePointerCapture(1);
  canvas.dispatchEvent(pointer('lostpointercapture', { buttons: 0 }));
  window.dispatchEvent(pointer('pointermove', { screenX: 170 }));
  assert.equal(canvas.hasPointerCapture(1), true);
  await frame(34);
  window.dispatchEvent(pointer('pointermove', { screenX: 180, buttons: 0 }));
  await frame();
  assert.deepEqual(moves, [{ x: 120, y: 200 }, { x: 130, y: 200 }]);
  assert.equal(canvas.hasPointerCapture(1), false);
});

test('X11 drag sends the latest queued move after an in-flight move fails', async (t) => {
  t.mock.method(console, 'error', () => {});
  const canvas = canvasWithCapture();
  const moves = [];
  let rejectFirst;
  const drag = createX11WindowDrag(canvas, async (position) => {
    moves.push(position);
    if (moves.length === 1) await new Promise((_, reject) => { rejectFirst = reject; });
  });
  drag.start(pointer('pointerdown'));
  window.dispatchEvent(pointer('pointermove', { screenX: 160 }));
  const first = frame();
  window.dispatchEvent(pointer('pointermove', { screenX: 170 }));
  window.dispatchEvent(pointer('pointerup', { screenX: 180, buttons: 0 }));
  assert.equal(frames.size, 0);
  rejectFirst(new Error('temporary move failure'));
  await first;
  await frame(34);
  assert.deepEqual(moves, [{ x: 120, y: 200 }, { x: 140, y: 200 }]);
  assert.equal(drag.active, false);
});

test('X11 drag coalesces high-refresh motion and ignores changing client coordinates at a stationary root', async () => {
  const moves = [];
  const drag = createX11WindowDrag(canvasWithCapture(), async (position) => { moves.push(position); });
  drag.start(pointer('pointerdown', { screenX: -60 }));
  window.dispatchEvent(pointer('pointermove', { screenX: -40 }));
  await frame(0);
  window.dispatchEvent(pointer('pointermove', { screenX: -40, clientX: 20 }));
  assert.equal(frames.size, 0);
  window.dispatchEvent(pointer('pointermove', { screenX: -32, clientX: 48 }));
  await frame(8);
  window.dispatchEvent(pointer('pointermove', { screenX: -24, clientX: 56 }));
  await frame(16);
  window.dispatchEvent(pointer('pointerup', { screenX: -16, clientX: 64, buttons: 0 }));
  await frame(25);
  assert.equal(drag.active, true);
  assert.deepEqual(moves, [{ x: -80, y: 200 }]);
  await frame(34);
  assert.deepEqual(moves, [{ x: -80, y: 200 }, { x: -56, y: 200 }]);
  assert.equal(drag.active, false);
  assert.equal(frames.size, 0);
});
