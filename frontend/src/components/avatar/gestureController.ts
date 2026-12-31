import * as THREE from "three";
import type { AvatarState } from "../../types";
import {
  captureRestFrame,
  computeSwingWorldAxis,
  deriveRigAxes,
  worldAxisToLocal,
  type RestFrameCache,
} from "./rigAxes";

// --- Named Configuration Constants ---
export const GESTURES_ENABLED = true;

const DEG2RAD = Math.PI / 180;
const PROBE_ANGLE_RAD = 10 * DEG2RAD;
const PROBE_MIN_MOVE_M = 0.001; // 1 mm
const MAX_DT_S = 0.05;

// Critically damped spring time constants (seconds)
export const TAU_ARMS = 0.35;
export const TAU_FINGERS = 0.45;
export const TAU_HEAD = 0.28;
export const TAU_BODY = 0.35;

// Hard limits (degrees -> radians)
export const ADDUCT_MIN_RAD = 0;
export const ADDUCT_MAX_RAD = 45 * DEG2RAD;
export const ELBOW_MIN_RAD = 0;
export const ELBOW_MAX_RAD = 120 * DEG2RAD;
export const WRIST_MAX_RAD = 25 * DEG2RAD;
export const FINGER_PHALANX_MAX_RAD = 70 * DEG2RAD;
export const FINGER_SPLIT = [0.45, 0.35, 0.20] as const;

// Base posture (degrees)
export const BASE_CLAVICLE_DROP_DEG = 2.5;
export const BASE_BREATH_LIFT_DEG = 0.8;
export const BASE_ARM_ADDUCT_DEG = 36;
export const BASE_ARM_FORWARD_DEG = 8;
export const BASE_ELBOW_FLEX_DEG = 22;
export const BASE_WRIST_INWARD_DEG = 5;
export const BASE_FINGER_CURL_DEG = [8, 14, 18, 22, 26] as const; // thumb, index, middle, ring, pinky

// Idle drift & breathing
export const IDLE_DRIFT_MAX_DEG = 1.5;
export const DRIFT_PERIODS_R = [6.5, 4.1] as const;
export const DRIFT_PERIODS_L = [8.2, 5.3] as const;
export const BREATH_PERIOD_S = 4.4;

// Speaking phrase envelope & beat parameters
export const PHRASE_TAU_ATTACK_S = 0.25;
export const PHRASE_TAU_RELEASE_S = 0.7;
export const PHRASE_SYNTHETIC_LEVEL = 0.6;
export const BEAT_RISE_THRESH = 0.12;
export const BEAT_LOW_THRESH = 0.06;
export const BEAT_MIN_LOW_S = 0.35;
export const BEAT_INTERVAL_MIN_S = 2.4;
export const BEAT_INTERVAL_MAX_S = 4.2;
export const BEAT_MIN_GAP_S = 1.4;
export const BEAT_AMP_MIN_DEG = 35;
export const BEAT_AMP_MAX_DEG = 55;
export const BEAT_WRIST_FLEX_DEG = 10;
export const BEAT_ATTACK_S = 0.35;
export const BEAT_HOLD_S = 0.3;
export const BEAT_RELEASE_S = 0.5;
export const BEAT_TOTAL_S = BEAT_ATTACK_S + BEAT_HOLD_S + BEAT_RELEASE_S;

// No-bone fallback limits
const FALLBACK_ROOT_ROT_MAX_RAD = 1.5 * DEG2RAD;
const FALLBACK_ROOT_SCALE_AMP = 0.004;

export interface SpringState {
  x: number;
  v: number;
}

export function stepSpring(
  s: SpringState,
  target: number,
  tau: number,
  dt: number
): void {
  const safeDt = Math.min(MAX_DT_S, Math.max(0, dt));
  if (safeDt === 0) return;
  const omega = 2 / Math.max(0.01, tau);
  const e = Math.exp(-omega * safeDt);
  const d = s.x - target;
  const tmp = (s.v + omega * d) * safeDt;
  s.x = target + (d + tmp) * e;
  s.v = (s.v - omega * tmp) * e;
}

export function snapSpring(s: SpringState, target: number): void {
  s.x = target;
  s.v = 0;
}

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SwingChannel {
  rest: RestFrameCache;
  axisLocal: THREE.Vector3;
  sign: number;
}

interface SideArmRig {
  sideLabel: "L" | "R";
  sideSign: 1 | -1;
  clavicleDrop: SwingChannel | null;
  armAdduct: SwingChannel | null;
  armForward: SwingChannel | null;
  elbowFlex: SwingChannel | null;
  wristInward: SwingChannel | null;
  wristFlex: SwingChannel | null;
  forearmBone: THREE.Object3D | null;
  fingers: Array<SwingChannel[]>; // 5 fingers, each up to 3 phalanges
}

export interface GestureInput {
  state: AvatarState;
  speechLevel: number;
  synthetic: boolean;
  reducedMotion?: boolean;
}

export interface GestureDiagnostics {
  enabled: boolean;
  activeGroups: string[];
  skippedChannels: string[];
  skippedFingers: string[];
  currentBeatArm: "none" | "left" | "right" | "both";
  phraseLevel: number;
  hasClavicles: boolean;
  hasFingers: boolean;
}

