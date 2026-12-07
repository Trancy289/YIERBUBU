import assert from 'node:assert/strict';
import test from 'node:test';
import { runInThisContext } from 'node:vm';
import { build } from 'esbuild';

class AffineMatrix {
  constructor([a, b, c, d, e, f] = [1, 0, 0, 1, 0, 0]) {
    Object.assign(this, { a, b, c, d, e, f });
  }

  translate(x, y) {
    return this.multiply(new AffineMatrix([1, 0, 0, 1, x, y]));
  }

  scale(x, y = x) {
    return this.multiply(new AffineMatrix([x, 0, 0, y, 0, 0]));
  }

  rotate(degrees) {
    const radians = degrees * Math.PI / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    return this.multiply(new AffineMatrix([cos, sin, -sin, cos, 0, 0]));
  }

  translateSelf(x, y) { return Object.assign(this, this.translate(x, y)); }
  scaleSelf(x, y) { return Object.assign(this, this.scale(x, y)); }
  rotateSelf(degrees) { return Object.assign(this, this.rotate(degrees)); }

  multiply(other) {
    const { a, b, c, d } = this;
    const { x, y } = this.transformPoint({ x: other.e, y: other.f });
    return new AffineMatrix([
      a * other.a + c * other.b, b * other.a + d * other.b,
      a * other.c + c * other.d, b * other.c + d * other.d, x, y,
    ]);
  }

  inverse() {
    const { a, b, c, d, e, f } = this;
    const det = a * d - b * c;
    return new AffineMatrix([
      d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det,
    ]);
  }

  transformPoint({ x, y }) {
    return { x: this.a * x + this.c * y + this.e, y: this.b * x + this.d * y + this.f };
  }
}

class CanvasContext {
  globalAlpha = 1;
  labels = [];
  saved = 0;
  imageDraws = 0;
  images = new Set();
  drawnImages = [];
  rotations = 0;
  clips = 0;
  clears = 0;
  states = [];
  scaleFactor = 1;
  skew = 0;

  getTransform() { return new AffineMatrix([this.scaleFactor, this.skew, 0, this.scaleFactor, 0, 0]); }
  save() { this.states.push(this.globalAlpha); this.saved++; }
  restore() { this.globalAlpha = this.states.pop(); this.saved--; }
  drawImage(image) { this.images.add(image); this.drawnImages.push(image); this.imageDraws++; }
  fillText(label) { this.labels.push(label); }
  strokeText() {}
  rotate() { this.rotations++; }
  clip() { this.clips++; }
  beginPath() {}
  clearRect() { this.clears++; }
  createLinearGradient() { return { addColorStop() {} }; }
  ellipse() {}
  fill() {}
  fillRect() {}
  moveTo() {}
  lineTo() {}
  closePath() {}
  arc() {}
  bezierCurveTo() {}
  quadraticCurveTo() {}
  stroke() {}
  rect() {}
  roundRect() {}
  scale() {}
  setTransform() {}
  transform() {}
  translate() {}
}

const classes = new Set();
const createdCanvases = [];
globalThis.DOMMatrix = AffineMatrix;
globalThis.document = {
  documentElement: { classList: { contains: (name) => classes.has(name) } },
  createElement(tag) {
    assert.equal(tag, 'canvas');
    const context = new CanvasContext();
    const canvas = { getContext: () => context };
    createdCanvases.push(canvas);
    return canvas;
  },
};
const { createKeycapProjection, drawKeyboard, keyAtPoint, keyForCode, keyPoint, keyPosition } =
  await import('./keyboard.ts');

test('reversing the devices preserves finite key contacts and matching hit tests', () => {
  for (const code of ['Escape', 'Backspace', 'KeyA', 'KeyY', 'Space', 'ArrowRight']) {
    const key = keyForCode(code);
    assert.notDeepEqual(keyPosition(key, false), keyPosition(key, true));
    for (const reversed of [false, true]) {
      for (const depth of [0, 0.5, 1]) {
        const { x, y } = keyPoint(key, depth, reversed);
        assert.ok(Number.isFinite(x) && Number.isFinite(y));
        assert.equal(keyAtPoint(x, y, reversed), key);
      }
    }
  }
});

