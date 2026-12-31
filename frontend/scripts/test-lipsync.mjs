import assert from "node:assert/strict";
import esbuild from "esbuild";
import * as THREE from "three";

const built = esbuild.buildSync({
  entryPoints: ["src/components/avatar/lipSyncController.ts"],
  bundle: true,
  external: ["three", "three/*"],
  write: false,
  format: "cjs",
  platform: "node",
});

const mod = { exports: {} };
const fn = new Function("exports", "require", "module", built.outputFiles[0].text);
fn(mod.exports, (id) => (id === "three" ? THREE : {}), mod);

const { createLipSyncController, applyWorldBoneDelta, JAW_MAX_RAD } = mod.exports;

function makeMorphMesh(targetNames) {
  const geo = new THREE.BoxGeometry(1, 1, 1);
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
  mesh.morphTargetDictionary = {};
  mesh.morphTargetInfluences = new Array(targetNames.length).fill(0);
  targetNames.forEach((n, i) => {
    mesh.morphTargetDictionary[n] = i;
  });
  return mesh;
}

// 1. Tier 1 ARKit + single-letter exact-match rule
{
  const root = new THREE.Group();
  const head = makeMorphMesh(["jawOpen", "mouthFunnel", "mouthStretchLeft", "eyeBlinkLeft", "jaw"]);
  root.add(head);
  const ctrl = createLipSyncController(root);
  assert.equal(ctrl.diagnostics.tier, 1);
  assert.equal(ctrl.diagnostics.hasOculusVisemes, false);
  // "jaw" must NOT match single-letter "a" (so mouthMorphCount is 3: jawOpen, mouthFunnel, mouthStretchLeft)
  assert.equal(ctrl.diagnostics.mouthMorphCount, 3);

  // Mouth stays closed when state !== 'speaking' even with high audioLevel
  for (let i = 0; i < 10; i++) {
    ctrl.update(0.03, { state: "listening", audioLevel: 0.9 });
  }
  assert.equal(head.morphTargetInfluences[0], 0);

  // Speaking drives jawOpen within ARKit clamp (<= 0.75)
  for (let i = 0; i < 20; i++) {
    ctrl.update(0.03, { state: "speaking", audioLevel: 1.0 });
  }
  assert.ok(head.morphTargetInfluences[0] > 0.1);
  assert.ok(head.morphTargetInfluences[0] <= 0.75);
}

// 2. Tier 1 Oculus visemes + open-weight budget (jawOpen <= 0.35, total <= 0.85)
{
  const root = new THREE.Group();
  const head = makeMorphMesh(["viseme_aa", "viseme_O", "viseme_E", "jawOpen", "A"]);
  root.add(head);
  const ctrl = createLipSyncController(root);
  assert.equal(ctrl.diagnostics.tier, 1);
  assert.equal(ctrl.diagnostics.hasOculusVisemes, true);

  for (let i = 0; i < 25; i++) {
    ctrl.update(0.03, { state: "speaking", audioLevel: 1.0 });
  }
  assert.ok(head.morphTargetInfluences[3] <= 0.35);
  assert.ok(head.morphTargetInfluences[0] <= 0.85);
}

// 3. Synthetic latch: mid-utterance pause after live audio does NOT trigger synthetic motion
{
  const root = new THREE.Group();
  const head = makeMorphMesh(["jawOpen"]);
  root.add(head);
  const ctrl = createLipSyncController(root);

  // Live audio above gate
  for (let i = 0; i < 10; i++) {
    ctrl.update(0.03, { state: "speaking", audioLevel: 0.7 });
  }
  assert.ok(ctrl.diagnostics.openness > 0.1);

  // Mid-utterance pause for > 0.5s (longer than 400ms synthetic delay)
  for (let i = 0; i < 40; i++) {
    ctrl.update(0.03, { state: "speaking", audioLevel: 0.0 });
  }
  assert.equal(ctrl.diagnostics.openness, 0);
}

