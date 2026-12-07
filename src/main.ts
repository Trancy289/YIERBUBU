import './style.css';
import { keyAtPoint, keyForCode, keyPoint, keyPosition, type KeyPlacement } from './keyboard';
import { mouseGripPoint, mouseHome, type MousePosition } from './mouse';
import { drawBearScene, drawSceneChair, scene, type Character, type HeadHitArea, type HeadRubMotion, type PawMotion } from './bearScene';
import { drawFishingFrame, fishingEntryFrame, fishingFrameMs, fishingFramesReady } from './fishing';
import { easeInOut, fishingChairMotion, fishingEnterMs, fishingHandoff } from './fishingChairMotion';
import {
  bobaDurationMs, deepSleepIdleMs, deskIdleEnterMs, deskIdleExitPoseAt, deskIdleFrameMs, deskIdlePoseAt, idleDelayMs,
  isLateNight, shortIdleCooldownMs, teaDurationMs, shortIdleMaxMs, shortIdleMinMs, shortIdleTriggerChance, type DeskIdlePose,
  type IdleKind,
} from './idleActions';
import { characterSwitchMs, drawCharacterSwitch, switchSpritesReady } from './characterSwitch';
import { drawEntrance, entranceMs } from './entrance';
import { drawExit, exitMs, redrawWhenExitLoads } from './exit';
import { redrawWhenChairLoads } from './swivelChair';
import { seatedReferenceReady } from './chairLimbs';
import { createCanvasKeyProjections, showKeyProjection } from './keyProjection';
import { tauri, type PetPreferences, type PetSettings } from './desktopApi';
import { captureX11Pointer, createX11WindowDrag } from './x11WindowDrag';
import { createX11InputReader } from './x11Input';
import { createMotionFrames, createTypingPace } from './motionFrames';

const contactProgress = 0.75;
const minTapProgress = 0.94;
const changeKeySeconds = 0.06;
const mouseIdleDelayMs = 350;
const keyReleaseForMouse = 0.38;
const headRubRadius = 78;
const windowDragThreshold = 4;
const rapidKeyGapMs = 300;
const keyAnnouncementQuietMs = 180;
const sweatDelayMs = 3_000;
const sweatFadeMs = 240;
const fishingExitMs = 1_340;
const fishingCycleStartMs = fishingEnterMs * fishingHandoff;
const fishingEntryOffsetMs = 62;

type MouseAction =
  | { kind: 'mouse'; dx: number; dy: number }
  | { kind: 'activity' };

type X11Action =
  | MouseAction
  | { kind: 'keyState'; pressed: string[]; taps: string[]; edges: number }
  | { kind: 'reset' };

type PetAction =
  | X11Action
  | { kind: 'key'; code: string; down: boolean }
  | { kind: 'backgroundKey'; code: string; down: boolean }
  | { kind: 'inputReady' };

const petWindow = tauri?.window.getCurrentWindow();
if (petWindow) document.documentElement.classList.add('desktop-pet');

interface KeyMotion {
  key: KeyPlacement;
  holds: number;
  progress: number;
  completingTap: boolean;
}

interface HandTarget {
  id: KeyPlacement | 'mouse';
  pose: PawMotion;
}

interface HandMotion {
  target: HandTarget['id'] | null;
  pose: PawMotion | null;
  from: PawMotion | null;
  travel: number;
}

interface HeadRubGesture {
  pointerId: number;
  start: MousePosition;
  offset: MousePosition;
}

interface PendingKeyTap {
  press: PointerEvent;
  key: KeyPlacement | null;
}

interface FishingMotion {
  amount: number;
  elapsedMs: number;
}

type LongIdleKind = 'fishing' | 'phone';
type ShortIdleKind = 'tea' | 'boba';

const shortIdleKinds: readonly ShortIdleKind[] = ['tea', 'boba'];

function isShortIdle(kind: IdleKind): kind is ShortIdleKind {
  return (shortIdleKinds as readonly IdleKind[]).includes(kind);
}

function shortIdleDuration(kind: ShortIdleKind): number {
  return kind === 'tea' ? teaDurationMs : bobaDurationMs;
}

function pickShortIdle(): ShortIdleKind {
  return shortIdleKinds[Math.floor(Math.random() * shortIdleKinds.length)];
}

function randomShortIdleDelay(): number {
  return shortIdleMinMs + Math.random() * (shortIdleMaxMs - shortIdleMinMs);
}

type IdleExit =
  | { kind: 'fishing'; at: number; elapsedMs: number }
  | { kind: 'desk'; at: number; from: DeskIdlePose };

const idleDescriptions: Record<IdleKind, string> = {
  fishing: '正在摸鱼',
  phone: '正在偷偷玩手机',
  tea: '正在喝热茶',
  boba: '正在喝珍珠奶茶',
  sleep: '正在打瞌睡',
};

function idleEnterDuration(kind: IdleKind): number {
  return kind === 'fishing' ? fishingEnterMs : deskIdleEnterMs[kind];
}

const canvas = document.querySelector<HTMLCanvasElement>('#bear-scene');
const status = document.querySelector<HTMLParagraphElement>('#press-status');
const characters = document.querySelector<HTMLFieldSetElement>('#characters');
const context = canvas?.getContext('2d');

if (!canvas || !status || !context || !characters) {
  throw new Error('一二和布布的画面需要 Canvas 2D、角色选择和按键状态提示。');
}

void startBearScene(canvas, context, status, characters);

function pressDepthAt(progress: number): number {
  return Math.max(0, (progress - contactProgress) / (1 - contactProgress));
}

function keyTarget(motion: KeyMotion | null, devicesFacePet: boolean): HandTarget | null {
  if (!motion) return null;
  const depth = pressDepthAt(motion.progress);
  return {
    id: motion.key,
    pose: { aim: keyPoint(motion.key, depth, devicesFacePet), swing: Math.min(1, motion.progress / contactProgress), pressDepth: depth },
  };
}

function updateHand(hand: HandMotion, target: HandTarget | null, seconds: number): boolean {
  if (!target) {
    hand.target = null;
    hand.pose = null;
    hand.from = null;
    return false;
  }

  const next = target.pose;
  if (hand.target !== target.id) {
    hand.target = target.id;
    hand.from = hand.pose;
    hand.travel = 0;
  }

  // 同一只爪换键或在键盘和鼠标之间切换时，从当前画面接着走。
  hand.travel = Math.min(1, hand.travel + seconds / changeKeySeconds);
  if (hand.from && hand.travel < 1) {
    const mix = hand.travel * hand.travel * (3 - 2 * hand.travel);
    const from = hand.from;
    hand.pose = {
      aim: { x: from.aim.x + (next.aim.x - from.aim.x) * mix, y: from.aim.y + (next.aim.y - from.aim.y) * mix },
      swing: Math.max(0, from.swing + (next.swing - from.swing) * mix - 0.26 * Math.sin(Math.PI * mix)),
      pressDepth: from.pressDepth + (next.pressDepth - from.pressDepth) * mix,
      mouseGrip: (from.mouseGrip ?? 0) * (1 - mix) + (next.mouseGrip ?? 0) * mix,
    };
    return true;
  }

  hand.pose = next;
  hand.from = null;
  return false;
}

