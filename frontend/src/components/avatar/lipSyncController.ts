import * as THREE from "three";
import type { AvatarState } from "../../types";
import { deriveRigAxes } from "./rigAxes";

export type RigTier = 1 | 2 | 3;
export type AudioDriverKind = "analyser" | "level" | "synthetic" | "none";

export const JAW_MAX_RAD = 0.28;
const GATE_THRESHOLD = 0.025;
const TAU_ATTACK = 0.025;
const TAU_RELEASE = 0.065;
const SYNTHETIC_DELAY_S = 0.4;

export interface LipSyncInput {
  state: AvatarState;
  audioLevel: number;
  analyser?: AnalyserNode | null;
  reducedMotion?: boolean;
}

export interface LipSyncDiagnostics {
  tier: RigTier;
  tierLabel: string;
  activeDriver: AudioDriverKind;
  audioDriver: AudioDriverKind;
  speechLevel: number;
  mouthMorphCount: number;
  hasOculusVisemes: boolean;
  jawActive: boolean;
  cornersActive: boolean;
  lidBlinkActive: boolean;
  flippedLateral: boolean;
  openness: number;
}

interface BoneRestState {
  bone: THREE.Object3D;
  restLocalPos: THREE.Vector3;
  restLocalQuat: THREE.Quaternion;
  parentWorldQuat: THREE.Quaternion;
  parentWorldQuatInv: THREE.Quaternion;
  restWorldPos: THREE.Vector3;
}

interface MorphBinding {
  mesh: THREE.Mesh;
  index: number;
}

type MorphGroupKey =
  | "open"
  | "jawOpen"
  | "round"
  | "wide"
  | "smile"
  | "closed"
  | "fricative"
  | "blink";

const MORPH_ALIASES: Record<MorphGroupKey, string[]> = {
  open: ["a", "visemeaa", "mouthopen"],
  jawOpen: ["jawopen"],
  round: ["o", "u", "visemeo", "visemeu", "mouthfunnel", "mouthpucker"],
  wide: ["e", "i", "visemee", "visemei", "mouthstretchleft", "mouthstretchright"],
  smile: ["mouthsmileleft", "mouthsmileright", "smile"],
  closed: ["visemepp", "mouthclose", "mouthpressleft", "mouthpressright"],
  fricative: ["visemeff", "visemess", "visemeth"],
  blink: ["eyeblinkleft", "eyeblinkright", "blink"],
};

function normalizeMorphName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function matchMorphAlias(normName: string, aliases: string[]): boolean {
  for (const alias of aliases) {
    if (normName === alias) return true;
    if (alias.length >= 4 && normName.endsWith(alias)) return true;
  }
  return false;
}

// Reusable scratch objects (zero per-frame allocations)
const _scratchQuatA = new THREE.Quaternion();
const _scratchQuatB = new THREE.Quaternion();
const _scratchQuatC = new THREE.Quaternion();
const _scratchVecA = new THREE.Vector3();
const _scratchVecB = new THREE.Vector3();
const _scratchVecC = new THREE.Vector3();

/**
 * Apply a world-space rotation delta `worldDeltaQuat` (and optional world-space orbit pivot)
 * to a bone relative to its rest pose: L' = P^-1 * Delta * P * L_rest.
 */
export function applyWorldBoneDelta(
  rest: BoneRestState,
  worldDeltaQuat: THREE.Quaternion,
  pivotWorldPos?: THREE.Vector3,
  worldTranslateDelta?: THREE.Vector3
): void {
  _scratchQuatB.copy(rest.parentWorldQuatInv).multiply(worldDeltaQuat);
  _scratchQuatC.copy(rest.parentWorldQuat).multiply(rest.restLocalQuat);
  rest.bone.quaternion.copy(_scratchQuatB).multiply(_scratchQuatC);

  _scratchVecA.set(0, 0, 0);
  if (pivotWorldPos) {
    _scratchVecB.copy(rest.restWorldPos).sub(pivotWorldPos);
    _scratchVecC.copy(_scratchVecB).applyQuaternion(worldDeltaQuat).sub(_scratchVecB);
    _scratchVecA.add(_scratchVecC);
  }
  if (worldTranslateDelta) {
    _scratchVecA.add(worldTranslateDelta);
  }
  if (_scratchVecA.lengthSq() > 0) {
    _scratchVecA.applyQuaternion(rest.parentWorldQuatInv);
    rest.bone.position.copy(rest.restLocalPos).add(_scratchVecA);
  } else {
    rest.bone.position.copy(rest.restLocalPos);
  }
}

