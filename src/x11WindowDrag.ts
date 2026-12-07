import type { MousePosition } from './mouse';

const moveIntervalMs = 1_000 / 30;

export function captureX11Pointer(canvas: HTMLCanvasElement, pointerId: number): void {
  if (canvas.hasPointerCapture(pointerId)) return;
  try {
    canvas.setPointerCapture(pointerId);
  } catch (error) {
    // GTK can end the grab before WebKit applies the capture request.
    if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error;
  }
}

export function createX11WindowDrag(canvas: HTMLCanvasElement, move: (position: MousePosition) => Promise<void>) {
  let drag: { pointerId: number; offset: MousePosition; last: MousePosition } | null = null;
  let target: MousePosition | null = null;
  let frame: number | null = null;
  let moving = false;
  let lastMoveAt = -Infinity;

  function scheduleMove(): void {
    if (frame !== null || moving || !target) return;
    frame = requestAnimationFrame(async (time) => {
      frame = null;
      if (!target) return;
      if (time < lastMoveAt + moveIntervalMs) {
        scheduleMove();
        return;
      }
      const position = target;
      target = null;
      lastMoveAt = time;
      moving = true;
      try {
        await move(position);
      } catch (error) {
        console.error('移动桌宠窗口失败', error);
      } finally {
        moving = false;
        scheduleMove();
      }
    });
  }

  function update(event: PointerEvent): void {
    if (!drag) return;
    // WebKitGTK reports X11 root coordinates in screenX/Y. Keeping the
    // press offset avoids feedback from client coordinates as the window moves.
    const x = Math.round(event.screenX - drag.offset.x);
    const y = Math.round(event.screenY - drag.offset.y);
    if (x === drag.last.x && y === drag.last.y) return;
    drag.last = target = { x, y };
    scheduleMove();
  }

  function cancel(keepCaptureFor?: number): void {
    const pointerId = drag?.pointerId;
    drag = null;
    target = null;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    if (pointerId !== undefined && pointerId !== keepCaptureFor && canvas.hasPointerCapture(pointerId)) {
      canvas.releasePointerCapture(pointerId);
    }
  }

  window.addEventListener('pointermove', (event) => {
    if (event.pointerId !== drag?.pointerId) return;
    if ((event.buttons & 1) === 0) cancel();
    else {
      captureX11Pointer(canvas, event.pointerId);
      update(event);
    }
  });
  window.addEventListener('pointerup', (event) => {
    if (event.pointerId !== drag?.pointerId || event.button !== 0) return;
    update(event);
    drag = null;
  });
  function cancelPointer(event: PointerEvent): void {
    if (event.pointerId === drag?.pointerId) cancel();
  }
  window.addEventListener('pointercancel', cancelPointer);
  window.addEventListener('blur', () => cancel());
  // While a button is held, WebKitGTK can lose capture during a native
  // window move. Reacquire on the next move or cancel when it reports release.

  return {
    get active(): boolean {
      return drag !== null || target !== null || moving;
    },
    start(event: PointerEvent, press = event): void {
      const released = event.type === 'pointerup';
      cancel(event.pointerId);
      if (!released) captureX11Pointer(canvas, event.pointerId);
      const offset = { x: press.clientX, y: press.clientY };
      drag = {
        pointerId: event.pointerId,
        offset,
        last: { x: Math.round(press.screenX - offset.x), y: Math.round(press.screenY - offset.y) },
      };
      update(event);
      if (released) drag = null;
    },
    cancel(): void {
      cancel();
    },
  };
}