export interface GestureController {
  update: (dt: number, input: GestureInput) => void;
  snapToState: (state: AvatarState, reducedMotion?: boolean) => void;
  resetVelocities: () => void;
  getElbowWorldY: () => number | null;
  diagnostics: GestureDiagnostics;
}

// Pre-allocated scratch math (zero per-frame allocations)
const _qCompose = new THREE.Quaternion();
const _qStep = new THREE.Quaternion();
const _vWorld = new THREE.Vector3();

function composeBoneChannels(
  rest: RestFrameCache,
  channels: Array<{ ch: SwingChannel | null; angle: number }>
): void {
  _qCompose.copy(rest.restLocalQuat);
  for (let i = 0; i < channels.length; i++) {
    const item = channels[i];
    if (!item.ch || item.angle === 0) continue;
    _qStep.setFromAxisAngle(item.ch.axisLocal, item.ch.sign * item.angle);
    _qCompose.multiply(_qStep);
  }
  rest.bone.quaternion.copy(_qCompose);
}

function composeAxisChannels(
  rest: RestFrameCache,
  axes: Array<{ axisLocal: THREE.Vector3; angle: number }>
): void {
  _qCompose.copy(rest.restLocalQuat);
  for (let i = 0; i < axes.length; i++) {
    const item = axes[i];
    if (item.angle === 0) continue;
    _qStep.setFromAxisAngle(item.axisLocal, item.angle);
    _qCompose.multiply(_qStep);
  }
  rest.bone.quaternion.copy(_qCompose);
}

const FINGER_NAMES = ["thumb", "index", "middle", "ring", "pinky"] as const;

function classifyFingerIndex(name: string): number | null {
  const n = name.toLowerCase();
  if (/finger0|thumb/.test(n)) return 0;
  if (/finger1|index/.test(n)) return 1;
  if (/finger2|middle/.test(n)) return 2;
  if (/finger3|ring/.test(n)) return 3;
  if (/finger4|pinky|little/.test(n)) return 4;
  return null;
}