// 4. World-space delta helper under rotated parent + rest pose recovery
{
  const parent = new THREE.Group();
  parent.rotation.set(0.3, 0.7, -0.5);
  const bone = new THREE.Object3D();
  bone.position.set(0, 0.1, 0.05);
  bone.quaternion.setFromEuler(new THREE.Euler(0.2, -0.4, 0.1));
  parent.add(bone);
  parent.updateMatrixWorld(true);

  const restQuat = new THREE.Quaternion();
  bone.getWorldQuaternion(restQuat);
  const parentWorldQuat = new THREE.Quaternion();
  parent.getWorldQuaternion(parentWorldQuat);

  const rest = {
    bone,
    restLocalPos: bone.position.clone(),
    restLocalQuat: bone.quaternion.clone(),
    parentWorldQuat,
    parentWorldQuatInv: parentWorldQuat.clone().invert(),
    restWorldPos: new THREE.Vector3(),
  };
  bone.getWorldPosition(rest.restWorldPos);

  const worldPitch = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.25);
  applyWorldBoneDelta(rest, worldPitch);
  parent.updateMatrixWorld(true);

  const newWorldQuat = new THREE.Quaternion();
  bone.getWorldQuaternion(newWorldQuat);
  const expectedWorldQuat = worldPitch.clone().multiply(restQuat);
  assert.ok(Math.abs(newWorldQuat.dot(expectedWorldQuat)) > 0.9999);

  // Identity delta recovers rest pose
  applyWorldBoneDelta(rest, new THREE.Quaternion());
  assert.ok(Math.abs(bone.quaternion.dot(rest.restLocalQuat)) > 0.9999);
}

// 5. Tier 2 bone rig + jaw sign probe when naive sign is wrong
{
  const root = new THREE.Group();
  const head = new THREE.Object3D();
  head.name = "Bip01 Head";
  head.position.set(0, 1.5, 0);
  // Rotate jaw 180 deg around Z so naive +X rotation would move chin UP (+Y)
  const jaw = new THREE.Object3D();
  jaw.name = "Bip01 MJaw";
  jaw.position.set(0, -0.05, 0.04);
  jaw.rotation.z = Math.PI;
  const lowerLip = new THREE.Object3D();
  lowerLip.name = "Bip01 MLowerLip";
  lowerLip.position.set(0, 0, 0.05); // in world space after Z=180 this is still +Z
  jaw.add(lowerLip);
  head.add(jaw);
  root.add(head);

  const nose = new THREE.Object3D();
  nose.name = "Bip01 MNose";
  nose.position.set(0, 0, 0.12);
  head.add(nose);

  root.updateMatrixWorld(true);
  const restLipWorld = new THREE.Vector3();
  lowerLip.getWorldPosition(restLipWorld);

  const ctrl = createLipSyncController(root);
  assert.equal(ctrl.diagnostics.tier, 2);
  assert.equal(ctrl.diagnostics.jawActive, true);

  for (let i = 0; i < 20; i++) {
    ctrl.update(0.03, { state: "speaking", audioLevel: 0.9 });
  }
  root.updateMatrixWorld(true);
  const openLipWorld = new THREE.Vector3();
  lowerLip.getWorldPosition(openLipWorld);
  // Chin/lowerLip MUST move down (openLipWorld.y < restLipWorld.y)
  assert.ok(openLipWorld.y < restLipWorld.y - 0.001, `expected lip Y to drop, got ${openLipWorld.y} vs ${restLipWorld.y}`);
  assert.ok(JAW_MAX_RAD > 0);
}

// 6. Tier 3 static mesh
{
  const root = new THREE.Group();
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  root.add(box);
  const ctrl = createLipSyncController(root);
  assert.equal(ctrl.diagnostics.tier, 3);
  ctrl.update(0.016, { state: "speaking", audioLevel: 0.8 });
}

console.log("All 6 lipSyncController unit test suites passed!");
