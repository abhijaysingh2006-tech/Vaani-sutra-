import * as THREE from "three";

export interface RigAxes {
  up: THREE.Vector3;
  lateral: THREE.Vector3;
  forward: THREE.Vector3;
  flippedLateral: boolean;
}

export interface RestFrameCache {
  bone: THREE.Object3D;
  restLocalPos: THREE.Vector3;
  restLocalQuat: THREE.Quaternion;
  restWorldQuat: THREE.Quaternion;
  restWorldQuatInv: THREE.Quaternion;
  restWorldPos: THREE.Vector3;
}

/**
 * Derive character world axes from the rest rig:
 * up = +Y, lateral = leftEye - rightEye (fallback upper arms, fallback +X),
 * forward = lateral x up (flipped if nose/eyes are behind head along forward).
 */
export function deriveRigAxes(root: THREE.Object3D): RigAxes {
  root.updateMatrixWorld(true);
  const allObjects: THREE.Object3D[] = [];
  root.traverse((o) => allObjects.push(o));

  const findObj = (re: RegExp): THREE.Object3D | null =>
    allObjects.find((o) => re.test(o.name)) || null;

  const headBone = findObj(/head$|head /i) || findObj(/head/i);
  const noseBone = findObj(/nose/i);
  const leftEyeBone = findObj(/^.*l.?eye$/i) || findObj(/eye.?l$/i) || findObj(/left.?eye/i);
  const rightEyeBone = findObj(/^.*r.?eye$/i) || findObj(/eye.?r$/i) || findObj(/right.?eye/i);
  const leftArmBone = findObj(/l.?upperarm|left.?upperarm|left.?arm/i);
  const rightArmBone = findObj(/r.?upperarm|right.?upperarm|right.?arm/i);

  const up = new THREE.Vector3(0, 1, 0);
  const lateral = new THREE.Vector3(1, 0, 0);

  if (leftEyeBone && rightEyeBone) {
    const lp = new THREE.Vector3();
    const rp = new THREE.Vector3();
    leftEyeBone.getWorldPosition(lp);
    rightEyeBone.getWorldPosition(rp);
    if (lp.distanceToSquared(rp) > 1e-6) {
      lateral.copy(lp).sub(rp);
      lateral.y = 0;
      if (lateral.lengthSq() > 1e-6) lateral.normalize();
      else lateral.set(1, 0, 0);
    }
  } else if (leftArmBone && rightArmBone) {
    const lp = new THREE.Vector3();
    const rp = new THREE.Vector3();
    leftArmBone.getWorldPosition(lp);
    rightArmBone.getWorldPosition(rp);
    if (lp.distanceToSquared(rp) > 1e-6) {
      lateral.copy(lp).sub(rp);
      lateral.y = 0;
      if (lateral.lengthSq() > 1e-6) lateral.normalize();
      else lateral.set(1, 0, 0);
    }
  }

  const forward = new THREE.Vector3().crossVectors(lateral, up).normalize();
  let flippedLateral = false;
  const frontRef = noseBone || leftEyeBone || rightEyeBone;
  if (headBone && frontRef) {
    const hp = new THREE.Vector3();
    const fp = new THREE.Vector3();
    headBone.getWorldPosition(hp);
    frontRef.getWorldPosition(fp);
    if (fp.sub(hp).dot(forward) < 0) {
      lateral.negate();
      forward.crossVectors(lateral, up).normalize();
      flippedLateral = true;
    }
  }

  return { up, lateral, forward, flippedLateral };
}

export function captureRestFrame(bone: THREE.Object3D): RestFrameCache {
  const restWorldQuat = new THREE.Quaternion();
  const restWorldPos = new THREE.Vector3();
  bone.getWorldQuaternion(restWorldQuat);
  bone.getWorldPosition(restWorldPos);
  return {
    bone,
    restLocalPos: bone.position.clone(),
    restLocalQuat: bone.quaternion.clone(),
    restWorldQuat,
    restWorldQuatInv: restWorldQuat.clone().invert(),
    restWorldPos,
  };
}

/**
 * Convert a world-space rotation axis `worldAxis` (measured in the rest pose)
 * into the bone's local space: axisLocal = W_rest^-1 * worldAxis.
 */
export function worldAxisToLocal(
  restWorldQuatInv: THREE.Quaternion,
  worldAxis: THREE.Vector3
): THREE.Vector3 {
  return worldAxis.clone().applyQuaternion(restWorldQuatInv).normalize();
}

/**
 * Compute swing axis = normalize(d x targetDir) in world space.
 * Returns null if |d x targetDir| < 0.1 (degenerate).
 */
export function computeSwingWorldAxis(
  restDirWorld: THREE.Vector3,
  targetDirWorld: THREE.Vector3
): THREE.Vector3 | null {
  const cross = new THREE.Vector3().crossVectors(restDirWorld, targetDirWorld);
  if (cross.length() < 0.1) {
    return null;
  }
  return cross.normalize();
}
