import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const [mainScript, settingsScript] = await Promise.all(['main', 'settings'].map(async (entry) => {
  const { outputFiles } = await build({
    entryPoints: [new URL(`./${entry}.ts`, import.meta.url).pathname],
    bundle: true,
    write: false,
    loader: { '.css': 'empty' },
    define: { 'import.meta.url': JSON.stringify(import.meta.url) },
  });
  return outputFiles[0].text;
}));

const preferences = (character) => ({
  character, opacity: 100, scale: 124, alwaysOnTop: true, devicesFacePet: true, keyProjection: true,
});
const settings = (character) => ({ preferences: preferences(character), autostart: false, inputEnabled: true, x11WindowDrag: true });
const flush = () => new Promise(setImmediate);
const defer = () => Promise.withResolvers();
const idleLabel = (character) => `${character}坐在键盘和鼠标前`;
const handoffLabel = (from, to) => `${from}正在交接给${to}`;

function element(properties = {}) {
  return Object.assign(new EventTarget(), {
    classList: { add() {}, remove() {}, contains: (name) => name === 'x11-pet' },
    style: {},
    replaceChildren() {},
    setAttribute(name, value) { this[name] = value; },
  }, properties);
}

// Use the real render paths with a canvas double that checks draw arguments and stack balance.
function scene(initial, { startup, unavailableAsset } = {}) {
  let current = initial;
  let now = 1;
  let nextId = 0;
  let failSwitchDraw = false;
  let box = { width: 417, height: 347 };
  let resizeObserver;
  let x11Actions = [];
  let deferredInput;
  const sprites = [];
  const errors = [];
  const presentations = [];
  const backingStoreWrites = [];
  const nativeMoves = [];
  let visibleClears = 0;
  let sweatDrops = 0;
  const frames = new Map();
  const timers = new Map();
  const listeners = new Map();
  const matrix = {
    a: 1, b: 0, c: 0, d: 1, e: 0, f: 0,
    translate() { return this; }, translateSelf() { return this; },
    rotate() { return this; }, rotateSelf() { return this; },
    scale() { return this; }, scaleSelf() { return this; },
    multiply() { return this; }, inverse() { return this; },
    transformPoint: ({ x, y }) => ({ x, y }),
  };
  const noop = () => {};
  const detachedStacks = [];
  function makeCanvas(visible = false) {
    const stack = [];
    if (!visible) detachedStacks.push(stack);
    const ctx = new Proxy({
      globalAlpha: 1,
      getTransform: () => matrix,
      createLinearGradient: () => ({ addColorStop: noop }),
      save() { stack.push({ globalAlpha: this.globalAlpha, fillStyle: this.fillStyle }); },
      restore() {
        assert.ok(stack.length > 0);
        Object.assign(this, stack.pop());
      },
      clearRect() { if (visible) visibleClears++; },
      fill() { if (this.fillStyle === '#a9e0f4') sweatDrops++; },
      drawImage(image, ...args) {
        assert.ok(args.every(Number.isFinite));
        if (visible) presentations.push({ at: now, operator: this.globalCompositeOperation, width: image.width, height: image.height });
        if (!image.src?.includes('character-switch.webp')) return;
        if (failSwitchDraw) throw new Error('simulated WebKit sprite draw failure');
        const [x, y, width, height] = args;
        assert.ok(x >= 0 && x + width <= 1920 && y >= 0 && y + height <= 2640);
        sprites.push(x / 240 + y / 240 * 8);
      },
    }, {
      get(target, key) {
        return key in target ? target[key] : (...args) => {
          assert.ok(args.every((arg) => typeof arg !== 'number' || Number.isFinite(arg)), String(key));
        };
      },
    });
    const canvas = element({
      clientWidth: 417,
      clientHeight: 347,
      closest: () => element(),
      getContext: () => ctx,
      getBoundingClientRect: () => ({ ...box, left: 0, top: 0 }),
      hasPointerCapture: () => false,
      setPointerCapture: noop,
    });
    for (const [axis, initialSize] of [['width', 417], ['height', 347]]) {
      let size = initialSize;
      Object.defineProperty(canvas, axis, {
        get: () => size,
        set(value) {
          size = value;
          stack.length = 0;
          ctx.globalAlpha = 1;
          ctx.fillStyle = '#000';
          ctx.globalCompositeOperation = 'source-over';
          if (visible) backingStoreWrites.push({ axis, value, at: now });
        },
      });
    }
    return { canvas, stack };
  }

  const { canvas, stack } = makeCanvas(true);
  const nodes = {
    '#bear-scene': canvas,
    '#press-status': element(),
    '#characters': element({ closest: () => element(), querySelector: () => ({ value: '一二' }) }),
    '#pet-key-projection': element({ checked: true }),
    '#key-projections': element(),
  };
  const document = element({
    hidden: false,
    documentElement: element(),
    hasFocus: () => false,
    querySelector: (selector) => nodes[selector],
    createElement: () => makeCanvas().canvas,
  });
  const window = element({
    matchMedia: () => element({ matches: false }),
    setTimeout(callback, delay) {
      timers.set(++nextId, { callback, at: now + delay });
      return nextId;
    },
    clearTimeout: (id) => timers.delete(id),
    __TAURI__: {
      window: { getCurrentWindow: () => ({
        async listen(event, callback) { listeners.set(event, callback); },
      }) },
      core: { async invoke(command, args) {
        if (command === 'get_pet_settings') return startup ?? settings(current);
        if (command === 'get_pet_preferences') return preferences(current);
        if (command === 'take_x11_pet_input') return deferredInput ?? x11Actions.splice(0);
        if (command === 'move_x11_pet') {
          nativeMoves.push([args.x, args.y]);
          return;
        }
        assert.fail(command);
      } },
    },
  });
  runInNewContext(mainScript, {
    document, window, URL, console: { error: (...args) => errors.push(args) },
    navigator: { platform: 'Linux' },
    performance: { now: () => now },
    Date: class extends Date { getHours() { return 0; } },
    Path2D: class { constructor() { return new Proxy({}, { get: () => noop }); } },
    DOMMatrix: class { constructor() { return matrix; } },
    Image: class {
      complete = true;
      get naturalWidth() { return this.src.includes(unavailableAsset ?? 'missing asset') ? 0 : 1920; }
    },
    ResizeObserver: class {
      constructor(callback) { resizeObserver = callback; }
      observe() {}
    },
    requestAnimationFrame: (callback) => { frames.set(++nextId, callback); return nextId; },
    cancelAnimationFrame: (id) => frames.delete(id),
  });

  return {
    sprites, errors, frames, presentations, backingStoreWrites, nativeMoves,
    get label() { return canvas['aria-label']; },
    get stackDepth() { return stack.length + detachedStacks.reduce((sum, detached) => sum + detached.length, 0); },
    get visibleClears() { return visibleClears; },
    get sweatDrops() { return sweatDrops; },
    failSwitchDraw() { failSwitchDraw = true; },
    choose(character, notify = true) {
      current = character;
      if (notify) listeners.get('pet-preferences')?.({ payload: preferences(character) });
      return flush();
    },
    setInputEnabled(enabled) { listeners.get('pet-input-enabled')?.({ payload: enabled }); },
    input(actions) {
      x11Actions.push(...actions);
      listeners.get('pet-input')?.({ payload: { kind: 'inputReady' } });
    },
    deferInput() {
      const read = defer();
      deferredInput = read.promise;
      this.input([]);
      return (actions) => {
        deferredInput = undefined;
        read.resolve(actions);
      };
    },
    resize(width, height, dpr = 1) {
      box = { width, height };
      window.devicePixelRatio = dpr;
      resizeObserver();
      window.dispatchEvent(new Event('resize'));
    },
    pointer(type, x) {
      const event = Object.assign(new Event(type), {
        pointerId: 1, isPrimary: true, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1,
        screenX: x, screenY: 220, clientX: 1, clientY: 1,
      });
      (type === 'pointerdown' ? canvas : window).dispatchEvent(event);
    },
    visibility(hidden) {
      document.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    frame(at) {
      now = at;
      for (const [id, { at: due, callback }] of timers) {
        if (due > now) continue;
        timers.delete(id);
        callback();
      }
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(now);
    },
    through(start, end) {
      for (let at = start; at <= end; at += 34) this.frame(at);
    },
  };
}

test('a saved change during the initial snapshot is applied after startup', async () => {
  const startup = defer();
  const pet = scene('布布', { startup: startup.promise });
  await flush();
  await pet.choose('一二');
  startup.resolve(settings('布布'));
  await flush();
  pet.through(35, 5_000);
  assert.equal(pet.label, idleLabel('一二'));
  assert.equal(pet.frames.size, 0);
});

test('X11 completes both handoffs after rapid changes during entrance, using valid sprites', async () => {
  const pet = scene('一二');
  await flush();
  await pet.choose('布布');
  pet.frame(35);
  assert.equal(pet.label, handoffLabel('一二', '布布'));
  pet.setInputEnabled(false);
  await pet.choose('一二');
  pet.through(69, 4_900);
  assert.equal(pet.label, handoffLabel('布布', '一二'));
  pet.through(4_907, 9_800);
  assert.equal(pet.label, idleLabel('一二'));
  assert.ok(pet.sprites.some((frame) => frame >= 71 && frame <= 82));
  assert.deepEqual(pet.errors, []);
  assert.equal(pet.stackDepth, 0);
  assert.equal(pet.frames.size, 0);
});

test('the reverse handoff survives waking from a settled sleep pose', async () => {
  const pet = scene('布布');
  await flush();
  pet.through(35, 3_100);
  pet.frame(125_000);
  assert.equal(pet.label, '布布正在打瞌睡');
  await pet.choose('一二');
  pet.frame(125_034);
  assert.equal(pet.label, idleLabel('布布'));
  pet.through(125_068, 131_000);
  assert.equal(pet.label, idleLabel('一二'));
  assert.equal(pet.frames.size, 0);
});

test('the latest character settles when a sprite is missing or a switch draw fails', async () => {
  for (const asset of ['character-switch.webp', 'seated-667.webp', undefined]) {
    const pet = scene('布布', { unavailableAsset: asset });
    await flush();
    if (!asset) pet.failSwitchDraw();
    await pet.choose('一二');
    pet.through(35, 500);
    assert.equal(pet.label, idleLabel('一二'));
    assert.equal(pet.stackDepth, 0);
    assert.equal(pet.frames.size, 0);
    assert.equal(pet.errors.length, asset ? 0 : 1);
    assert.equal(pet.visibleClears, 0);
    assert.deepEqual(pet.backingStoreWrites, []);
    assert.ok(pet.presentations.every(({ operator }) => operator === 'copy'));
  }
});

test('X11 rapid typing, handoff, and deferred pointer input present complete frames at most once per tick', async () => {
  const pet = scene('一二');
  await flush();
  pet.through(35, 3_100);
  for (let at = 4_000; at <= 7_200; at += 100) {
    pet.input([{ kind: 'keyState', pressed: [], taps: ['KeyA'], edges: 2 }]);
    pet.frame(at);
    await flush();
    pet.frame(at + 34);
  }
  assert.ok(pet.sweatDrops > 0);
  const sweatDrops = pet.sweatDrops;
  await pet.choose('布布');
  pet.through(7_270, 12_300);
  assert.equal(pet.label, idleLabel('布布'));
  assert.equal(pet.sweatDrops, sweatDrops);
  assert.equal(pet.frames.size, 0);

  pet.resize(417, 347);
  assert.equal(pet.frames.size, 0);
  const completeRead = pet.deferInput();
  pet.frame(12_400);
  const before = pet.presentations.length;
  const writes = pet.backingStoreWrites.length;
  pet.resize(0, 0, 2);
  pet.resize(417, 347, 2);
  assert.equal(pet.presentations.length, before);
  assert.equal(pet.backingStoreWrites.length, writes);
  pet.frame(12_417);
  assert.equal(pet.presentations.length, before + 1);
  assert.deepEqual(pet.presentations.at(-1), { at: 12_417, operator: 'copy', width: 834, height: 694 });
  completeRead([{ kind: 'mouse', dx: 18, dy: 5 }]);
  await flush();
  assert.equal(pet.presentations.length, before + 1);
  pet.frame(12_451);
  assert.equal(pet.presentations.length, before + 2);
  assert.equal(pet.sweatDrops, sweatDrops);
  assert.equal(pet.visibleClears, 0);
  assert.equal(pet.stackDepth, 0);
  assert.equal(new Set(pet.presentations.map(({ at }) => at)).size, pet.presentations.length);
  assert.deepEqual(pet.errors, []);
});

test('X11 drag moves the window without animating the paw from DOM or native motion', async () => {
  const pet = scene('一二');
  await flush();
  await pet.choose('布布');
  pet.through(35, 5_000);
  assert.equal(pet.label, idleLabel('布布'));
  const before = pet.presentations.length;

  pet.pointer('pointerdown', 100);
  pet.pointer('pointermove', 130);
  const completeRead = pet.deferInput();
  pet.frame(5_100);
  await flush();
  pet.pointer('pointermove', 140);
  pet.pointer('pointerup', 141);
  pet.frame(5_134);
  await flush();
  completeRead([{ kind: 'mouse', dx: 30, dy: 0 }]);
  await flush();
  pet.frame(5_168);

  assert.deepEqual(pet.nativeMoves, [[129, 219], [140, 219]]);
  assert.equal(pet.presentations.length, before);
  assert.equal(pet.frames.size, 0);
  assert.deepEqual(pet.errors, []);
});

test('a missed preference notification is recovered when the pet is shown', async () => {
  const pet = scene('布布');
  await flush();
  pet.visibility(true);
  await pet.choose('一二', false);
  pet.visibility(false);
  await flush();
  pet.through(35, 5_000);
  assert.equal(pet.label, idleLabel('一二'));
});

test('reopening Settings keeps the latest radio choice when reads return out of order', async () => {
  const form = element();
  const reads = [];
  const writes = [];
  const fields = element({ disabled: true });
  const status = element({ hidden: true });
  const control = element({ value: '100' });
  class Radio {
    name = 'character';
    type = 'radio';
    checked = false;
    constructor(value) { this.value = value; }
  }
  const yier = new Radio('一二');
  const bubu = new Radio('布布');
  form.querySelectorAll = () => [yier, bubu];
  let reopen;
  const window = element({
    __TAURI__: {
      window: { getCurrentWindow: () => ({
        async listen(event, callback) { assert.equal(event, 'settings-reopened'); reopen = callback; },
      }) },
      core: { async invoke(command, args) {
        if (command === 'get_pet_settings') {
          const read = defer();
          reads.push(read);
          return read.promise;
        }
        if (command === 'set_pet_preference') {
          writes.push(args.change.value);
          return;
        }
        assert.fail(command);
      } },
    },
  });
  runInNewContext(settingsScript, {
    window, navigator: { platform: 'Linux' }, console,
    HTMLInputElement: Radio,
    document: { querySelector: (selector) => ({
      '#settings': form, '#settings-fields': fields, '#settings-status': status,
    })[selector] ?? control },
  });
  await flush();
  reads[0].resolve(settings('布布'));
  await flush();
  assert.equal(fields.disabled, false);
  assert.equal(bubu.checked, true);
  const change = new Event('change');
  Object.defineProperty(change, 'target', { value: yier });
  yier.checked = true;
  bubu.checked = false;
  form.dispatchEvent(change);
  reopen();
  await flush();
  reopen();
  await flush();
  assert.deepEqual(writes, ['一二']);
  reads[2].resolve(settings('一二'));
  await flush();
  reads[1].resolve(settings('布布'));
  await flush();
  assert.equal(yier.checked, true);
  assert.equal(bubu.checked, false);
});