export function createGestureController(
  root: THREE.Object3D,
  options?: { seed?: number; enabled?: boolean }
): GestureController {
  const enabled = options?.enabled ?? GESTURES_ENABLED;
  const rng = createMulberry32(options?.seed ?? 26047);

  const diagnostics: GestureDiagnostics = {
    enabled,
    activeGroups: [],
    skippedChannels: [],
    skippedFingers: [],
    currentBeatArm: "none",
    phraseLevel: 0,
    hasClavicles: false,
    hasFingers: false,
  };

  if (!enabled) {
    return {
      update: () => {},
      snapToState: () => {},
      resetVelocities: () => {},
      getElbowWorldY: () => null,
      diagnostics,
    };
  }

  const { up, lateral, forward } = deriveRigAxes(root);
  const allObjects: THREE.Object3D[] = [];
  root.traverse((o) => allObjects.push(o));

  // Classify bones (forearm classified FIRST)
  const forearms: THREE.Object3D[] = [];
  const upperArms: THREE.Object3D[] = [];
  const clavicles: THREE.Object3D[] = [];
  const hands: THREE.Object3D[] = [];
  let spineBone: THREE.Object3D | null = null;
  let neckBone: THREE.Object3D | null = null;
  let headBone: THREE.Object3D | null = null;

  for (const obj of allObjects) {
    const n = obj.name;
    if (!n) continue;
    if (/forearm|lowerarm|lower_arm/i.test(n)) {
      forearms.push(obj);
    } else if (/upper.?arm/i.test(n) || (/arm$/i.test(n) && !/forearm|lowerarm/i.test(n))) {
      upperArms.push(obj);
    } else if (/clavicle|shoulder/i.test(n)) {
      clavicles.push(obj);
    } else if ((/hand$|wrist/i.test(n)) && !/finger/i.test(n)) {
      hands.push(obj);
    } else if (/spine|chest/i.test(n)) {
      // Prefer highest spine/chest bone (e.g. Spine2 or Chest)
      if (!spineBone || /spine2|chest/i.test(n)) {
        spineBone = obj;
      }
    } else if (/neck/i.test(n) && !neckBone) {
      neckBone = obj;
    } else if ((/head$|head /i.test(n)) && !/headtop|head_end/i.test(n) && !headBone) {
      headBone = obj;
    }
  }

  // Helper: side from world position (left is positive along `lateral`)
  const getSideSign = (obj: THREE.Object3D): 1 | -1 => {
    obj.getWorldPosition(_vWorld);
    return _vWorld.dot(lateral) >= 0 ? 1 : -1;
  };

  const pickBySide = (list: THREE.Object3D[], sideSign: 1 | -1): THREE.Object3D | null =>
    list.find((o) => getSideSign(o) === sideSign) || null;

  // Build & probe a swing channel
  const buildSwingChannel = (
    bone: THREE.Object3D,
    rest: RestFrameCache,
    restDirWorld: THREE.Vector3,
    targetDirWorld: THREE.Vector3,
    intendedMoveDir: THREE.Vector3,
    label: string,
    tipChild?: THREE.Object3D | null,
    virtualTipLocal?: THREE.Vector3 | null
  ): SwingChannel | null => {
    const axisWorld = computeSwingWorldAxis(restDirWorld, targetDirWorld);
    if (!axisWorld) {
      diagnostics.skippedChannels.push(`${label}:degenerate`);
      return null;
    }
    const axisLocal = worldAxisToLocal(rest.restWorldQuatInv, axisWorld);

    // Probe helper
    const getTipWorld = (out: THREE.Vector3): boolean => {
      if (tipChild) {
        tipChild.getWorldPosition(out);
        return true;
      }
      if (virtualTipLocal) {
        out.copy(virtualTipLocal).applyMatrix4(bone.matrixWorld);
        return true;
      }
      return false;
    };

    const restTip = new THREE.Vector3();
    if (!getTipWorld(restTip)) {
      return { rest, axisLocal, sign: 1 };
    }

    const probeDisp = (sign: number): number => {
      _qStep.setFromAxisAngle(axisLocal, sign * PROBE_ANGLE_RAD);
      bone.quaternion.copy(rest.restLocalQuat).multiply(_qStep);
      root.updateMatrixWorld(true);
      const movedTip = new THREE.Vector3();
      getTipWorld(movedTip);
      bone.quaternion.copy(rest.restLocalQuat);
      root.updateMatrixWorld(true);
      return movedTip.sub(restTip).dot(intendedMoveDir);
    };

    const dPos = probeDisp(1);
    if (dPos > PROBE_MIN_MOVE_M) {
      return { rest, axisLocal, sign: 1 };
    }
    const dNeg = probeDisp(-1);
    if (dNeg > PROBE_MIN_MOVE_M) {
      return { rest, axisLocal, sign: -1 };
    }

    diagnostics.skippedChannels.push(`${label}:probe_failed`);
    return null;
  };

  const getBoneDirToTarget = (
    bone: THREE.Object3D,
    targetChild: THREE.Object3D | null
  ): THREE.Vector3 | null => {
    if (!targetChild) return null;
    const p0 = new THREE.Vector3();
    const p1 = new THREE.Vector3();
    bone.getWorldPosition(p0);
    targetChild.getWorldPosition(p1);
    const dir = p1.sub(p0);
    if (dir.lengthSq() < 1e-8) return null;
    return dir.normalize();
  };

  // Hand direction: from hand to Finger2 (middle) base, else mean of non-thumb finger bases
  const getHandDirection = (handBone: THREE.Object3D): { dir: THREE.Vector3; tip: THREE.Object3D | null } | null => {
    const children = handBone.children;
    if (children.length === 0) return null;
    const middle = children.find((c) => classifyFingerIndex(c.name) === 2) || null;
    if (middle) {
      const dir = getBoneDirToTarget(handBone, middle);
      if (dir) return { dir, tip: middle };
    }
    const nonThumbs = children.filter((c) => classifyFingerIndex(c.name) !== 0);
    const pool = nonThumbs.length > 0 ? nonThumbs : children;
    const hp = new THREE.Vector3();
    handBone.getWorldPosition(hp);
    const sum = new THREE.Vector3();
    for (const c of pool) {
      const cp = new THREE.Vector3();
      c.getWorldPosition(cp);
      sum.add(cp);
    }
    sum.divideScalar(pool.length).sub(hp);
    if (sum.lengthSq() < 1e-8) return null;
    return { dir: sum.normalize(), tip: pool[0] };
  };

  const buildSideRig = (sideSign: 1 | -1): SideArmRig => {
    const sideLabel = sideSign === 1 ? "L" : "R";
    const midlineDir = lateral.clone().multiplyScalar(-sideSign); // -sideSign * lateral
    const downDir = up.clone().negate();

    const clavBone = pickBySide(clavicles, sideSign);
    const upperBone = pickBySide(upperArms, sideSign);
    const foreBone = pickBySide(forearms, sideSign);
    const handBone = pickBySide(hands, sideSign);

    const clavRest = clavBone ? captureRestFrame(clavBone) : null;
    const upperRest = upperBone ? captureRestFrame(upperBone) : null;
    const foreRest = foreBone ? captureRestFrame(foreBone) : null;
    const handRest = handBone ? captureRestFrame(handBone) : null;

    let clavicleDrop: SwingChannel | null = null;
    if (clavBone && clavRest) {
      const cChild = upperBone || clavBone.children[0] || null;
      const d = getBoneDirToTarget(clavBone, cChild);
      if (d) {
        clavicleDrop = buildSwingChannel(
          clavBone,
          clavRest,
          d,
          downDir,
          downDir,
          `${sideLabel}_clavicleDrop`,
          cChild
        );
      }
    }

    let armAdduct: SwingChannel | null = null;
    let armForward: SwingChannel | null = null;
    if (upperBone && upperRest) {
      const uChild = foreBone || upperBone.children[0] || null;
      const d = getBoneDirToTarget(upperBone, uChild);
      if (d) {
        armAdduct = buildSwingChannel(
          upperBone,
          upperRest,
          d,
          downDir,
          downDir,
          `${sideLabel}_armAdduct`,
          uChild
        );
        armForward = buildSwingChannel(
          upperBone,
          upperRest,
          d,
          forward,
          forward,
          `${sideLabel}_armForward`,
          uChild
        );
      }
    }

    let elbowFlex: SwingChannel | null = null;
    if (foreBone && foreRest) {
      const fChild = handBone || foreBone.children[0] || null;
      const d = getBoneDirToTarget(foreBone, fChild);
      if (d) {
        elbowFlex = buildSwingChannel(
          foreBone,
          foreRest,
          d,
          forward,
          forward,
          `${sideLabel}_elbowFlex`,
          fChild
        );
      }
    }

    let wristInward: SwingChannel | null = null;
    let wristFlex: SwingChannel | null = null;
    if (handBone && handRest) {
      const hInfo = getHandDirection(handBone);
      if (hInfo) {
        wristInward = buildSwingChannel(
          handBone,
          handRest,
          hInfo.dir,
          midlineDir,
          midlineDir,
          `${sideLabel}_wristInward`,
          hInfo.tip
        );
        wristFlex = buildSwingChannel(
          handBone,
          handRest,
          hInfo.dir,
          forward,
          forward,
          `${sideLabel}_wristFlex`,
          hInfo.tip
        );
      }
    }

    // Discover & probe fingers (up to 5 chains under handBone)
    const fingers: Array<SwingChannel[]> = [[], [], [], [], []];
    if (handBone) {
      const unassigned: THREE.Object3D[] = [];
      const assigned = new Map<number, THREE.Object3D>();
      for (const child of handBone.children) {
        const idx = classifyFingerIndex(child.name);
        if (idx !== null && !assigned.has(idx)) {
          assigned.set(idx, child);
        } else {
          unassigned.push(child);
        }
      }
      // Fallback: sort unassigned along hand width (forward/lateral)
      if (unassigned.length > 0) {
        unassigned.sort((a, b) => {
          const pa = new THREE.Vector3();
          const pb = new THREE.Vector3();
          a.getWorldPosition(pa);
          b.getWorldPosition(pb);
          return pb.dot(forward) - pa.dot(forward);
        });
        let slot = 0;
        for (const u of unassigned) {
          while (slot < 5 && assigned.has(slot)) slot++;
          if (slot < 5) assigned.set(slot, u);
        }
      }

      for (let fIdx = 0; fIdx < 5; fIdx++) {
        const prox = assigned.get(fIdx);
        if (!prox) continue;
        // Collect chain up to 3 phalanges
        const chain: THREE.Object3D[] = [prox];
        if (prox.children[0]) {
          chain.push(prox.children[0]);
          if (prox.children[0].children[0]) {
            chain.push(prox.children[0].children[0]);
          }
        }

        const builtChain: SwingChannel[] = [];
        let prevDir: THREE.Vector3 | null = null;
        let prevSign = 1;
        let prevLen = 0.025;
        let fingerFailed = false;

        for (let pIdx = 0; pIdx < chain.length; pIdx++) {
          const phal = chain[pIdx];
          const rest = captureRestFrame(phal);
          const child = phal.children[0] || null;
          let d: THREE.Vector3 | null = null;
          let virtualTipLocal: THREE.Vector3 | null = null;

          if (child) {
            const p0 = new THREE.Vector3();
            const p1 = new THREE.Vector3();
            phal.getWorldPosition(p0);
            child.getWorldPosition(p1);
            const seg = p1.sub(p0);
            prevLen = Math.max(0.012, seg.length());
            d = seg.lengthSq() > 1e-8 ? seg.normalize() : prevDir;
          } else if (prevDir) {
            // Leaf phalanx: reuse parent's d and virtual tip in bone local space
            d = prevDir.clone();
            const p0 = new THREE.Vector3();
            phal.getWorldPosition(p0);
            const vWorldTip = p0.addScaledVector(d, prevLen);
            virtualTipLocal = phal.worldToLocal(vWorldTip.clone());
          }

          if (!d) {
            fingerFailed = true;
            break;
          }

          if (child) {
            const ch = buildSwingChannel(
              phal,
              rest,
              d,
              midlineDir,
              midlineDir,
              `${sideLabel}_${FINGER_NAMES[fIdx]}_${pIdx}`,
              child,
              null
            );
            if (!ch) {
              fingerFailed = true;
              break;
            }
            prevDir = d;
            prevSign = ch.sign;
            builtChain.push(ch);
          } else {
            // Leaf phalanx: inherit parent's verified sign & verify virtual-tip probe
            const axisWorld = computeSwingWorldAxis(d, midlineDir);
            if (!axisWorld) {
              fingerFailed = true;
              break;
            }
            const axisLocal = worldAxisToLocal(rest.restWorldQuatInv, axisWorld);
            const restTip = virtualTipLocal!.clone().applyMatrix4(phal.matrixWorld);
            _qStep.setFromAxisAngle(axisLocal, prevSign * PROBE_ANGLE_RAD);
            phal.quaternion.copy(rest.restLocalQuat).multiply(_qStep);
            root.updateMatrixWorld(true);
            const movedTip = virtualTipLocal!.clone().applyMatrix4(phal.matrixWorld);
            phal.quaternion.copy(rest.restLocalQuat);
            root.updateMatrixWorld(true);
            const disp = movedTip.sub(restTip).dot(midlineDir);
            if (disp <= PROBE_MIN_MOVE_M) {
              fingerFailed = true;
              break;
            }
            builtChain.push({ rest, axisLocal, sign: prevSign });
          }
        }

        if (fingerFailed || builtChain.length === 0) {
          diagnostics.skippedFingers.push(`${sideLabel}:${FINGER_NAMES[fIdx]}`);
        } else {
          fingers[fIdx] = builtChain;
        }
      }
    }

    return {
      sideLabel,
      sideSign,
      clavicleDrop,
      armAdduct,
      armForward,
      elbowFlex,
      wristInward,
      wristFlex,
      forearmBone: foreBone,
      fingers,
    };
  };

  const leftRig = buildSideRig(1);
  const rightRig = buildSideRig(-1);

  const spineRest = spineBone ? captureRestFrame(spineBone) : null;
  const neckRest = neckBone ? captureRestFrame(neckBone) : null;
  const headRest = headBone ? captureRestFrame(headBone) : null;
  const rootRestQuat = root.quaternion.clone();
  const rootRestScale = root.scale.clone();

  const spineLatLocal = spineRest ? worldAxisToLocal(spineRest.restWorldQuatInv, lateral) : null;
  const headLatLocal = headRest ? worldAxisToLocal(headRest.restWorldQuatInv, lateral) : null;
  const headUpLocal = headRest ? worldAxisToLocal(headRest.restWorldQuatInv, up) : null;
  const headFwdLocal = headRest ? worldAxisToLocal(headRest.restWorldQuatInv, forward) : null;

  diagnostics.hasClavicles = Boolean(leftRig.clavicleDrop || rightRig.clavicleDrop);
  diagnostics.hasFingers =
    leftRig.fingers.some((c) => c.length > 0) || rightRig.fingers.some((c) => c.length > 0);
  if (diagnostics.hasClavicles) diagnostics.activeGroups.push("clavicles");
  if (leftRig.armAdduct || rightRig.armAdduct) diagnostics.activeGroups.push("upperArms");
  if (leftRig.elbowFlex || rightRig.elbowFlex) diagnostics.activeGroups.push("forearms");
  if (leftRig.wristInward || rightRig.wristInward) diagnostics.activeGroups.push("wrists");
  if (diagnostics.hasFingers) diagnostics.activeGroups.push("fingers");
  if (spineRest) diagnostics.activeGroups.push("spine");
  if (headRest) diagnostics.activeGroups.push("head");

  // Critically damped springs per channel
  interface SideSprings {
    clavicleDrop: SpringState;
    armAdduct: SpringState;
    armForward: SpringState;
    elbowFlex: SpringState;
    wristInward: SpringState;
    wristFlex: SpringState;
    fingerCurl: [SpringState, SpringState, SpringState, SpringState, SpringState];
  }
  const makeSideSprings = (): SideSprings => ({
    clavicleDrop: { x: 0, v: 0 },
    armAdduct: { x: 0, v: 0 },
    armForward: { x: 0, v: 0 },
    elbowFlex: { x: 0, v: 0 },
    wristInward: { x: 0, v: 0 },
    wristFlex: { x: 0, v: 0 },
    fingerCurl: [
      { x: 0, v: 0 },
      { x: 0, v: 0 },
      { x: 0, v: 0 },
      { x: 0, v: 0 },
      { x: 0, v: 0 },
    ],
  });

  const leftSprings = makeSideSprings();
  const rightSprings = makeSideSprings();
  const bodySprings = {
    breath: { x: 0, v: 0 },
    spinePitch: { x: 0, v: 0 },
    headPitch: { x: 0, v: 0 },
    headYaw: { x: 0, v: 0 },
    headRoll: { x: 0, v: 0 },
  };

  // Beat & phrase state
  let totalTime = 0;
  let phraseEnv = 0;
  let lowEnvDuration = 0;
  let timeSinceBeat = 99;
  let nextBeatCooldown = 2.6;
  let beatElapsed = -1;
  let beatArm: "none" | "left" | "right" | "both" = "none";
  let beatAmpRad = 0;

  const computeTargets = (
    state: AvatarState,
    reduced: boolean,
    t: number,
    phrase: number,
    beatVal: number,
    activeBeatArm: "none" | "left" | "right" | "both"
  ) => {
    const scaleState = reduced ? 0.5 : 1.0;

    // Base posture (radians)
    const baseClav = BASE_CLAVICLE_DROP_DEG * DEG2RAD;
    const baseAdduct = BASE_ARM_ADDUCT_DEG * DEG2RAD;
    const baseFwd = BASE_ARM_FORWARD_DEG * DEG2RAD;
    const baseElbow = BASE_ELBOW_FLEX_DEG * DEG2RAD;
    const baseWristIn = BASE_WRIST_INWARD_DEG * DEG2RAD;
    const baseFingers = BASE_FINGER_CURL_DEG.map((d) => d * DEG2RAD);

    let lElbowOff = 0;
    let rElbowOff = 0;
    let lFwdOff = 0;
    let rFwdOff = 0;
    let lWristInOff = 0;
    let rWristInOff = 0;
    let lWristFlexOff = 0;
    let rWristFlexOff = 0;
    let lFingerScale = 1;
    let rFingerScale = 1;
    let spineOff = 0;
    let headPitchOff = 0;
    let headYawOff = 0;
    let headRollOff = 0;
    let driftScale = reduced ? 0 : 1;

    if (state === "listening") {
      lElbowOff = 25 * DEG2RAD * scaleState;
      rElbowOff = 25 * DEG2RAD * scaleState;
      lFwdOff = 6 * DEG2RAD * scaleState;
      rFwdOff = 6 * DEG2RAD * scaleState;
      lFingerScale = 1 - (1 - 0.65) * scaleState;
      rFingerScale = 1 - (1 - 0.65) * scaleState;
      spineOff = 1.5 * DEG2RAD * scaleState;
      headPitchOff = 2 * DEG2RAD * scaleState;
      driftScale *= 0.3;
    } else if (state === "thinking") {
      rElbowOff = 60 * DEG2RAD * scaleState;
      rWristInOff = 12 * DEG2RAD * scaleState;
      rFingerScale = 1 + 0.2 * scaleState;
      headRollOff = 3 * DEG2RAD * scaleState;
      headPitchOff = -3 * DEG2RAD * scaleState;
      headYawOff = 5 * DEG2RAD * scaleState;
      driftScale *= 0.4;
    } else if (state === "alert") {
      lElbowOff = 30 * DEG2RAD * scaleState;
      rElbowOff = 30 * DEG2RAD * scaleState;
      headPitchOff = 2 * DEG2RAD * scaleState;
      driftScale = 0;
    } else if (state === "speaking") {
      lElbowOff = 8 * DEG2RAD * scaleState;
      rElbowOff = 8 * DEG2RAD * scaleState;
      lFingerScale = 1 - 0.15 * scaleState;
      rFingerScale = 1 - 0.15 * scaleState;

      if (!reduced && beatVal > 0 && activeBeatArm !== "none") {
        const useR = activeBeatArm === "right" || activeBeatArm === "both";
        const useL = activeBeatArm === "left" || activeBeatArm === "both";
        const envScale = Math.max(0.5, Math.min(1, phrase));
        if (useR) {
          rElbowOff += beatAmpRad * envScale * beatVal;
          rWristFlexOff += BEAT_WRIST_FLEX_DEG * DEG2RAD * beatVal;
          rFingerScale *= 1 - 0.3 * beatVal;
        }
        if (useL) {
          lElbowOff += beatAmpRad * envScale * beatVal;
          lWristFlexOff += BEAT_WRIST_FLEX_DEG * DEG2RAD * beatVal;
          lFingerScale *= 1 - 0.3 * beatVal;
        }
      }
    }

    const driftAmp = IDLE_DRIFT_MAX_DEG * DEG2RAD * driftScale;
    const driftR =
      driftAmp *
      (0.6 * Math.sin((2 * Math.PI * t) / DRIFT_PERIODS_R[0]) +
        0.4 * Math.sin((2 * Math.PI * t) / DRIFT_PERIODS_R[1]));
    const driftL =
      driftAmp *
      (0.6 * Math.sin((2 * Math.PI * t) / DRIFT_PERIODS_L[0] + 0.9) +
        0.4 * Math.sin((2 * Math.PI * t) / DRIFT_PERIODS_L[1] + 1.7));

    const breathLift = reduced
      ? 0
      : BASE_BREATH_LIFT_DEG * DEG2RAD * (0.5 + 0.5 * Math.sin((2 * Math.PI * t) / BREATH_PERIOD_S));

    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

    return {
      left: {
        clavicleDrop: Math.max(0, baseClav - breathLift),
        armAdduct: clamp(baseAdduct + driftL * 0.5, ADDUCT_MIN_RAD, ADDUCT_MAX_RAD),
        armForward: clamp(baseFwd + lFwdOff + driftL * 0.6, 0, ADDUCT_MAX_RAD),
        elbowFlex: clamp(baseElbow + lElbowOff + driftL, ELBOW_MIN_RAD, ELBOW_MAX_RAD),
        wristInward: clamp(baseWristIn + lWristInOff + driftL * 0.4, -WRIST_MAX_RAD, WRIST_MAX_RAD),
        wristFlex: clamp(lWristFlexOff, -WRIST_MAX_RAD, WRIST_MAX_RAD),
        fingerCurl: baseFingers.map((b) => Math.max(0, b * lFingerScale)),
      },
      right: {
        clavicleDrop: Math.max(0, baseClav - breathLift),
        armAdduct: clamp(baseAdduct + driftR * 0.5, ADDUCT_MIN_RAD, ADDUCT_MAX_RAD),
        armForward: clamp(baseFwd + rFwdOff + driftR * 0.6, 0, ADDUCT_MAX_RAD),
        elbowFlex: clamp(baseElbow + rElbowOff + driftR, ELBOW_MIN_RAD, ELBOW_MAX_RAD),
        wristInward: clamp(baseWristIn + rWristInOff + driftR * 0.4, -WRIST_MAX_RAD, WRIST_MAX_RAD),
        wristFlex: clamp(rWristFlexOff, -WRIST_MAX_RAD, WRIST_MAX_RAD),
        fingerCurl: baseFingers.map((b) => Math.max(0, b * rFingerScale)),
      },
      body: {
        breath: breathLift,
        spinePitch: spineOff,
        headPitch: headPitchOff + (reduced ? 0 : driftR * 0.4),
        headYaw: headYawOff + (reduced ? 0 : Math.sin(t * 0.35) * 1.4 * DEG2RAD * driftScale),
        headRoll: headRollOff,
      },
    };
  };

  const applyPoses = () => {
    const applySide = (rig: SideArmRig, sp: SideSprings) => {
      if (rig.clavicleDrop) {
        composeBoneChannels(rig.clavicleDrop.rest, [
          { ch: rig.clavicleDrop, angle: sp.clavicleDrop.x },
        ]);
      }
      if (rig.armAdduct || rig.armForward) {
        const rest = (rig.armAdduct || rig.armForward)!.rest;
        composeBoneChannels(rest, [
          { ch: rig.armAdduct, angle: sp.armAdduct.x },
          { ch: rig.armForward, angle: sp.armForward.x },
        ]);
      }
      if (rig.elbowFlex) {
        composeBoneChannels(rig.elbowFlex.rest, [{ ch: rig.elbowFlex, angle: sp.elbowFlex.x }]);
      }
      if (rig.wristInward || rig.wristFlex) {
        const rest = (rig.wristInward || rig.wristFlex)!.rest;
        composeBoneChannels(rest, [
          { ch: rig.wristInward, angle: sp.wristInward.x },
          { ch: rig.wristFlex, angle: sp.wristFlex.x },
        ]);
      }
      for (let f = 0; f < 5; f++) {
        const chain = rig.fingers[f];
        if (!chain || chain.length === 0) continue;
        const totalCurl = sp.fingerCurl[f].x;
        for (let p = 0; p < chain.length; p++) {
          const share = FINGER_SPLIT[p] ?? 0.2;
          const ang = Math.min(FINGER_PHALANX_MAX_RAD, totalCurl * share * 2.2);
          composeBoneChannels(chain[p].rest, [{ ch: chain[p], angle: ang }]);
        }
      }
    };

    applySide(leftRig, leftSprings);
    applySide(rightRig, rightSprings);

    // Body: spine / neck / head or no-bone fallbacks
    if (spineRest && spineLatLocal) {
      composeAxisChannels(spineRest, [
        { axisLocal: spineLatLocal, angle: bodySprings.spinePitch.x + bodySprings.breath.x },
      ]);
    } else {
      const s = 1 + bodySprings.breath.x * (FALLBACK_ROOT_SCALE_AMP / Math.max(1e-4, BASE_BREATH_LIFT_DEG * DEG2RAD));
      root.scale.copy(rootRestScale).multiplyScalar(s);
    }

    if (headRest && headLatLocal && headUpLocal && headFwdLocal) {
      composeAxisChannels(headRest, [
        { axisLocal: headUpLocal, angle: bodySprings.headYaw.x },
        { axisLocal: headLatLocal, angle: bodySprings.headPitch.x },
        { axisLocal: headFwdLocal, angle: bodySprings.headRoll.x },
      ]);
    } else if (!headRest) {
      const clampRot = (v: number) =>
        Math.max(-FALLBACK_ROOT_ROT_MAX_RAD, Math.min(FALLBACK_ROOT_ROT_MAX_RAD, v));
      const qY = new THREE.Quaternion().setFromAxisAngle(up, clampRot(bodySprings.headYaw.x));
      const qP = new THREE.Quaternion().setFromAxisAngle(lateral, clampRot(bodySprings.headPitch.x));
      root.quaternion.copy(qY).multiply(qP).multiply(rootRestQuat);
    }
    void neckRest;
  };

  const snapToState = (state: AvatarState, reducedMotion = false) => {
    const t = computeTargets(state, reducedMotion, 0, 0, 0, "none");
    const snapSide = (sp: SideSprings, tgt: typeof t.left) => {
      snapSpring(sp.clavicleDrop, tgt.clavicleDrop);
      snapSpring(sp.armAdduct, tgt.armAdduct);
      snapSpring(sp.armForward, tgt.armForward);
      snapSpring(sp.elbowFlex, tgt.elbowFlex);
      snapSpring(sp.wristInward, tgt.wristInward);
      snapSpring(sp.wristFlex, tgt.wristFlex);
      for (let i = 0; i < 5; i++) snapSpring(sp.fingerCurl[i], tgt.fingerCurl[i]);
    };
    snapSide(leftSprings, t.left);
    snapSide(rightSprings, t.right);
    snapSpring(bodySprings.breath, t.body.breath);
    snapSpring(bodySprings.spinePitch, t.body.spinePitch);
    snapSpring(bodySprings.headPitch, t.body.headPitch);
    snapSpring(bodySprings.headYaw, t.body.headYaw);
    snapSpring(bodySprings.headRoll, t.body.headRoll);
    applyPoses();
  };

  const resetVelocities = () => {
    const zeroSide = (sp: SideSprings) => {
      sp.clavicleDrop.v = 0;
      sp.armAdduct.v = 0;
      sp.armForward.v = 0;
      sp.elbowFlex.v = 0;
      sp.wristInward.v = 0;
      sp.wristFlex.v = 0;
      for (let i = 0; i < 5; i++) sp.fingerCurl[i].v = 0;
    };
    zeroSide(leftSprings);
    zeroSide(rightSprings);
    bodySprings.breath.v = 0;
    bodySprings.spinePitch.v = 0;
    bodySprings.headPitch.v = 0;
    bodySprings.headYaw.v = 0;
    bodySprings.headRoll.v = 0;
  };

  const getElbowWorldY = (): number | null => {
    const ys: number[] = [];
    if (leftRig.forearmBone) {
      leftRig.forearmBone.getWorldPosition(_vWorld);
      ys.push(_vWorld.y);
    }
    if (rightRig.forearmBone) {
      rightRig.forearmBone.getWorldPosition(_vWorld);
      ys.push(_vWorld.y);
    }
    if (ys.length === 0) return null;
    return ys.reduce((a, b) => a + b, 0) / ys.length;
  };

  const update = (dtRaw: number, input: GestureInput) => {
    const dt = Math.min(MAX_DT_S, Math.max(0, dtRaw));
    if (dt === 0) return;
    totalTime += dt;
    const reduced = Boolean(input.reducedMotion);

    // Phrase envelope (coupled to speechLevel, or constant 0.6 when synthetic)
    const rawLevel =
      input.state === "speaking"
        ? input.synthetic
          ? PHRASE_SYNTHETIC_LEVEL
          : Math.max(0, Math.min(1, input.speechLevel))
        : 0;
    const pTau = rawLevel > phraseEnv ? PHRASE_TAU_ATTACK_S : PHRASE_TAU_RELEASE_S;
    phraseEnv += (rawLevel - phraseEnv) * (1 - Math.exp(-dt / pTau));
    diagnostics.phraseLevel = phraseEnv;

    // Beat state machine (only when speaking and not reducedMotion)
    timeSinceBeat += dt;
    if (input.state !== "speaking" || reduced) {
      beatElapsed = -1;
      beatArm = "none";
      lowEnvDuration = phraseEnv < BEAT_LOW_THRESH ? lowEnvDuration + dt : 0;
    } else {
      if (phraseEnv < BEAT_LOW_THRESH) {
        lowEnvDuration += dt;
        // Settle active beat when envelope drops below 0.06
        if (beatElapsed >= 0 && beatElapsed < BEAT_ATTACK_S + BEAT_HOLD_S) {
          beatElapsed = BEAT_ATTACK_S + BEAT_HOLD_S;
        }
      } else {
        const canFire =
          timeSinceBeat >= BEAT_MIN_GAP_S &&
          beatElapsed < 0 &&
          ((phraseEnv > BEAT_RISE_THRESH && lowEnvDuration >= BEAT_MIN_LOW_S) ||
            timeSinceBeat >= nextBeatCooldown);
        if (canFire) {
          beatElapsed = 0;
          timeSinceBeat = 0;
          lowEnvDuration = 0;
          nextBeatCooldown =
            BEAT_INTERVAL_MIN_S + rng() * (BEAT_INTERVAL_MAX_S - BEAT_INTERVAL_MIN_S);
          const pick = rng();
          beatArm = pick < 0.65 ? "right" : pick < 0.9 ? "left" : "both";
          beatAmpRad =
            (BEAT_AMP_MIN_DEG + rng() * (BEAT_AMP_MAX_DEG - BEAT_AMP_MIN_DEG)) * DEG2RAD;
        }
      }
    }

    let beatVal = 0;
    if (beatElapsed >= 0) {
      beatElapsed += dt;
      if (beatElapsed < BEAT_ATTACK_S) {
        beatVal = beatElapsed / BEAT_ATTACK_S;
      } else if (beatElapsed < BEAT_ATTACK_S + BEAT_HOLD_S) {
        beatVal = 1;
      } else if (beatElapsed < BEAT_TOTAL_S) {
        beatVal = 1 - (beatElapsed - BEAT_ATTACK_S - BEAT_HOLD_S) / BEAT_RELEASE_S;
      } else {
        beatElapsed = -1;
        beatArm = "none";
      }
    }
    diagnostics.currentBeatArm = beatArm;

    const tgt = computeTargets(input.state, reduced, totalTime, phraseEnv, beatVal, beatArm);

    const stepSide = (sp: SideSprings, t: typeof tgt.left) => {
      stepSpring(sp.clavicleDrop, t.clavicleDrop, TAU_ARMS, dt);
      stepSpring(sp.armAdduct, t.armAdduct, TAU_ARMS, dt);
      stepSpring(sp.armForward, t.armForward, TAU_ARMS, dt);
      stepSpring(sp.elbowFlex, t.elbowFlex, TAU_ARMS, dt);
      stepSpring(sp.wristInward, t.wristInward, TAU_ARMS, dt);
      stepSpring(sp.wristFlex, t.wristFlex, TAU_ARMS, dt);
      for (let i = 0; i < 5; i++) {
        stepSpring(sp.fingerCurl[i], t.fingerCurl[i], TAU_FINGERS, dt);
      }
    };
    stepSide(leftSprings, tgt.left);
    stepSide(rightSprings, tgt.right);

    stepSpring(bodySprings.breath, tgt.body.breath, TAU_BODY, dt);
    stepSpring(bodySprings.spinePitch, tgt.body.spinePitch, TAU_BODY, dt);
    stepSpring(bodySprings.headPitch, tgt.body.headPitch, TAU_HEAD, dt);
    stepSpring(bodySprings.headYaw, tgt.body.headYaw, TAU_HEAD, dt);
    stepSpring(bodySprings.headRoll, tgt.body.headRoll, TAU_HEAD, dt);

    applyPoses();
  };

  return {
    update,
    snapToState,
    resetVelocities,
    getElbowWorldY,
    diagnostics,
  };
}
