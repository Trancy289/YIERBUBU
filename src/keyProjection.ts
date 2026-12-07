import { scene, type Character } from './bearScene';
import { createKeycapProjection, type KeyPlacement } from './keyboard';
import { clamp, easeOutCubic } from './drawUtils';

const maxProjections = 6;
const maxBurstProjections = 2;
const projectionMs = 890;
const stillProjectionMs = 650;

export function showKeyProjection(layer: HTMLElement, key: KeyPlacement, character: Character, devicesFacePet: boolean): void {
  const { canvas, center, width, light } = createKeycapProjection(key, character, devicesFacePet);
  const origin = document.createElement('span');
  origin.className = 'key-projection-origin';
  origin.style.left = `${center.x / scene.width * 100}%`;
  origin.style.top = `${center.y / scene.height * 100}%`;
  origin.style.setProperty('--key-width', String(key.width));
  origin.style.setProperty('--keycap-width', `${width / scene.width * 100}cqw`);
  if (key.code === 'Space') origin.style.setProperty('--keycap-scale', '1.35');
  if (character === '一二') {
    origin.style.setProperty('--beam', light.released);
    origin.style.setProperty('--beam-shadow', light.pressed);
  }
  const beam = document.createElement('span');
  beam.className = 'key-projection-beam';
  canvas.className = 'projected-keycap';
  canvas.addEventListener('animationend', () => origin.remove(), { once: true });
  origin.append(beam, canvas);
  if (layer.childElementCount >= maxProjections) layer.firstElementChild?.remove();
  layer.append(origin);
}

function rasterizeBeam(color: string): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 80;
  canvas.height = 64;
  const ctx = canvas.getContext('2d')!;
  const light = ctx.createLinearGradient(0, canvas.height, 0, 0);
  light.addColorStop(0, color);
  light.addColorStop(1, 'transparent');
  ctx.fillStyle = light;
  ctx.beginPath();
  ctx.moveTo(36, 64);
  ctx.lineTo(44, 64);
  ctx.lineTo(80, 0);
  ctx.lineTo(0, 0);
  ctx.fill();
  return canvas;
}

export function createCanvasKeyProjections() {
  type Cap = ReturnType<typeof createKeycapProjection>;
  const caps = new Map<KeyPlacement, Cap>();
  let cachedCharacter: Character | undefined;
  let cachedFacing: boolean | undefined;
  let beam: HTMLCanvasElement | undefined;
  let pending: KeyPlacement | undefined;
  let active: { key: KeyPlacement; startedAt: number }[] = [];

  return {
    get animating(): boolean {
      return pending !== undefined || active.length > 0;
    },
    show(key: KeyPlacement): void {
      pending = key;
    },
    clear(): void {
      pending = undefined;
      active = [];
    },
    draw(ctx: CanvasRenderingContext2D, now: number, character: Character, devicesFacePet: boolean, still: boolean,
      burst = false): void {
      if (!pending && active.length === 0) return;
      if (cachedCharacter !== character || cachedFacing !== devicesFacePet) {
        cachedCharacter = character;
        cachedFacing = devicesFacePet;
        caps.clear();
        beam = undefined;
      }
      const duration = still ? stillProjectionMs : projectionMs;
      active = active.filter(({ startedAt }) => now - startedAt < duration);
      // X11 key events only select a key. Each scene paint can start one effect.
      if (pending) {
        active.push({ key: pending, startedAt: now });
        pending = undefined;
      }
      const limit = burst ? maxBurstProjections : maxProjections;
      if (active.length > limit) active.splice(0, active.length - limit);
      if (active.length === 0) return;

      ctx.save();
      for (const { key, startedAt } of active) {
        let cap = caps.get(key);
        if (!cap) {
          cap = createKeycapProjection(key, character, devicesFacePet);
          caps.set(key, cap);
        }
        const progress = clamp((now - startedAt) / duration);
        const rise = still ? 1 : easeOutCubic(progress);
        const { canvas, center: { x, y }, width, light } = cap;
        const color = character === '布布' ? '#fff' : light.released;
        if (!still) {
          beam ??= rasterizeBeam(color);
          const beamWidth = (46.8 + key.width * 0.39) * (0.32 + 0.76 * rise);
          const beamHeight = 66 * (0.05 + 1.07 * rise);
          ctx.globalAlpha = 0.8 * clamp(progress / 0.2) * (1 - clamp((progress - 0.54) / 0.46));
          ctx.drawImage(beam, x - beamWidth / 2, y - beamHeight, beamWidth, beamHeight);
          ctx.globalAlpha = 0.8 * (1 - clamp((now - startedAt) / 530));
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.ellipse(x, y, 10.8, 3.9, 0, 0, Math.PI * 2);
          ctx.fill();
        }
        const scale = 1 + (key.code === 'Space' ? 0.35 : 0.8) * rise;
        const capWidth = width * scale;
        const capHeight = capWidth * canvas.height / canvas.width;
        ctx.globalAlpha = still ? 0.68 * (1 - clamp((progress - 0.72) / 0.28))
          : 0.87 * clamp(progress / 0.17) * (1 - clamp((progress - 0.54) / 0.46));
        ctx.drawImage(canvas, x - capWidth / 2, y - 60 * rise - capHeight / 2, capWidth, capHeight);
      }
      ctx.restore();
    },
  };
}