function approach(value: number, target: number, blend: number, tolerance: number): number {
  const next = value + (target - value) * blend;
  return Math.abs(next - target) < tolerance ? target : next;
}

async function startBearScene(
  canvas: HTMLCanvasElement,
  displayContext: CanvasRenderingContext2D,
  status: HTMLParagraphElement,
  characters: HTMLFieldSetElement,
): Promise<void> {
  const header = characters.closest('header')!;
  const stage = canvas.closest<HTMLDivElement>('.scene-stage')!;
  const projectionControl = document.querySelector<HTMLInputElement>('#pet-key-projection')!;
  const projectionLayer = document.querySelector<HTMLDivElement>('#key-projections')!;
  let inputEnabled = true;
  let projectionEnabled = projectionControl.checked;
  let x11Drag: ReturnType<typeof createX11WindowDrag> | undefined;
  const depths = new Map<KeyPlacement, number>();
  const mouse = { ...mouseHome };
  const workstation = { pressDepths: depths, mouse, devicesFacePet: false };
  let character = syncCharacter();
  let refreshPetPreferences: (() => void) | undefined;

  function setSceneOpacity(percentage: number): void {
    const opacity = String(percentage / 100);
    if (stage.style.opacity !== opacity) stage.style.opacity = opacity;
  }

  if (tauri) {
    const { core } = tauri;
    try {
      await petWindow?.listen('pet-preferences', () => refreshPetPreferences?.());
    } catch (error) {
      console.error('监听桌宠设置失败', error);
    }
    try {
      const settings = await core.invoke<PetSettings>('get_pet_settings');
      inputEnabled = settings.inputEnabled;
      character = settings.preferences.character;
      projectionEnabled = settings.preferences.keyProjection;
      workstation.devicesFacePet = settings.preferences.devicesFacePet;
      setSceneOpacity(settings.preferences.opacity);
      if (settings.x11WindowDrag) {
        document.documentElement.classList.add('x11-pet');
        x11Drag = createX11WindowDrag(canvas, ({ x, y }) => core.invoke('move_x11_pet', { x, y }));
      }
    } catch (error) {
      console.error('读取桌宠设置失败', error);
    }
    canvas.tabIndex = 0;
    canvas.title = '按住头部揉一揉，拖动身体或键盘移动桌宠，右键打开桌宠菜单';
    canvas.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      void core.invoke('open_pet_menu', { x: event.clientX, y: event.clientY }).catch((error: unknown) => {
        console.error('打开桌宠菜单失败', error);
        setStatus('打开桌宠菜单失败');
      });
    });
  } else {
    projectionControl.addEventListener('change', () => setProjectionEnabled(projectionControl.checked));
    characters.addEventListener('change', () => selectCharacter(syncCharacter()));
  }

  let selectedCharacter = character;
  let characterSwitch: { to: Character; startedAt: number } | null = null;
  let gazeKey: KeyPlacement | undefined;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let entranceStartedAt: number | null = reducedMotion.matches || document.hidden ? null : performance.now();
  let exitStartedAt: number | null = null;
  const inputs = new Map<string, KeyMotion>();
  const motions = new Map<KeyPlacement, KeyMotion>();
  const left: HandMotion = { target: null, pose: null, from: null, travel: 1 };
  const right: HandMotion = { ...left };
  const headRub: HeadRubMotion = { x: 0, y: 0, amount: 0 };
  let headHitArea: HeadHitArea | null = null;
  let headRubGesture: HeadRubGesture | null = null;
  let pendingKeyTap: PendingKeyTap | null = null;
  let pointer: MousePosition | null = null;
  let nativeMouse = false;
  const desktopCore = tauri?.core;
  // Keep transparent clears and partial draws off the X11 window surface.
  const buffer = x11Drag ? document.createElement('canvas') : null;
  const bufferContext = buffer?.getContext('2d');
  const ctx = bufferContext ?? displayContext;
  const paintCanvas = bufferContext && buffer ? buffer : canvas;
  let canvasSize: { width: number; height: number } | undefined;
  const canvasProjections = x11Drag ? createCanvasKeyProjections() : undefined;
  const drag = x11Drag;
  const x11Input = desktopCore && drag && createX11InputReader(
    async () => {
      const dragging = drag.active;
      const actions = await desktopCore.invoke<X11Action[]>('take_x11_pet_input');
      // A drain started during a drag can resolve after the final native move.
      if (!dragging) return actions;
      return actions.map<X11Action>((action) => action.kind === 'mouse' ? { kind: 'activity' } : action);
    },
    processX11Input,
    (error: unknown) => console.error('读取 X11 键鼠输入失败', error),
  );
  let mouseIdleTimer: number | undefined;
  const typingPace = x11Drag && createTypingPace();
  const motionFrames = createMotionFrames(animate, frameInterval);
  let previousTime = 0;
  let typingStartedAt = -Infinity;
  let lastKeyPressAt = -Infinity;
  let sweat: { startedAt: number; lastPressAt: number } | null = null;
  let sweatIdleTimer: number | undefined;
  let lastActivityAt = performance.now();
  let activeIdle: { kind: IdleKind; startedAt: number } | null = null;
  let idleExit: IdleExit | null = null;
  let pendingSleep = false;
  let lastLongIdle: LongIdleKind | null = null;
  let lastShortIdleEndedAt = -Infinity;
  let shortIdleAttemptedForAt = -1;
  let shortIdleDelayMs = randomShortIdleDelay();
  let idleTimer: number | undefined;
  let idleTimerAt = Infinity;
  let fishingFrameVisible = false;
  let pendingKeyStatus: KeyMotion | undefined;
  let announcementAt = 0;
  let announcementTimer: number | undefined;
  let sceneLabel: string | undefined;

  function clearKeyAnnouncement(): void {
    if (announcementTimer !== undefined) window.clearTimeout(announcementTimer);
    announcementTimer = undefined;
    pendingKeyStatus = undefined;
  }

  function setStatus(text: string): void {
    clearKeyAnnouncement();
    if (status.textContent !== text) status.textContent = text;
  }

  function keyStatus(motion: KeyMotion): string {
    return `${character}${motion.holds > 0 ? '按下' : '松开'} ${motion.key.label} 键`;
  }

  function announceKey(): void {
    announcementTimer = undefined;
    if (!pendingKeyStatus || document.hidden || headRubGesture || characterSwitchPending()) {
      clearKeyAnnouncement();
      return;
    }
    const remaining = announcementAt - performance.now();
    if (remaining > 0) {
      announcementTimer = window.setTimeout(announceKey, Math.ceil(remaining));
      return;
    }
    setStatus(keyStatus(pendingKeyStatus));
  }

  function clearProjections(): void {
    if (!canvasProjections) {
      projectionLayer.replaceChildren();
    } else if (canvasProjections.animating) {
      canvasProjections.clear();
      scheduleMotion();
    }
  }

  function setProjectionEnabled(enabled: boolean): void {
    projectionEnabled = enabled;
    if (!enabled) clearProjections();
  }

  function fishingMotionAt(now: number): FishingMotion | null {
    if (reducedMotion.matches) {
      if (idleExit?.kind === 'fishing') idleExit = null;
      return activeIdle?.kind === 'fishing' ? { elapsedMs: fishingEnterMs, amount: 1 } : null;
    }
    if (activeIdle?.kind === 'fishing') {
      const elapsedMs = now - activeIdle.startedAt;
      return { elapsedMs, amount: Math.min(1, elapsedMs / fishingEnterMs) };
    }
    if (idleExit?.kind !== 'fishing') return null;
    const remaining = 1 - (now - idleExit.at) / fishingExitMs;
    if (remaining <= 0) {
      idleExit = null;
      return null;
    }
    const { elapsedMs } = idleExit;
    return { elapsedMs, amount: Math.min(1, elapsedMs / fishingEnterMs) * remaining };
  }

  function currentDeskIdleAt(now: number): DeskIdlePose | null {
    if (reducedMotion.matches) {
      if (idleExit?.kind === 'desk') idleExit = null;
      return activeIdle && activeIdle.kind !== 'fishing'
        ? deskIdlePoseAt(activeIdle.kind, deskIdleEnterMs[activeIdle.kind], true)
        : null;
    }
    if (activeIdle && activeIdle.kind !== 'fishing') {
      return deskIdlePoseAt(activeIdle.kind, now - activeIdle.startedAt, false);
    }
    if (idleExit?.kind === 'desk') {
      const pose = deskIdleExitPoseAt(idleExit.from, now - idleExit.at);
      if (!pose) idleExit = null;
      return pose;
    }
    return null;
  }

  function pickLongIdle(now: number): IdleKind {
    // 深夜（23:00–05:00）满 2 分钟或持续无操作满 8 分钟直接趴睡；常规时段在摸鱼与偷偷玩手机间轮换。
    if (isLateNight() || now - lastActivityAt >= deepSleepIdleMs) return 'sleep';
    const next: LongIdleKind = lastLongIdle
      ? (lastLongIdle === 'fishing' ? 'phone' : 'fishing')
      : (Math.random() < 0.5 ? 'fishing' : 'phone');
    lastLongIdle = next;
    return next;
  }

  function nextIdleWaitMs(now: number): number {
    const longRemaining = lastActivityAt + idleDelayMs - now;
    if (shortIdleAttemptedForAt !== lastActivityAt) {
      const shortIdleAt = Math.max(lastActivityAt + shortIdleDelayMs, lastShortIdleEndedAt + shortIdleCooldownMs);
      if (shortIdleAt < lastActivityAt + idleDelayMs) {
        return Math.min(longRemaining, shortIdleAt - now);
      }
    }
    return longRemaining;
  }

  function startIdle(kind: IdleKind, now: number): void {
    activeIdle = { kind, startedAt: now };
    pendingSleep = false;
    clearProjections();
    updateSceneLabel();
    setStatus(`${character}${idleDescriptions[kind]}`);
  }

  function beginIdleExit(now: number, queueSleep = false): void {
    if (!activeIdle) return;
    const elapsedMs = now - activeIdle.startedAt;
    if (isShortIdle(activeIdle.kind)) lastShortIdleEndedAt = now;
    if (!reducedMotion.matches) {
      idleExit = activeIdle.kind === 'fishing'
        ? { kind: 'fishing', at: now, elapsedMs }
        : { kind: 'desk', at: now, from: deskIdlePoseAt(activeIdle.kind, elapsedMs, false) };
    } else {
      idleExit = null;
    }
    const previousText = `${character}${idleDescriptions[activeIdle.kind]}`;
    activeIdle = null;
    pendingSleep = queueSleep;
    if (status.textContent === previousText) setStatus('');
    updateSceneLabel();
  }

  function armIdleTimer(now: number, waitMs: number): void {
    const delay = Math.max(1, Math.ceil(waitMs));
    idleTimerAt = now + delay;
    idleTimer = window.setTimeout(updateIdleScene, delay);
  }

  function scheduleIdleTick(now: number): void {
    window.clearTimeout(idleTimer);
    idleTimer = undefined;
    idleTimerAt = Infinity;
    if (document.hidden || !inputEnabled || entranceStartedAt !== null || exitStartedAt !== null
      || characterSwitchPending()) return;

    if (!activeIdle) {
      if (pendingSleep || idleExit) return;
      armIdleTimer(now, nextIdleWaitMs(now));
      return;
    }

    if (isShortIdle(activeIdle.kind)) {
      const remaining = activeIdle.startedAt + shortIdleDuration(activeIdle.kind) - now;
      if (remaining <= 0) {
        beginIdleExit(now);
        scheduleMotion();
        if (reducedMotion.matches) scheduleIdleTick(now);
        return;
      }
      if (reducedMotion.matches) {
        armIdleTimer(now, remaining);
        return;
      }
      const elapsed = now - activeIdle.startedAt;
      const enterMs = deskIdleEnterMs[activeIdle.kind];
      if (elapsed < enterMs) scheduleMotion();
      const wait = elapsed < enterMs ? enterMs - elapsed : deskIdleFrameMs;
      armIdleTimer(now, Math.min(wait, remaining));
      return;
    }

    const deepSleepRemaining = activeIdle.kind !== 'sleep' ? lastActivityAt + deepSleepIdleMs - now : Infinity;
    if (deepSleepRemaining <= 0) {
      beginIdleExit(now, true);
      scheduleMotion();
      return;
    }

    if (reducedMotion.matches) {
      if (Number.isFinite(deepSleepRemaining)) armIdleTimer(now, deepSleepRemaining);
      return;
    }

    const elapsed = now - activeIdle.startedAt;
    const enterMs = idleEnterDuration(activeIdle.kind);
    if (elapsed < enterMs) scheduleMotion();
    const wait = elapsed < enterMs
      ? enterMs - elapsed
      : activeIdle.kind === 'fishing'
        ? fishingFrameMs - (elapsed - fishingCycleStartMs + fishingEntryOffsetMs) % fishingFrameMs
        : deskIdleFrameMs;
    armIdleTimer(now, Math.min(wait, deepSleepRemaining));
  }

  function resetPaint(): void {
    ctx.setTransform(paintCanvas.width / scene.width, 0, 0, paintCanvas.height / scene.height, 0, 0);
    ctx.clearRect(0, 0, scene.width, scene.height);
  }

  function render(): void {
    if (canvasSize) resizeBackingStore(paintCanvas, canvasSize);
    resetPaint();
    try {
      drawScene(performance.now());
    } catch (error) {
      if (paintCanvas === canvas) throw error;
      paintCanvas.width = paintCanvas.width;
      console.error('绘制桌宠失败', error);
      return;
    }
    if (paintCanvas === canvas) return;

    if (canvasSize) resizeBackingStore(canvas, canvasSize);
    if (displayContext.globalCompositeOperation !== 'copy') displayContext.globalCompositeOperation = 'copy';
    displayContext.drawImage(paintCanvas, 0, 0);
  }

  function requestRender(): void {
    if (x11Drag) scheduleMotion();
    else render();
  }

  function drawScene(now: number): void {
    if (exitStartedAt !== null) {
      const elapsed = Math.min(now - exitStartedAt, exitMs);
      headHitArea = null;
      fishingFrameVisible = false;
      drawExit(ctx, elapsed, character, workstation);
      return;
    }
    if (entranceStartedAt !== null) {
      const elapsed = now - entranceStartedAt;
      if (elapsed < entranceMs) {
        headHitArea = null;
        fishingFrameVisible = false;
        drawEntrance(ctx, elapsed, character, workstation);
        return;
      }
      endEntrance(now);
    }
    let fishing = fishingMotionAt(now);
    let deskIdle = currentDeskIdleAt(now);
    if (!fishing && !deskIdle && !activeIdle && canEnterPendingSleep() && !characterSwitchPending()) {
      startIdle('sleep', now);
      fishing = fishingMotionAt(now);
      deskIdle = currentDeskIdleAt(now);
      scheduleIdleTick(now);
    }
    const amount = fishing && fishingFramesReady() && (reducedMotion.matches || seatedReferenceReady()) ? fishing.amount : 0;
    updateCharacterSwitch(now, amount === 0 && !deskIdle);
    const facing = gazeKey ? keyPosition(gazeKey, workstation.devicesFacePet).facing : 'left';
    if (characterSwitch) {
      headHitArea = null;
      fishingFrameVisible = false;
      try {
        drawCharacterSwitch(ctx, now - characterSwitch.startedAt, character, characterSwitch.to, facing, workstation);
        return;
      } catch (error) {
        console.error('播放角色交接失败', error);
        // A failed draw can leave nested transforms and clips on the canvas stack.
        paintCanvas.width = paintCanvas.width;
        completeCharacterSwitch(selectedCharacter);
        resetPaint();
      }
    }
    const sweatMotion = sweat && {
      elapsedMs: reducedMotion.matches ? 750 : now - sweat.startedAt,
      opacity: reducedMotion.matches ? 1
        : 1 - Math.min(1, Math.max(0, (now - sweat.lastPressAt - rapidKeyGapMs) / sweatFadeMs)),
    };
    fishingFrameVisible = amount >= fishingHandoff;
    if (!fishing || amount === 0) {
      headHitArea = drawBearScene(ctx, left.pose, right.pose, workstation, character, facing, headRub, sweatMotion,
        undefined, 1, deskIdle);
      if (!characterSwitchPending()) {
        const burst = seatedTyping() && typingPace?.burst(now);
        canvasProjections?.draw(ctx, now, character, workstation.devicesFacePet, reducedMotion.matches, burst);
      }
      return;
    }

    if (fishingFrameVisible) {
      const entryTime = fishingEntryFrame * fishingFrameMs;
      const elapsed = reducedMotion.matches ? 0
        : entryTime + fishingEntryOffsetMs + Math.max(0, fishing.elapsedMs - fishingCycleStartMs);
      const titleOpacity = easeInOut((amount - 0.82) / 0.18);
      drawSceneChair(ctx, character, { swivel: 1 });
      headHitArea = drawFishingFrame(ctx, character, elapsed, titleOpacity);
      // 唤醒时先把当前拍鱼动作收回交接帧，再沿同一段坐姿动画返回。
      const exitFrom = Math.min(1, fishing.elapsedMs / fishingEnterMs);
      if (idleExit?.kind === 'fishing' && amount < exitFrom && exitFrom > fishingHandoff) {
        ctx.save();
        ctx.globalAlpha = easeInOut((exitFrom - amount) / (exitFrom - fishingHandoff));
        headHitArea = drawFishingFrame(ctx, character, entryTime, 0);
        ctx.restore();
      }
      return;
    }
    headHitArea = drawBearScene(ctx, left.pose, right.pose, workstation, character, facing,
      headRub, sweatMotion, fishingChairMotion(amount));
  }

  function syncCharacter(): Character {
    return characters.querySelector<HTMLInputElement>('input:checked')?.value === '布布' ? '布布' : '一二';
  }

  function updateSceneLabel(): void {
    const label = exitStartedAt !== null ? `${character}正在蹬桌下班`
      : entranceStartedAt !== null ? `${character}正在从键盘后粗现`
      : characterSwitch ? `${character}正在交接给${characterSwitch.to}`
      : activeIdle === null ? `${character}坐在键盘和鼠标前` : `${character}${idleDescriptions[activeIdle.kind]}`;
    if (label === sceneLabel) return;
    sceneLabel = label;
    canvas.setAttribute('aria-label', label);
  }

  // 出场动画只在这里结束：播完、切换角色、窗口隐藏或开启「减少动态效果」时。
  function endEntrance(now = performance.now()): void {
    if (entranceStartedAt === null) return;
    entranceStartedAt = null;
    lastActivityAt = now;
    updateSceneLabel();
  }

  function characterSwitchPending(): boolean {
    return characterSwitch !== null || selectedCharacter !== character;
  }

  function completeCharacterSwitch(next: Character): void {
    characterSwitch = null;
    character = next;
    updateSceneLabel();
    setStatus(`已选择${character}`);
  }

  function updateCharacterSwitch(now: number, canStart: boolean): void {
    if (!characterSwitchPending()) return;

    const animateSwitch = !document.hidden && !reducedMotion.matches && switchSpritesReady() && seatedReferenceReady();
    if (!animateSwitch) {
      completeCharacterSwitch(selectedCharacter);
      if (reducedMotion.matches) scheduleIdleTick(now);
      return;
    }

    if (characterSwitch && now - characterSwitch.startedAt >= characterSwitchMs) {
      completeCharacterSwitch(characterSwitch.to);
    }
    // 快速切回时先完成当前交接，再按最后一次选择继续。
    if (!characterSwitch && selectedCharacter !== character && canStart) {
      characterSwitch = { to: selectedCharacter, startedAt: now };
      updateSceneLabel();
      setStatus(`正在切换到${selectedCharacter}`);
    }
  }

  function updateIdleScene(): void {
    window.clearTimeout(idleTimer);
    idleTimer = undefined;
    idleTimerAt = Infinity;
    if (document.hidden || !inputEnabled || entranceStartedAt !== null || exitStartedAt !== null
      || characterSwitchPending()) return;

    const now = performance.now();
    if (activeIdle === null) {
      if (pendingSleep || idleExit) {
        scheduleMotion();
        return;
      }
      // 移动鼠标时只记录时间，等到原来的定时器到期再按最新活动时间计算下一步。
      if (now >= lastActivityAt + idleDelayMs) {
        startIdle(pickLongIdle(now), now);
      } else if (
        shortIdleAttemptedForAt !== lastActivityAt
        && now - lastShortIdleEndedAt >= shortIdleCooldownMs
        && now >= lastActivityAt + shortIdleDelayMs
      ) {
        shortIdleAttemptedForAt = lastActivityAt;
        shortIdleDelayMs = randomShortIdleDelay();
        if (Math.random() < shortIdleTriggerChance) {
          startIdle(pickShortIdle(), now);
        } else {
          scheduleIdleTick(now);
          return;
        }
      } else {
        scheduleIdleTick(now);
        return;
      }
    }
    requestRender();
    scheduleIdleTick(now);
  }

  function recordActivity(): void {
    if (inputEnabled) wakeFromIdle();
  }

  function wakeFromIdle(): void {
    const now = performance.now();
    lastActivityAt = now;
    pendingSleep = false;
    if (activeIdle !== null) {
      beginIdleExit(now);
      scheduleIdleTick(now);
      scheduleMotion();
      return;
    }
    if (!idleExit && idleTimer !== undefined && idleTimerAt > now + nextIdleWaitMs(now)) {
      scheduleIdleTick(now);
    }
  }

  function selectCharacter(next: Character): void {
    if (selectedCharacter === next) return;
    selectedCharacter = next;
    endEntrance();
    wakeFromIdle();
    scheduleMotion();
    stopHeadRub();
    if (pendingKeyTap) pendingKeyTap.key = null;
    canvas.classList.remove('head-rub-hover');
    clearProjections();
    resetTyping();
    if (document.hidden) finishMotion();
  }

  function resizeBackingStore(surface: HTMLCanvasElement, { width, height }: { width: number; height: number }): void {
    if (surface.width !== width) surface.width = width;
    if (surface.height !== height) surface.height = height;
  }

  function resizeCanvas(): void {
    const box = canvas.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(box.width * scale));
    const height = Math.max(1, Math.round(box.height * scale));
    if (canvasSize?.width === width && canvasSize.height === height) return;
    canvasSize = { width, height };
    requestRender();
  }

  function keyForMousePaw(mouseActive: boolean): KeyMotion | null {
    let target: KeyMotion | null = null;
    // 右爪在画面左侧。交给鼠标后，按键剩余的回弹不再抢回这只爪。
    for (const motion of motions.values()) {
      if (keyPosition(motion.key, workstation.devicesFacePet).hand !== 'left') continue;
      const finishingRelease = !mouseActive && left.target === motion.key;
      if (motion.holds > 0 || motion.completingTap || motion.progress > keyReleaseForMouse || finishingRelease) {
        target = motion;
      }
    }
    return target;
  }

  function updateScene(seconds: number, immediate = false): boolean {
    const { devicesFacePet } = workstation;
    const mouseActive = mouseIdleTimer !== undefined;
    let leftTarget = keyTarget(keyForMousePaw(mouseActive), devicesFacePet);
    let rightTarget: KeyMotion | null = null;
    let activeKey: KeyPlacement | undefined;
    depths.clear();
    for (const [key, motion] of motions) {
      // 顺序按最近一次按下更新。每只爪优先照顾自己这侧最后按的键。
      if (keyPosition(key, devicesFacePet).hand === 'right') rightTarget = motion;
      if (motion.holds > 0 || motion.completingTap) activeKey = key;
      const depth = pressDepthAt(motion.progress);
      if (depth > 0) depths.set(key, depth);
    }
    // 松键回弹时保持原朝向，避免在连续敲键之间闪回左侧。
    if (activeKey || motions.size === 0) gazeKey = activeKey;

    let mouseMoving = false;
    if (!leftTarget && (mouseActive || left.target === 'mouse')) {
      const goal = mouseActive ? 1 : 0;
      const swing = approach(left.pose?.swing ?? 0, goal, immediate ? 1 : 1 - Math.exp(-18 * seconds), 0.004);
      mouseMoving = swing !== goal;
      if (swing > 0) {
        leftTarget = { id: 'mouse', pose: { aim: mouseGripPoint(mouse), swing, pressDepth: 0, mouseGrip: 1 } };
      }
    }
    const leftMoving = updateHand(left, leftTarget, seconds);
    const rightMoving = updateHand(right, keyTarget(rightTarget, devicesFacePet), seconds);
    const rubX = headRubGesture?.offset.x ?? 0;
    const rubY = headRubGesture?.offset.y ?? 0;
    const rubAmount = headRubGesture ? 1 : 0;
    const rubBlend = immediate ? 1 : 1 - Math.exp(-(headRubGesture ? 24 : 16) * seconds);
    headRub.x = approach(headRub.x, rubX, rubBlend, 0.1);
    headRub.y = approach(headRub.y, rubY, rubBlend, 0.1);
    headRub.amount = approach(headRub.amount, rubAmount, rubBlend, 0.006);
    const headMoving = headRub.x !== rubX || headRub.y !== rubY || headRub.amount !== rubAmount;
    return leftMoving || rightMoving || mouseMoving || headMoving;
  }

  function seatedTyping(): boolean {
    return entranceStartedAt === null && exitStartedAt === null && !activeIdle && !idleExit && !pendingSleep
      && !characterSwitchPending() && !headRubGesture && headRub.amount === 0 && !x11Drag?.active
      && mouseIdleTimer === undefined && left.target !== 'mouse' && (motions.size > 0 || lastKeyPressAt > -Infinity);
  }

  function frameInterval(time: number): number {
    if (!typingPace) return 0;
    return seatedTyping() && canvas.width === canvasSize?.width && canvas.height === canvasSize.height
      ? typingPace.interval(time) : 1000 / 30;
  }

  function samplePaws(): void {
    let latestLeft: KeyMotion | undefined;
    let latestRight: KeyMotion | undefined;
    for (const motion of motions.values()) {
      if (keyPosition(motion.key, workstation.devicesFacePet).hand === 'left') latestLeft = motion;
      else latestRight = motion;
    }
    for (const [key, motion] of motions) {
      if (motion === latestLeft || motion === latestRight) continue;
      motion.completingTap = false;
      motion.progress = motion.holds > 0 ? 1 : 0;
      if (motion.holds === 0) motions.delete(key);
    }
  }

  function animate(time: number): boolean {
    const typing = seatedTyping();
    const startedAt = performance.now();
    if (typing && typingPace?.burst(time) && motions.size > 2) samplePaws();
    if (reducedMotion.matches) {
      settleMotion();
      render();
      if (typing) typingPace?.recordPaint(time, performance.now() - startedAt);
      return canvasProjections?.animating ?? false;
    }
    const seconds = previousTime === 0 ? 1 / 60 : Math.min((time - previousTime) / 1_000, 0.08);
    previousTime = time;
    let keysMoving = false;

    for (const [key, motion] of motions) {
      const held = motion.holds > 0 ? 1 : 0;
      // 即使在首帧前松手，短敲也会先碰一次键帽，再开始回弹。
      const target = motion.completingTap ? 1 : held;
      const speed = target > motion.progress ? 19 : 17;
      motion.progress += (target - motion.progress) * (1 - Math.exp(-speed * seconds));
      if (motion.completingTap && motion.progress >= minTapProgress) motion.completingTap = false;
      if (!motion.completingTap && Math.abs(held - motion.progress) < 0.005) motion.progress = held;
      if (motion.progress === 0 && !motion.completingTap && !held) motions.delete(key);
      keysMoving ||= motion.completingTap || motion.progress !== held;
    }

    const handsMoving = updateScene(seconds);
    render();
    if (typing) typingPace?.recordPaint(time, performance.now() - startedAt);
    const idleEntering = !document.hidden && activeIdle !== null
      && time - activeIdle.startedAt < idleEnterDuration(activeIdle.kind);
    if (keysMoving || handsMoving || idleEntering || sceneAnimating()) {
      return true;
    }
    previousTime = 0;
    if (!activeIdle && !idleExit && !pendingSleep) scheduleIdleTick(performance.now());
    return false;
  }

  function canEnterPendingSleep(): boolean {
    return pendingSleep && inputEnabled && !document.hidden;
  }

  function sceneAnimating(): boolean {
    if (exitStartedAt !== null) return performance.now() - exitStartedAt < exitMs;
    return Boolean(canvasProjections?.animating || sweat || idleExit || canEnterPendingSleep()
      || characterSwitchPending() || entranceStartedAt !== null);
  }

  function settleMotion(): void {
    for (const [key, motion] of motions) {
      motion.completingTap = false;
      motion.progress = motion.holds > 0 ? 1 : 0;
      if (motion.progress === 0) motions.delete(key);
    }
    updateScene(changeKeySeconds, true);
  }

  function finishMotion(): void {
    motionFrames.cancel();
    previousTime = 0;
    if (reducedMotion.matches) endEntrance();
    settleMotion();
    if (x11Drag) {
      if (document.hidden) updateCharacterSwitch(performance.now(), false);
      else scheduleMotion();
      return;
    }
    render();
    if (!reducedMotion.matches && sceneAnimating()) scheduleMotion();
  }

  function scheduleMotion(): void {
    if (reducedMotion.matches && !x11Drag) finishMotion();
    else motionFrames.request();
  }

  function updateInput(motion: KeyMotion): void {
    if (x11Drag) {
      pendingKeyStatus = motion;
      announcementAt = performance.now() + keyAnnouncementQuietMs;
      announcementTimer ??= window.setTimeout(announceKey, keyAnnouncementQuietMs);
    } else setStatus(keyStatus(motion));
    scheduleMotion();
  }

  function clearSweat(): void {
    window.clearTimeout(sweatIdleTimer);
    sweatIdleTimer = undefined;
    sweat = null;
  }

  function resetTyping(): void {
    typingStartedAt = -Infinity;
    lastKeyPressAt = -Infinity;
    typingPace?.reset();
    clearKeyAnnouncement();
    clearSweat();
  }

  function expireSweat(): void {
    const remaining = lastKeyPressAt + rapidKeyGapMs + sweatFadeMs - performance.now();
    if (remaining > 0) {
      sweatIdleTimer = window.setTimeout(expireSweat, Math.ceil(remaining));
      return;
    }
    clearSweat();
    scheduleMotion();
  }

  function recordKeyPress(): void {
    if (characterSwitchPending()) return;
    const now = performance.now();
    if (now - lastKeyPressAt > rapidKeyGapMs) typingStartedAt = now;
    lastKeyPressAt = now;
    if (now - typingStartedAt <= sweatDelayMs) return;

    if (sweat) sweat.lastPressAt = now;
    else sweat = { startedAt: now, lastPressAt: now };
    sweatIdleTimer ??= window.setTimeout(expireSweat, rapidKeyGapMs + sweatFadeMs);
  }

  function projectKey(key: KeyPlacement): void {
    if (projectionEnabled && !fishingFrameVisible && !characterSwitchPending() && entranceStartedAt === null) {
      if (canvasProjections) canvasProjections.show(key);
      else showKeyProjection(projectionLayer, key, character, workstation.devicesFacePet);
    }
  }

  function hold(source: string, key: KeyPlacement, fromKeyboard = false, project = projectKey): void {
    if (inputs.has(source)) return;
    if (fromKeyboard) recordKeyPress();
    const motion = motions.get(key) ?? { key, holds: 0, progress: 0, completingTap: false };
    inputs.set(source, motion);
    if (motion.holds++ > 0) {
      if (fromKeyboard) scheduleMotion();
      return;
    }
    motion.completingTap = true;
    motions.delete(key);
    motions.set(key, motion);
    project(key);
    updateInput(motion);
  }

  function release(source: string): void {
    const motion = inputs.get(source);
    if (!motion) return;
    inputs.delete(source);
    if (--motion.holds === 0) updateInput(motion);
  }

  function preserveBrowserShortcut(event: KeyboardEvent): boolean {
    return event.code === 'Tab' || event.code === 'Escape' || event.metaKey || event.ctrlKey || event.altKey;
  }

  window.addEventListener('keydown', (event) => {
    if (!inputEnabled || exitStartedAt !== null) return;
    recordActivity();
    if (event.target instanceof Element && header.contains(event.target)
      && (event.code === 'Space' || event.code === 'Enter' || event.code.startsWith('Arrow'))) return;
    const key = keyForCode(event.code);
    if (!key) return;
    if (!preserveBrowserShortcut(event)) event.preventDefault();
    if (!event.repeat) {
      typingPace?.recordEdges(1, performance.now());
      hold(`key:${event.code}`, key, true);
    }
  });

  window.addEventListener('keyup', (event) => {
    if (!inputEnabled || exitStartedAt !== null) return;
    recordActivity();
    const source = `key:${event.code}`;
    if (!inputs.has(source)) return;
    typingPace?.recordEdges(1, performance.now());
    if (!preserveBrowserShortcut(event)) event.preventDefault();
    release(source);
  });

  function resetPointer(): void {
    pointer = null;
    window.clearTimeout(mouseIdleTimer);
    mouseIdleTimer = undefined;
  }

  function moveMouse(deltaX: number, deltaY: number): void {
    if (headRubGesture || x11Drag?.active) return;
    if (!keyForMousePaw(true)) {
      // 换算桌面上的相对位移，在键盘左侧给鼠标留一小块活动范围。
      const dx = deltaX * scene.width / Math.max(1, canvas.clientWidth) * 0.18;
      const dy = deltaY * scene.height / Math.max(1, canvas.clientHeight) * 0.18;
      mouse.x = Math.max(mouseHome.x - 10, Math.min(mouseHome.x + 10, mouse.x + dx));
      mouse.y = Math.max(mouseHome.y - 12, Math.min(mouseHome.y + 12, mouse.y + dy));
    }
    window.clearTimeout(mouseIdleTimer);
    mouseIdleTimer = window.setTimeout(() => {
      mouseIdleTimer = undefined;
      scheduleMotion();
    }, mouseIdleDelayMs);
    scheduleMotion();
  }

  window.addEventListener('pointermove', (event) => {
    if (event.pointerType !== 'mouse' || !inputEnabled) return;
    if (x11Drag?.active) return;
    recordActivity();
    if (headRubGesture?.pointerId === event.pointerId) {
      if ((event.buttons & 1) === 0) {
        if (stopHeadRub()) scheduleMotion();
        return;
      }
      capturePointer(event);
      const point = scenePoint(event);
      const dx = point.x - headRubGesture.start.x;
      const dy = point.y - headRubGesture.start.y;
      // 保留鼠标移动方向，限制拖出头部后颈部的摆幅。
      const scale = Math.max(1, Math.hypot(dx, dy) / headRubRadius);
      headRubGesture.offset = { x: dx / scale, y: dy / scale };
      scheduleMotion();
      return;
    }
    if (pendingKeyTap?.press.pointerId === event.pointerId) {
      if ((event.buttons & 1) === 0) {
        finishKeyTap(false);
      } else if (movedPastTap(event, pendingKeyTap.press)) {
        if (x11Drag) {
          startX11Drag(event, pendingKeyTap.press);
          pendingKeyTap = null;
        } else {
          finishKeyTap(false);
          void petWindow?.startDragging();
        }
      }
      return;
    }
    if (!petWindow && event.target === canvas) canvas.classList.toggle('head-rub-hover', isOnHead(scenePoint(event)));
    if (nativeMouse) return;
    const next = { x: event.clientX, y: event.clientY };
    if (pointer && next.x === pointer.x && next.y === pointer.y) return;
    moveMouse(pointer ? next.x - pointer.x : 0, pointer ? next.y - pointer.y : 0);
    pointer = next;
  });

  document.documentElement.addEventListener('pointerleave', (event) => {
    if (event.pointerType !== 'mouse' || x11Drag?.active) return;
    recordActivity();
    if (nativeMouse || !pointer) return;
    resetPointer();
    scheduleMotion();
  });

  function scenePoint(event: PointerEvent): MousePosition {
    const box = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - box.left) * scene.width / box.width,
      y: (event.clientY - box.top) * scene.height / box.height,
    };
  }

  function isOnHead(point: MousePosition): boolean {
    if (!headHitArea) return false;
    ctx.save();
    ctx.setTransform(headHitArea.transform);
    const hit = ctx.isPointInPath(headHitArea.path, point.x * canvas.width / scene.width, point.y * canvas.height / scene.height);
    ctx.restore();
    return hit;
  }

  function stopHeadRub(): boolean {
    if (!headRubGesture) return false;
    const { pointerId } = headRubGesture;
    headRubGesture = null;
    if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
    canvas.classList.remove('head-rubbing');
    setStatus('');
    return true;
  }

  function movedPastTap(event: MouseEvent, press: MouseEvent): boolean {
    if (x11Drag) return Math.hypot(event.screenX - press.screenX, event.screenY - press.screenY) >= windowDragThreshold;
    return Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) >= windowDragThreshold;
  }

  function finishKeyTap(tapped: boolean): void {
    if (!pendingKeyTap) return;
    const { press: { pointerId }, key } = pendingKeyTap;
    pendingKeyTap = null;
    if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
    if (tapped && key) {
      const source = `pointer:${pointerId}`;
      hold(source, key);
      release(source);
    }
  }

  if (!petWindow) canvas.addEventListener('pointerleave', () => canvas.classList.remove('head-rub-hover'));

  function startWindowDrag(event: PointerEvent): void {
    if (x11Drag && event.pointerType === 'mouse') startX11Drag(event);
    else void petWindow?.startDragging();
  }

  function startX11Drag(event: PointerEvent, press?: PointerEvent): void {
    const mouseWasActive = mouseIdleTimer !== undefined;
    resetPointer();
    if (mouseWasActive) scheduleMotion();
    x11Drag?.start(event, press);
  }

  function capturePointer(event: PointerEvent): void {
    if (x11Drag && event.pointerType === 'mouse') captureX11Pointer(canvas, event.pointerId);
    else if (!canvas.hasPointerCapture(event.pointerId)) canvas.setPointerCapture(event.pointerId);
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || (event.ctrlKey && navigator.platform.startsWith('Mac')) || exitStartedAt !== null) return;
    if (x11Drag && event.isPrimary && event.pointerType === 'mouse') {
      // A previous GTK grab may have ended outside the webview.
      if (stopHeadRub()) scheduleMotion();
      finishKeyTap(false);
      x11Drag.cancel();
    }
    if (!inputEnabled) {
      if (event.isPrimary) startWindowDrag(event);
      return;
    }
    const point = scenePoint(event);
    const key = fishingFrameVisible || characterSwitch || entranceStartedAt !== null
      ? undefined : keyAtPoint(point.x, point.y, workstation.devicesFacePet);
    if (!key) {
      if (event.isPrimary && event.pointerType === 'mouse' && isOnHead(point)) {
        capturePointer(event);
        headRubGesture = { pointerId: event.pointerId, start: point, offset: { x: 0, y: 0 } };
        resetPointer();
        canvas.classList.remove('head-rub-hover');
        canvas.classList.add('head-rubbing');
        setStatus(`正在揉${character}的头`);
        scheduleMotion();
      } else if (petWindow && event.isPrimary) startWindowDrag(event);
      return;
    }
    capturePointer(event);
    if (petWindow && event.isPrimary && event.pointerType === 'mouse') {
      pendingKeyTap = { press: event, key };
    } else {
      hold(`pointer:${event.pointerId}`, key);
    }
  });
  const endPointer = (event: PointerEvent) => {
    if (headRubGesture?.pointerId === event.pointerId && stopHeadRub()) scheduleMotion();
    if (pendingKeyTap?.press.pointerId === event.pointerId) {
      const released = event.type === 'pointerup' && event.button === 0;
      const moved = movedPastTap(event, pendingKeyTap.press);
      if (x11Drag && released && moved) startX11Drag(event, pendingKeyTap.press);
      finishKeyTap(released && !moved);
    }
    release(`pointer:${event.pointerId}`);
  };
  window.addEventListener('pointerup', endPointer);
  window.addEventListener('pointercancel', endPointer);
  window.addEventListener('pointerdown', recordActivity);
  window.addEventListener('pointerup', recordActivity);
  window.addEventListener('wheel', recordActivity, { passive: true });
  canvas.addEventListener('lostpointercapture', (event) => {
    const isGesture = headRubGesture?.pointerId === event.pointerId || pendingKeyTap?.press.pointerId === event.pointerId;
    if (!isGesture || (!x11Drag && (event.buttons & 1) === 0)) endPointer(event);
  });
  window.addEventListener('mouseup', (event) => {
    if (event.button !== 0) return;
    if (stopHeadRub()) scheduleMotion();
    if (pendingKeyTap) finishKeyTap(!movedPastTap(event, pendingKeyTap.press));
  });

  function resetInput(cancelGestures = true, cancelWindowDrag = cancelGestures): void {
    // 失焦清空所有输入来源，防止系统把 keyup 送给其他窗口时留下压住的键。
    inputs.clear();
    motions.clear();
    resetTyping();
    if (cancelGestures) {
      stopHeadRub();
      finishKeyTap(false);
    }
    if (cancelWindowDrag) x11Drag?.cancel();
    canvas.classList.remove('head-rub-hover');
    resetPointer();
    if (headRubGesture) {
      scheduleMotion();
    } else {
      if (activeIdle === null) setStatus('');
      finishMotion();
    }
  }

  function processMouseInput(payload: MouseAction): void {
    if (!inputEnabled || document.hidden || exitStartedAt !== null) return;
    recordActivity();
    if (payload.kind === 'mouse') {
      nativeMouse = true;
      moveMouse(payload.dx, payload.dy);
    }
  }

  function reconcileX11Keys(pressed: readonly string[]): void {
    const held = new Set(pressed);
    for (const source of inputs.keys()) {
      if (source.startsWith('background:') && !held.has(source.slice('background:'.length))) release(source);
    }
    for (const code of pressed) {
      const key = keyForCode(code);
      if (key) hold(`background:${code}`, key, false, () => {});
    }
  }

  function processX11Input(actions: X11Action[]): void {
    if (!inputEnabled || document.hidden || exitStartedAt !== null) return;
    let projection: KeyPlacement | undefined;
    const rememberProjection = (key: KeyPlacement) => { projection = key; };
    if (actions.some((action) => action.kind === 'mouse' || action.kind === 'activity'
        || (action.kind === 'keyState' && action.edges > 0))) recordActivity();
    for (const action of actions) {
      switch (action.kind) {
        case 'mouse':
          nativeMouse = true;
          moveMouse(action.dx, action.dy);
          break;
        case 'keyState': {
          if (document.hasFocus()) {
            reconcileX11Keys([]);
            break;
          }
          if (action.edges) typingPace?.recordEdges(action.edges, performance.now());
          if (action.taps.some((code) => keyForCode(code))) recordKeyPress();
          // Brief taps can be absent from the held snapshot. Sample those
          // first, then apply the authoritative held keys (including releases).
          for (const code of action.taps) {
            const key = keyForCode(code);
            if (key) hold(`background:${code}`, key, false, rememberProjection);
          }
          reconcileX11Keys(action.pressed);
          break;
        }
        case 'reset':
          nativeMouse = false;
          reconcileX11Keys([]);
          resetPointer();
          projection = undefined;
          scheduleMotion();
          break;
      }
    }
    if (projection) projectKey(projection);
  }

  window.addEventListener('blur', () => {
    resetInput(true, false);
    x11Input?.notify();
  });
  if (petWindow && desktopCore) {
    let preferenceRequest = 0;
    refreshPetPreferences = () => {
      const request = ++preferenceRequest;
      void desktopCore.invoke<PetPreferences>('get_pet_preferences').then((preferences) => {
        if (request === preferenceRequest) applyPetPreferences(preferences);
      }).catch((error: unknown) => console.error('刷新桌宠设置失败', error));
    };
    // Reconcile writes made while the startup snapshot was being applied.
    refreshPetPreferences();

    void petWindow.listen<boolean>('pet-input-enabled', ({ payload }) => {
      if (inputEnabled === payload) return;
      x11Input?.invalidate();
      nativeMouse = false;
      inputEnabled = payload;
      resetInput(true, !x11Drag);
      clearProjections();
      if (inputEnabled) {
        refreshPetPreferences?.();
        wakeFromIdle();
      }
      updateIdleScene();
      x11Input?.notify();
    });
    function applyPetPreferences(payload: PetPreferences): void {
      selectCharacter(payload.character);
      setSceneOpacity(payload.opacity);
      if (workstation.devicesFacePet !== payload.devicesFacePet) {
        workstation.devicesFacePet = payload.devicesFacePet;
        if (pendingKeyTap) pendingKeyTap.key = null;
        clearProjections();
        if (left.target === 'mouse') left.from = null;
        else updateHand(left, null, 0);
        updateHand(right, null, 0);
        scheduleMotion();
      }
      setProjectionEnabled(payload.keyProjection);
    }
    void petWindow.listen<PetAction>('pet-input', ({ payload }) => {
      if (payload.kind === 'inputReady') {
        x11Input?.notify();
        return;
      }
      if (payload.kind === 'reset') nativeMouse = false;
      if (!inputEnabled || document.hidden || exitStartedAt !== null) return;
      if (payload.kind === 'mouse' || payload.kind === 'activity') {
        processMouseInput(payload);
      } else if (payload.kind === 'reset') {
        resetInput(true, false);
      } else if (payload.kind === 'key' || payload.kind === 'backgroundKey') {
        recordActivity();
        const source = `background:${payload.code}`;
        if (!payload.down) {
          // 松开前可能已经把焦点切回桌宠。
          release(source);
        } else if (payload.kind === 'backgroundKey' || !document.hasFocus()) {
          const key = keyForCode(payload.code);
          if (key) hold(source, key, true);
        }
      }
    }).then(() => {
      // Pick up activity that arrived before this listener was registered.
      x11Input?.notify();
    });
    void petWindow.listen('pet-exit', () => {
      if (exitStartedAt !== null) return;
      endEntrance();
      wakeFromIdle();
      resetInput();
      clearProjections();
      exitStartedAt = performance.now();
      updateSceneLabel();
      scheduleMotion();
    });
    window.addEventListener('focus', () => {
      refreshPetPreferences?.();
      resetInput(false);
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      x11Input?.invalidate();
      endEntrance();
      resetInput();
      clearProjections();
    } else {
      refreshPetPreferences?.();
      x11Input?.notify();
      requestRender();
    }
    updateIdleScene();
  });
  reducedMotion.addEventListener('change', () => {
    clearProjections();
    finishMotion();
    if (activeIdle !== null || pendingSleep) updateIdleScene();
  });
  new ResizeObserver(resizeCanvas).observe(canvas);
  window.addEventListener('resize', resizeCanvas);
  redrawWhenChairLoads(requestRender);
  redrawWhenExitLoads(requestRender);
  updateSceneLabel();
  resizeCanvas();
  if (entranceStartedAt !== null) scheduleMotion();
  updateIdleScene();
}