function captureBoneRest(bone: THREE.Object3D): BoneRestState {
  const parentWorldQuat = new THREE.Quaternion();
  if (bone.parent) {
    bone.parent.getWorldQuaternion(parentWorldQuat);
  }
  const parentWorldQuatInv = parentWorldQuat.clone().invert();
  const restWorldPos = new THREE.Vector3();
  bone.getWorldPosition(restWorldPos);
  return {
    bone,
    restLocalPos: bone.position.clone(),
    restLocalQuat: bone.quaternion.clone(),
    parentWorldQuat,
    parentWorldQuatInv,
    restWorldPos,
  };
}

function restoreBoneRest(rest: BoneRestState): void {
  rest.bone.position.copy(rest.restLocalPos);
  rest.bone.quaternion.copy(rest.restLocalQuat);
}

export interface LipSyncController {
  update: (dt: number, input: LipSyncInput) => void;
  diagnostics: LipSyncDiagnostics;
}

export function createLipSyncController(root: THREE.Object3D): LipSyncController {
  const { up, lateral, forward, flippedLateral } = deriveRigAxes(root);

  const allObjects: THREE.Object3D[] = [];
  const morphMeshes: THREE.Mesh[] = [];
  root.traverse((obj) => {
    allObjects.push(obj);
    const m = obj as THREE.Mesh;
    if (m.isMesh && m.morphTargetDictionary && m.morphTargetInfluences) {
      morphMeshes.push(m);
    }
  });

  // 1. Discover Tier 1 Morph Targets
  const morphGroups: Record<MorphGroupKey, MorphBinding[]> = {
    open: [],
    jawOpen: [],
    round: [],
    wide: [],
    smile: [],
    closed: [],
    fricative: [],
    blink: [],
  };
  let hasOculusVisemes = false;
  let mouthMorphCount = 0;

  for (const mesh of morphMeshes) {
    const dict = mesh.morphTargetDictionary!;
    for (const [rawName, index] of Object.entries(dict)) {
      const norm = normalizeMorphName(rawName);
      if (norm.startsWith("viseme")) hasOculusVisemes = true;
      for (const group of Object.keys(MORPH_ALIASES) as MorphGroupKey[]) {
        if (matchMorphAlias(norm, MORPH_ALIASES[group])) {
          morphGroups[group].push({ mesh, index });
          if (group !== "blink") mouthMorphCount += 1;
          break;
        }
      }
    }
  }

  // 2. Discover Facial Bones ONLY (jaw, lips, mouth corners, eyes, eyelids)
  const findObj = (re: RegExp): THREE.Object3D | null =>
    allObjects.find((o) => re.test(o.name)) || null;

  const leftEyeBone = findObj(/^.*l.?eye$/i) || findObj(/eye.?l$/i) || findObj(/left.?eye/i);
  const rightEyeBone = findObj(/^.*r.?eye$/i) || findObj(/eye.?r$/i) || findObj(/right.?eye/i);

  let jawRest: BoneRestState | null = null;
  let jawSign = 1;
  let jawActive = false;

  if (mouthMorphCount === 0) {
    const jawBone = findObj(/jaw/i) || findObj(/chin/i);
    if (jawBone) {
      const candidateRest = captureBoneRest(jawBone);
      const childProbe =
        jawBone.children.find((c) => /bottomlip|lowerlip/i.test(c.name)) ||
        jawBone.children[0] ||
        null;

      if (childProbe) {
        const restChildPos = new THREE.Vector3();
        childProbe.getWorldPosition(restChildPos);

        const posPos = new THREE.Vector3();
        const probeQuatPos = new THREE.Quaternion().setFromAxisAngle(lateral, 0.15);
        applyWorldBoneDelta(candidateRest, probeQuatPos);
        root.updateMatrixWorld(true);
        childProbe.getWorldPosition(posPos);
        restoreBoneRest(candidateRest);

        const negPos = new THREE.Vector3();
        const probeQuatNeg = new THREE.Quaternion().setFromAxisAngle(lateral, -0.15);
        applyWorldBoneDelta(candidateRest, probeQuatNeg);
        root.updateMatrixWorld(true);
        childProbe.getWorldPosition(negPos);
        restoreBoneRest(candidateRest);
        root.updateMatrixWorld(true);

        const dyPos = posPos.y - restChildPos.y;
        const dyNeg = negPos.y - restChildPos.y;
        if (dyPos < -1e-4 || dyNeg < -1e-4) {
          jawSign = dyPos <= dyNeg ? 1 : -1;
          jawRest = candidateRest;
          jawActive = true;
        }
      } else {
        jawSign = 1;
        jawRest = candidateRest;
        jawActive = true;
      }
    }
  }

  const cornerLeft = findObj(/mouth.?corner.*l|l.*mouth.?corner/i);
  const cornerRight = findObj(/mouth.?corner.*r|r.*mouth.?corner/i);
  const cornerLeftRest = jawActive && cornerLeft ? captureBoneRest(cornerLeft) : null;
  const cornerRightRest = jawActive && cornerRight ? captureBoneRest(cornerRight) : null;
  const cornersActive = Boolean(cornerLeftRest || cornerRightRest);

  const upperLipMid = findObj(/mupperlip/i);
  const upperLipL = findObj(/lupperlip/i);
  const upperLipR = findObj(/rupperlip/i);
  const upperLipMidRest = jawActive && upperLipMid ? captureBoneRest(upperLipMid) : null;
  const upperLipLRest = jawActive && upperLipL ? captureBoneRest(upperLipL) : null;
  const upperLipRRest = jawActive && upperLipR ? captureBoneRest(upperLipR) : null;

  // Eyelid blink bones (only if no blink morphs)
  interface LidPair {
    top: BoneRestState | null;
    bottom: BoneRestState | null;
    eyePivot: THREE.Vector3;
    topSign: number;
  }
  const lidPairs: LidPair[] = [];
  let lidBlinkActive = false;

  if (morphGroups.blink.length === 0) {
    const lidSides = [
      {
        topRe: /l.*eyeblinktop|eyeblinktop.*l/i,
        botRe: /l.*eyeblinkbottom|eyeblinkbottom.*l/i,
        eye: leftEyeBone,
      },
      {
        topRe: /r.*eyeblinktop|eyeblinktop.*r/i,
        botRe: /r.*eyeblinkbottom|eyeblinkbottom.*r/i,
        eye: rightEyeBone,
      },
    ];

    for (const side of lidSides) {
      const topBone = findObj(side.topRe);
      const botBone = findObj(side.botRe);
      if (topBone && side.eye) {
        const topRest = captureBoneRest(topBone);
        const eyePivot = new THREE.Vector3();
        side.eye.getWorldPosition(eyePivot);

        const qPos = new THREE.Quaternion().setFromAxisAngle(lateral, 0.25);
        applyWorldBoneDelta(topRest, qPos, eyePivot);
        root.updateMatrixWorld(true);
        const posY = new THREE.Vector3();
        topBone.getWorldPosition(posY);
        restoreBoneRest(topRest);

        const qNeg = new THREE.Quaternion().setFromAxisAngle(lateral, -0.25);
        applyWorldBoneDelta(topRest, qNeg, eyePivot);
        root.updateMatrixWorld(true);
        const negY = new THREE.Vector3();
        topBone.getWorldPosition(negY);
        restoreBoneRest(topRest);
        root.updateMatrixWorld(true);

        const dyPos = posY.y - topRest.restWorldPos.y;
        const dyNeg = negY.y - topRest.restWorldPos.y;
        if (dyPos < -1e-4 || dyNeg < -1e-4) {
          lidPairs.push({
            top: topRest,
            bottom: botBone ? captureBoneRest(botBone) : null,
            eyePivot,
            topSign: dyPos <= dyNeg ? 1 : -1,
          });
          lidBlinkActive = true;
        }
      }
    }
  }

  const tier: RigTier = mouthMorphCount > 0 ? 1 : jawActive ? 2 : 3;
  const tierLabel =
    tier === 1 ? "Tier 1 Morphs" : tier === 2 ? "Tier 2 Jaw Bone" : "Tier 3 Static";

  const diagnostics: LipSyncDiagnostics = {
    tier,
    tierLabel,
    activeDriver: "none",
    audioDriver: "none",
    speechLevel: 0,
    mouthMorphCount,
    hasOculusVisemes,
    jawActive,
    cornersActive,
    lidBlinkActive,
    flippedLateral,
    openness: 0,
  };

  // 3. Audio analysis state
  let freqData: Uint8Array<ArrayBuffer> | null = null;
  let timeData: Uint8Array<ArrayBuffer> | null = null;
  let lastFftSize = 0;
  let bandRound: [number, number] = [0, 0];
  let bandOpen: [number, number] = [0, 0];
  let bandWide: [number, number] = [0, 0];

  const ensureAnalyserBins = (analyser: AnalyserNode) => {
    if (freqData && timeData && lastFftSize === analyser.fftSize) return;
    lastFftSize = analyser.fftSize;
    freqData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
    timeData = new Uint8Array(new ArrayBuffer(analyser.fftSize));
    const sr = analyser.context?.sampleRate || 48000;
    const toBin = (hz: number) =>
      Math.max(0, Math.min(analyser.frequencyBinCount - 1, Math.round((hz * analyser.fftSize) / sr)));
    bandRound = [toBin(100), toBin(450)];
    bandOpen = [toBin(450), toBin(1800)];
    bandWide = [toBin(1800), toBin(4500)];
  };

  const bandMean = (data: Uint8Array, start: number, end: number): number => {
    const hi = Math.max(start, end);
    let sum = 0;
    let count = 0;
    for (let i = start; i <= hi && i < data.length; i++) {
      sum += data[i];
      count += 1;
    }
    return count > 0 ? sum / (count * 255) : 0;
  };

  const timeDomainRms = (data: Uint8Array): number => {
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / Math.max(1, data.length));
  };

  // Envelope & latch state
  let smoothOpen = 0;
  let smoothRound = 0;
  let smoothWide = 0;
  let speakingElapsed = 0;
  let utteranceLatch: "none" | "live" | "synthetic" = "none";
  let prevState: AvatarState = "idle";

  // Blink state (owned by lipSyncController)
  let totalTime = 0;
  let blinkTimer = 3.2;
  let blinkProgress = -1;
  let doubleBlinkPending = false;

  const setMorphGroup = (group: MorphGroupKey, value: number) => {
    for (const b of morphGroups[group]) {
      if (b.mesh.morphTargetInfluences) {
        b.mesh.morphTargetInfluences[b.index] = value;
      }
    }
  };

  const update = (dtRaw: number, input: LipSyncInput) => {
    const dt = Math.min(0.05, Math.max(0, dtRaw));
    totalTime += dt;
    const reduced = Boolean(input.reducedMotion);

    if (input.state !== "speaking") {
      speakingElapsed = 0;
      utteranceLatch = "none";
    } else {
      if (prevState !== "speaking") {
        speakingElapsed = 0;
        utteranceLatch = "none";
      }
      speakingElapsed += dt;
    }
    prevState = input.state;

    let targetOpen = 0;
    let targetRound = 0;
    let targetWide = 0;
    let driver: AudioDriverKind = "none";

    if (input.state === "speaking") {
      let liveOpen = 0;
      let liveRound = 0;
      let liveWide = 0;
      let hasLiveSource = false;

      if (input.analyser) {
        ensureAnalyserBins(input.analyser);
        input.analyser.getByteTimeDomainData(timeData!);
        input.analyser.getByteFrequencyData(freqData!);
        const rms = timeDomainRms(timeData!);
        const rEnergy = bandMean(freqData!, bandRound[0], bandRound[1]);
        const oEnergy = bandMean(freqData!, bandOpen[0], bandOpen[1]);
        const wEnergy = bandMean(freqData!, bandWide[0], bandWide[1]);
        const total = rEnergy + oEnergy + wEnergy;
        const scaled = Math.min(1, rms * 3.8);
        if (scaled >= GATE_THRESHOLD) {
          liveOpen = scaled;
          const denom = Math.max(1e-4, total);
          liveRound = Math.min(1, (rEnergy / denom) * 1.4);
          liveWide = Math.min(1, (wEnergy / denom) * 1.5);
        }
        hasLiveSource = true;
        driver = "analyser";
      } else if (input.audioLevel > 0) {
        if (input.audioLevel >= GATE_THRESHOLD) {
          liveOpen = Math.min(1, input.audioLevel * 1.15);
          liveRound = Math.max(0, Math.sin(totalTime * 9.0)) * 0.45;
          liveWide = Math.max(0, -Math.sin(totalTime * 9.0)) * 0.45;
        }
        hasLiveSource = true;
        driver = "level";
      }

      if (liveOpen >= GATE_THRESHOLD) {
        utteranceLatch = "live";
      } else if (utteranceLatch === "none" && speakingElapsed >= SYNTHETIC_DELAY_S && !hasLiveSource) {
        utteranceLatch = "synthetic";
      } else if (
        utteranceLatch === "none" &&
        speakingElapsed >= SYNTHETIC_DELAY_S &&
        input.audioLevel < GATE_THRESHOLD &&
        !input.analyser
      ) {
        utteranceLatch = "synthetic";
      }

      if (utteranceLatch === "live") {
        targetOpen = liveOpen;
        targetRound = liveRound;
        targetWide = liveWide;
      } else if (utteranceLatch === "synthetic") {
        driver = "synthetic";
        const pauseGate = Math.sin(totalTime * 1.9) > -0.65 ? 1 : 0;
        const syll = (0.5 + 0.5 * Math.sin(totalTime * 28.0)) * pauseGate;
        targetOpen = syll * 0.62;
        targetRound = Math.max(0, Math.sin(totalTime * 11.0)) * 0.4 * pauseGate;
        targetWide = Math.max(0, Math.cos(totalTime * 11.0)) * 0.35 * pauseGate;
      }
    }

    diagnostics.activeDriver = driver;
    diagnostics.audioDriver = driver;
    diagnostics.speechLevel = targetOpen;

    const smoothStep = (cur: number, tgt: number) => {
      const tau = tgt > cur ? TAU_ATTACK : TAU_RELEASE;
      const k = 1 - Math.exp(-dt / tau);
      const next = cur + (tgt - cur) * k;
      return next < 0.002 ? 0 : next;
    };

    smoothOpen = smoothStep(smoothOpen, targetOpen);
    smoothRound = smoothStep(smoothRound, targetRound);
    smoothWide = smoothStep(smoothWide, targetWide);
    diagnostics.openness = smoothOpen;

    // Blink schedule (every 2.8 - 5.5s, ~150ms)
    const hasBlinkMech = morphGroups.blink.length > 0 || lidBlinkActive;
    let blinkVal = 0;
    if (hasBlinkMech) {
      if (blinkProgress >= 0) {
        blinkProgress += dt / 0.15;
        if (blinkProgress >= 1) {
          blinkProgress = -1;
          if (doubleBlinkPending) {
            doubleBlinkPending = false;
            blinkTimer = 0.12;
          } else {
            blinkTimer = 2.8 + Math.random() * 2.7;
          }
        } else {
          blinkVal = Math.sin(blinkProgress * Math.PI);
          if (reduced) blinkVal *= 0.55;
        }
      } else {
        blinkTimer -= dt;
        if (blinkTimer <= 0) {
          blinkProgress = 0;
          if (!reduced && Math.random() < 0.18) {
            doubleBlinkPending = true;
          }
        }
      }
    }

    // Apply Tier 1 Morphs
    if (tier === 1) {
      const clampedOpen = Math.min(0.85, smoothOpen * 0.85);
      if (hasOculusVisemes) {
        setMorphGroup("open", Math.min(0.85, clampedOpen));
        setMorphGroup("jawOpen", Math.min(0.35, clampedOpen * 0.4));
      } else {
        setMorphGroup("jawOpen", Math.min(0.75, clampedOpen * 0.9));
        setMorphGroup("open", Math.min(0.85 - Math.min(0.75, clampedOpen * 0.9), clampedOpen * 0.5));
      }
      setMorphGroup("round", Math.min(0.75, smoothRound));
      setMorphGroup("wide", Math.min(0.7, smoothWide));
      setMorphGroup("fricative", Math.min(0.5, smoothWide * 0.6));
      setMorphGroup("closed", smoothOpen < 0.04 ? 0.15 : 0);
      setMorphGroup("smile", input.state === "idle" ? 0.18 : input.state === "alert" ? 0 : 0.1);
      setMorphGroup("blink", blinkVal);
    }

    // Apply Tier 2 Facial Bones (Jaw + Mouth Corners + Upper Lips + Eyelids)
    if (tier === 2 && jawRest) {
      const jawAngle = jawSign * Math.min(JAW_MAX_RAD, smoothOpen * JAW_MAX_RAD);
      _scratchQuatA.setFromAxisAngle(lateral, jawAngle);
      applyWorldBoneDelta(jawRest, _scratchQuatA);

      if (cornersActive) {
        const cornerLat = (smoothWide - smoothRound) * 0.006;
        const cornerFwd = smoothRound * 0.003;
        const cornerUp = smoothWide * 0.002;
        if (cornerLeftRest) {
          _scratchVecA
            .copy(lateral)
            .multiplyScalar(cornerLat)
            .addScaledVector(forward, cornerFwd)
            .addScaledVector(up, cornerUp);
          applyWorldBoneDelta(cornerLeftRest, _scratchQuatA.identity(), undefined, _scratchVecA);
        }
        if (cornerRightRest) {
          _scratchVecA
            .copy(lateral)
            .multiplyScalar(-cornerLat)
            .addScaledVector(forward, cornerFwd)
            .addScaledVector(up, cornerUp);
          applyWorldBoneDelta(cornerRightRest, _scratchQuatA.identity(), undefined, _scratchVecA);
        }
      }

      const lipUp = smoothOpen * 0.0035;
      const lipFwd = smoothRound * 0.003;
      if (upperLipMidRest) {
        _scratchVecA.copy(up).multiplyScalar(lipUp).addScaledVector(forward, lipFwd);
        applyWorldBoneDelta(upperLipMidRest, _scratchQuatA.identity(), undefined, _scratchVecA);
      }
      if (upperLipLRest) {
        _scratchVecA.copy(up).multiplyScalar(lipUp * 0.85).addScaledVector(forward, lipFwd);
        applyWorldBoneDelta(upperLipLRest, _scratchQuatA.identity(), undefined, _scratchVecA);
      }
      if (upperLipRRest) {
        _scratchVecA.copy(up).multiplyScalar(lipUp * 0.85).addScaledVector(forward, lipFwd);
        applyWorldBoneDelta(upperLipRRest, _scratchQuatA.identity(), undefined, _scratchVecA);
      }
    }

    if (lidBlinkActive) {
      for (const pair of lidPairs) {
        if (pair.top) {
          const topAngle = pair.topSign * blinkVal * 0.35;
          _scratchQuatA.setFromAxisAngle(lateral, topAngle);
          applyWorldBoneDelta(pair.top, _scratchQuatA, pair.eyePivot);
        }
        if (pair.bottom) {
          const botAngle = -pair.topSign * blinkVal * 0.14;
          _scratchQuatA.setFromAxisAngle(lateral, botAngle);
          applyWorldBoneDelta(pair.bottom, _scratchQuatA, pair.eyePivot);
        }
      }
    }
  };

  return { update, diagnostics };
}