test('X11 raster cache refreshes once per orientation, character or backing scale', () => {
  classes.add('x11-pet');
  const ctx = new CanvasContext();
  const before = createdCanvases.length;
  const depths = new Map();
  for (const [character, reversed, scale] of [
    ['一二', false, 1], ['一二', true, 1], ['布布', true, 1], ['布布', true, 2],
  ]) {
    ctx.scaleFactor = scale;
    for (let frame = 0; frame < 3; frame++) drawKeyboard(ctx, depths, character, reversed);
  }
  assert.equal(createdCanvases.length - before, 4);
  assert.equal(ctx.imageDraws, 12);
  assert.equal(ctx.labels.length, 0);
  const [normal, reverse] = createdCanvases.slice(before);
  assert.equal(normal.getContext('2d').rotations, 0);
  assert.equal(reverse.getContext('2d').rotations, normal.getContext('2d').labels.length);
  assert.ok(reverse.width < 410 && reverse.height < 125);
});

test('X11 typing repaints nearby keys without rerasterizing the keyboard', () => {
  classes.add('x11-pet');
  const ctx = new CanvasContext();
  drawKeyboard(ctx, new Map(), '一二', true);
  const before = createdCanvases.length;
  const keys = ['KeyA', 'KeyL', 'Space', 'Backspace'].map(keyForCode);
  for (let frame = 0; frame < 120; frame++) {
    const key = keys[frame % keys.length];
    drawKeyboard(ctx, new Map([[key, (frame % 10 + 1) / 10]]), '一二', true);
    assert.ok(ctx.labels.includes(key.label));
    assert.ok(ctx.labels.length < 14, 'only the pressed key and overlapping neighbors are painted');
    ctx.labels.length = 0;
  }
  assert.equal(createdCanvases.length, before);
  assert.equal(ctx.clips, 120);
  assert.equal(ctx.saved, 0);
});

test('X11 exit rotation and workstation fade retain vector paint', () => {
  classes.add('x11-pet');
  const ctx = new CanvasContext();
  const before = createdCanvases.length;
  ctx.skew = 0.1;
  drawKeyboard(ctx, new Map(), '一二', true);
  const allLegends = ctx.labels.length;
  assert.ok(allLegends > 50);
  ctx.skew = 0;
  ctx.globalAlpha = 0.5;
  drawKeyboard(ctx, new Map(), '一二', true);
  assert.equal(ctx.labels.length, allLegends * 2);
  assert.equal(createdCanvases.length, before);
  assert.equal(ctx.imageDraws, 0);
});

test('X11 projected caps halve the backing dimensions', () => {
  const key = keyForCode('Space');
  classes.delete('x11-pet');
  const full = createKeycapProjection(key, '布布', true);
  classes.add('x11-pet');
  const x11 = createKeycapProjection(key, '布布', true);
  assert.deepEqual(x11.center, full.center);
  assert.equal(x11.width, full.width);
  assert.equal(x11.canvas.width, Math.ceil(full.canvas.width / 2));
  assert.equal(x11.canvas.height, Math.ceil(full.canvas.height / 2));
});

const mainUrl = new URL('./main.ts', import.meta.url);

for (const reduced of [false, true]) {
  test(`X11 typing stays bounded and parks after bursts with reduced motion ${reduced}`, async (t) => {
    const { outputFiles: [bundle] } = await build({
      entryPoints: [mainUrl.pathname],
      bundle: true, write: false, format: 'iife', loader: { '.css': 'empty' },
      define: { 'import.meta.url': JSON.stringify(mainUrl.href) },
    });
    let now = 1;
    let id = 0;
    let focused = false;
    let pending = [];
    let statusWrites = 0;
    let sceneLabelWrites = 0;
    let inputReads = 0;
    const nativeHeld = new Set();
    const frames = new Map();
    const timers = new Map();
    const listeners = new Map();
    const ctx = new CanvasContext();
    const stage = { style: {} };
    let domProjections = 0;
    const projectionLayer = {
      get childElementCount() { return 0; },
      append() { domProjections++; },
      replaceChildren() {},
    };
    const canvas = Object.assign(new EventTarget(), {
      getContext: () => ctx,
      closest: () => stage,
      setAttribute() { sceneLabelWrites++; },
      getBoundingClientRect: () => ({ width: 336 * 1.24, height: 280 * 1.24 }),
    });
    const nodes = {
      '#bear-scene': canvas,
      '#characters': { closest: () => ({ contains: () => false }), querySelector: () => ({ value: '布布' }) },
      '#pet-key-projection': { checked: true },
      '#key-projections': projectionLayer,
      '#press-status': { set textContent(value) { this.text = value; statusWrites++; }, get textContent() { return this.text; } },
    };
    const activeDocument = document;
    const preferences = { character: '布布', opacity: 100, keyProjection: true, devicesFacePet: true };
    const replacements = {
      document: Object.assign(new EventTarget(), {
        documentElement: Object.assign(new EventTarget(), { classList: {
          add: (name) => classes.add(name), contains: (name) => classes.has(name),
        } }),
        hidden: false, hasFocus: () => focused, querySelector: (selector) => nodes[selector],
        createElement(tag) {
          if (tag === 'span') return { style: { setProperty() {} }, append() {} };
          return Object.assign(activeDocument.createElement(tag), { addEventListener() {} });
        },
      }),
      window: Object.assign(new EventTarget(), {
        matchMedia: () => Object.assign(new EventTarget(), { matches: reduced }),
        setTimeout(handler, delay) { timers.set(++id, { handler, at: now + delay }); return id; },
        clearTimeout: (timer) => timers.delete(timer),
        __TAURI__: {
          window: { getCurrentWindow: () => ({ async listen(event, callback) { listeners.set(event, callback); } }) },
          core: { async invoke(command) {
            if (command === 'get_pet_settings') {
              return { x11WindowDrag: true, inputEnabled: true, preferences };
            }
            if (command === 'get_pet_preferences') return preferences;
            assert.equal(command, 'take_x11_pet_input');
            inputReads++;
            const taps = new Set();
            for (const { code, down } of pending) {
              if (down) {
                nativeHeld.add(code);
                taps.delete(code);
                taps.add(code);
              } else nativeHeld.delete(code);
            }
            const batch = {
              kind: 'keyState', pressed: [...nativeHeld], taps: [...taps].slice(-2), edges: pending.length,
            };
            pending = [];
            return [batch];
          } },
        },
      }),
      requestAnimationFrame(callback) { frames.set(++id, callback); return id; },
      cancelAnimationFrame: (frame) => frames.delete(frame),
      Image: class { complete = true; naturalWidth = 667; },
      ResizeObserver: class { observe() {} },
      Path2D: class {
        addPath() {}
        arc() {}
        rect() {}
        ellipse() {}
        moveTo() {}
        lineTo() {}
        bezierCurveTo() {}
        quadraticCurveTo() {}
        closePath() {}
      },
      Element: EventTarget,
    };
    for (const [name, value] of Object.entries(replacements)) {
      const original = Object.getOwnPropertyDescriptor(globalThis, name);
      Object.defineProperty(globalThis, name, { value, configurable: true });
      t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
    }
    t.mock.method(performance, 'now', () => now);
    async function step() {
      now += 1000 / 60;
      const due = [];
      for (const [timer, { handler, at }] of [...timers]) {
        if (at <= now) {
          timers.delete(timer);
          due.push(handler());
        }
      }
      const callbacks = [...frames.values()];
      frames.clear();
      assert.ok(callbacks.length <= 1, 'input drains do not use a frame callback');
      await Promise.all([...due, ...callbacks.map((callback) => callback(now))]);
    }

    runInThisContext(bundle.text, { filename: 'x11-typing-fixture.js' });
    for (let frame = 0; frame < 192; frame++) await step();
    const [paintCanvas] = ctx.images;
    const paintContext = paintCanvas.getContext('2d');
    const before = createdCanvases.length;
    const keys = ['KeyA', 'KeyR', 'KeyJ', 'Space', 'KeyY'];
    let maxActiveProjections = 0;
    const typingFrames = 180;
    const labelWrites = sceneLabelWrites;
    for (focused of [false, true]) {
      const paintsBefore = ctx.imageDraws;
      const writesBefore = statusWrites;
      const readsBefore = inputReads;
      if (!focused) pending.push({ code: 'ShiftLeft', down: true });
      for (let frame = 0; frame < typingFrames; frame++) {
        const priorPaints = ctx.imageDraws;
        const burst = frame % 60 === 7 ? 32 : 2;
        for (let key = 0; key < burst; key++) {
          const code = keys[(frame + key) % keys.length];
          for (const down of [true, false]) {
            if (focused) window.dispatchEvent(Object.assign(new Event(down ? 'keydown' : 'keyup'), { code }));
            pending.push({ code, down });
          }
        }
        listeners.get('pet-input')({ payload: { kind: 'inputReady' } });
        paintContext.drawnImages.length = 0;
        await step();
        assert.ok(ctx.imageDraws - priorPaints <= 1);
        if (frame >= 10) {
          const capDraws = paintContext.drawnImages.filter((image) => image.getContext?.('2d').labels.length === 1);
          maxActiveProjections = Math.max(maxActiveProjections, capDraws.length);
        }
      }
      const paints = ctx.imageDraws - paintsBefore;
      const reads = inputReads - readsBefore;
      t.diagnostic(`${focused ? 'focused' : 'background'}: 900 edges/3s, ${paints} paints, ${reads} IPC reads`);
      assert.ok(paints >= 35 && paints <= 54, 'burst reduces the 90-paint budget while keeping the scene live');
      assert.ok(reads <= 91, 'notifications cannot exceed the maximum IPC rate');
      assert.equal(statusWrites, writesBefore, 'continuous typing does not mutate the live region');
      assert.equal(sceneLabelWrites, labelWrites, 'typing does not mutate the image label');
      if (!focused) {
        assert.ok(nativeHeld.has('ShiftLeft'));
        for (let frame = 0; frame < 4; frame++) await step();
        assert.equal(pending.length, 0);
        pending.push({ code: 'ShiftLeft', down: false });
        listeners.get('pet-input')({ payload: { kind: 'inputReady' } });
        for (let frame = 0; frame < 90; frame++) await step();
        assert.equal(nodes['#press-status'].textContent, '布布松开 Shift 键');
        assert.equal(nativeHeld.size, 0);
        assert.equal(frames.size, 0);
      }
    }
    const caps = createdCanvases.slice(before).filter((canvas) => canvas.getContext('2d').labels.length === 1);
    assert.equal(domProjections, 0);
    assert.equal(maxActiveProjections, 2);
    assert.ok(caps.length >= 2 && caps.length <= keys.length);
    assert.ok(caps.every((cap) => paintContext.images.has(cap)), 'the scene buffer draws every cached keycap');
    assert.equal(ctx.clears, 0, 'the visible canvas only presents complete scenes');
    assert.equal(pending.length, 0);
    for (let frame = 0; frame < 90; frame++) await step();
    const settledPaints = ctx.imageDraws;
    for (let frame = 0; frame < 30; frame++) await step();
    assert.equal(ctx.imageDraws, settledPaints);
    assert.equal(paintContext.saved, 0);
    assert.equal(frames.size, 0, 'input and motion stop scheduling after key release and fade-out');
    assert.ok([...timers.values()].every(({ at }) => at - now > 1000), 'only long idle timers remain');
  });
}
