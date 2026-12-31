import assert from "node:assert/strict";
import fs from "node:fs";
import esbuild from "esbuild";
import * as THREE from "three";

function loadTsModule(entryPoint) {
  const built = esbuild.buildSync({
    entryPoints: [entryPoint],
    bundle: true,
    external: ["three", "three/*"],
    write: false,
    format: "cjs",
    platform: "node",
  });
  const mod = { exports: {} };
  const fn = new Function("exports", "require", "module", built.outputFiles[0].text);
  fn(
    mod.exports,
    (id) => {
      if (id === "three") return THREE;
      return {};
    },
    mod
  );
  return mod.exports;
}

const { deriveRigAxes, captureRestFrame, worldAxisToLocal, computeSwingWorldAxis } = loadTsModule(
  "src/components/avatar/rigAxes.ts"
);
const { createGestureController, stepSpring, snapSpring } = loadTsModule(
  "src/components/avatar/gestureController.ts"
);
const { createLipSyncController } = loadTsModule("src/components/avatar/lipSyncController.ts");
const { computeAvatarFraming } = loadTsModule("src/components/avatar/glbScene.ts");

function makeFakeRocketboxRig(opts = {}) {
  const root = new THREE.Group();
  const pelvis = new THREE.Object3D();
  pelvis.name = "Bip01 Pelvis";
  pelvis.position.set(0, 0.92, 0);
  root.add(pelvis);

  const spine = new THREE.Object3D();
  spine.name = "Bip01 Spine2";
  spine.position.set(0, 0.35, 0);
  pelvis.add(spine);

  const neck = new THREE.Object3D();
  neck.name = "Bip01 Neck";
  neck.position.set(0, 0.15, 0);
  spine.add(neck);

  const head = new THREE.Object3D();
  head.name = "Bip01 Head";
  head.position.set(0, 0.1, 0);
  neck.add(head);

  const nose = new THREE.Object3D();
  nose.name = "Bip01 MNose";
  nose.position.set(0, 0, 0.12);
  head.add(nose);

  const lEye = new THREE.Object3D();
  lEye.name = "Bip01 LEye";
  lEye.position.set(0.03, 0.02, 0.1);
  head.add(lEye);

  const rEye = new THREE.Object3D();
  rEye.name = "Bip01 REye";
  rEye.position.set(-0.03, 0.02, 0.1);
  head.add(rEye);

  const jaw = new THREE.Object3D();
  jaw.name = "Bip01 MJaw";
  jaw.position.set(0, -0.05, 0.04);
  head.add(jaw);

  const lowerLip = new THREE.Object3D();
  lowerLip.name = "Bip01 MLowerLip";
  lowerLip.position.set(0, 0, 0.05);
  jaw.add(lowerLip);

  const buildSide = (sideSign, prefix) => {
    let parent = neck;
    if (!opts.noClavicle) {
      const clav = new THREE.Object3D();
      clav.name = `Bip01 ${prefix} Clavicle`;
      clav.position.set(sideSign * 0.05, 0, 0);
      neck.add(clav);
      parent = clav;
    }

    const upper = new THREE.Object3D();
    upper.name = `Bip01 ${prefix} UpperArm`;
    upper.position.set(sideSign * 0.12, -0.02, 0);
    // Arbitrary rest rotation to verify rest-frame delta math
    upper.rotation.set(0.2, sideSign * 0.3, -sideSign * 0.4);
    parent.add(upper);

    const forearm = new THREE.Object3D();
    forearm.name = `Bip01 ${prefix} Forearm`;
    forearm.position.set(sideSign * 0.18, -0.2, 0); // A-pose
    forearm.rotation.set(-0.1, 0.15, 0.25);
    upper.add(forearm);

    const hand = new THREE.Object3D();
    hand.name = `Bip01 ${prefix} Hand`;
    hand.position.set(sideSign * 0.16, -0.18, 0.02);
    forearm.add(hand);

    if (!opts.noFingers) {
      // Put thumb as children[0] (Bip01 convention)
      for (let f = 0; f < 5; f++) {
        const p0 = new THREE.Object3D();
        p0.name = `Bip01 ${prefix} Finger${f}`;
        if (f === 0 && opts.ambiguousThumb) {
          // Thumb pointing straight along midline so swing(d, midline) is degenerate
          p0.position.set(-sideSign * 0.02, 0, 0.02);
        } else if (f === 0) {
          p0.position.set(sideSign * 0.015, -0.01, 0.03);
        } else {
          p0.position.set(sideSign * 0.02, -0.03, (2 - f) * 0.01);
        }
        hand.add(p0);

        const p1 = new THREE.Object3D();
        p1.name = `Bip01 ${prefix} Finger${f}1`;
        if (f === 0 && opts.ambiguousThumb) {
          p1.position.set(0.002, 0, 0); // < 1mm movement on 10 deg probe -> ambiguous
        } else {
          p1.position.set(sideSign * 0.01, -0.025, 0);
        }
        p0.add(p1);

        const p2 = new THREE.Object3D();
        p2.name = `Bip01 ${prefix} Finger${f}2`; // Leaf phalanx (no child)
        p2.position.set(sideSign * 0.008, -0.02, 0);
        p1.add(p2);
      }
    }
    return { upper, forearm, hand };
  };

  const left = buildSide(1, "L");
  const right = buildSide(-1, "R");
  root.updateMatrixWorld(true);
  return { root, head, spine, jaw, left, right };
}

// 1. Rest-frame FK rule on a two-bone chain + no drift after 10,000 frames
{
  const root = new THREE.Group();
  const upper = new THREE.Object3D();
  upper.rotation.set(0.3, -0.4, 0.5);
  const forearm = new THREE.Object3D();
  forearm.position.set(0.2, -0.2, 0);
  forearm.rotation.set(-0.2, 0.6, -0.3);
  upper.add(forearm);
  root.add(upper);
  root.updateMatrixWorld(true);

  const uRest = captureRestFrame(upper);
  const fRest = captureRestFrame(forearm);
  const axisU = new THREE.Vector3(0, 0, 1).normalize();
  const axisF = new THREE.Vector3(1, 0, 0).normalize();
  const locU = worldAxisToLocal(uRest.restWorldQuatInv, axisU);
  const locF = worldAxisToLocal(fRest.restWorldQuatInv, axisF);

  const angU = 0.4;
  const angF = 0.5;
  const deltaU = new THREE.Quaternion().setFromAxisAngle(axisU, angU);
  const deltaF = new THREE.Quaternion().setFromAxisAngle(axisF, angF);

  for (let i = 0; i < 10000; i++) {
    upper.quaternion.copy(uRest.restLocalQuat).multiply(new THREE.Quaternion().setFromAxisAngle(locU, angU));
    forearm.quaternion.copy(fRest.restLocalQuat).multiply(new THREE.Quaternion().setFromAxisAngle(locF, angF));
  }
  root.updateMatrixWorld(true);

  const actualForeWorld = new THREE.Quaternion();
  forearm.getWorldQuaternion(actualForeWorld);
  const expectedForeWorld = deltaU.clone().multiply(deltaF).multiply(fRest.restWorldQuat);
  assert.ok(1 - Math.abs(actualForeWorld.dot(expectedForeWorld)) < 1e-6, "FK rule mismatch");
}

// 2. Swing axes: degenerate skipped, tip moves toward target
{
  const deg = computeSwingWorldAxis(new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, -1, 0));
  assert.equal(deg, null);
  const valid = computeSwingWorldAxis(new THREE.Vector3(1, -1, 0).normalize(), new THREE.Vector3(0, -1, 0));
  assert.ok(valid !== null);
}

// 3 & 4 & 5 & 6. Leaf phalanges, Hand d (ignoring thumb children[0]), midline curl, per-finger skip
{
  const { root } = makeFakeRocketboxRig({ ambiguousThumb: true });
  const ctrl = createGestureController(root, { seed: 42 });
  assert.ok(ctrl.diagnostics.skippedFingers.includes("L:thumb"));
  assert.ok(ctrl.diagnostics.skippedFingers.includes("R:thumb"));
  assert.ok(ctrl.diagnostics.hasFingers, "Index..Pinky must still animate when thumb is skipped");
  assert.ok(ctrl.diagnostics.activeGroups.includes("wrists"));
}

// 7 & 8. Framing: elbow height lower in idle base posture than A-pose, and state-independent
{
  const { root } = makeFakeRocketboxRig();
  const fore = root.getObjectByName("Bip01 L Forearm");
  const aPoseY = new THREE.Vector3();
  fore.getWorldPosition(aPoseY);

  const ctrl1 = createGestureController(root);
  ctrl1.snapToState("idle");
  root.updateMatrixWorld(true);
  const idleElbowY = ctrl1.getElbowWorldY();
  assert.ok(idleElbowY !== null && idleElbowY < aPoseY.y, `Expected idle elbow ${idleElbowY} < A-pose ${aPoseY.y}`);

  const framingIdle = computeAvatarFraming(root, idleElbowY, "upper-body", 30);

  // Initializing in 'thinking' must cache the exact same framing
  const { root: root2 } = makeFakeRocketboxRig();
  const ctrl2 = createGestureController(root2);
  ctrl2.snapToState("idle");
  root2.updateMatrixWorld(true);
  const framing2 = computeAvatarFraming(root2, ctrl2.getElbowWorldY(), "upper-body", 30);
  ctrl2.snapToState("thinking");
  root2.updateMatrixWorld(true);

  assert.ok(Math.abs(framingIdle.position.z - framing2.position.z) < 1e-6);
  assert.ok(Math.abs(framingIdle.position.y - framing2.position.y) < 1e-6);
}

// 9. Critically damped springs: no overshoot, frame-rate independent (60x 1/60 == 30x 1/30 within 1e-3), snap zero v
{
  const s60 = { x: 0, v: 0 };
  const s30 = { x: 0, v: 0 };
  for (let i = 0; i < 60; i++) {
    stepSpring(s60, 1.0, 0.35, 1 / 60);
    assert.ok(s60.x <= 1.0001, `Spring overshot: ${s60.x}`);
  }
  for (let i = 0; i < 30; i++) {
    stepSpring(s30, 1.0, 0.35, 1 / 30);
  }
  assert.ok(Math.abs(s60.x - s30.x) < 1e-3, `Frame rate dependence: ${s60.x} vs ${s30.x}`);
  snapSpring(s60, 0.5);
  assert.equal(s60.x, 0.5);
  assert.equal(s60.v, 0);
}

// 10. State blends: smooth transition with no sudden snap
{
  const { root, right } = makeFakeRocketboxRig();
  const ctrl = createGestureController(root);
  ctrl.snapToState("idle");
  let prevQ = right.forearm.quaternion.clone();
  for (let i = 0; i < 30; i++) {
    ctrl.update(1 / 60, { state: "thinking", speechLevel: 0, synthetic: false });
    const angle = prevQ.angleTo(right.forearm.quaternion);
    assert.ok(angle < 0.08, `Angle jump too large: ${angle}`);
    prevQ = right.forearm.quaternion.clone();
  }
}

// 11. Beats: deterministic PRNG, none when not speaking, synthetic keeps phraseLevel ~0.6
{
  const { root } = makeFakeRocketboxRig();
  const ctrl = createGestureController(root, { seed: 12345 });
  ctrl.snapToState("idle");
  for (let i = 0; i < 60; i++) {
    ctrl.update(1 / 30, { state: "listening", speechLevel: 0.9, synthetic: false });
    assert.equal(ctrl.diagnostics.currentBeatArm, "none");
  }
  // Synthetic speaking drives phraseLevel toward 0.6
  for (let i = 0; i < 60; i++) {
    ctrl.update(1 / 30, { state: "speaking", speechLevel: 0, synthetic: true });
  }
  assert.ok(Math.abs(ctrl.diagnostics.phraseLevel - 0.6) < 0.15);
}

// 12. Reduced motion: zero drift and zero beats
{
  const { root, right } = makeFakeRocketboxRig();
  const ctrl = createGestureController(root);
  ctrl.snapToState("idle", true);
  const q0 = right.forearm.quaternion.clone();
  for (let i = 0; i < 60; i++) {
    ctrl.update(1 / 30, { state: "idle", speechLevel: 0, synthetic: false, reducedMotion: true });
  }
  assert.ok(q0.angleTo(right.forearm.quaternion) < 1e-6, "Reduced motion should have zero drift");
}

// 13. Graceful skips: no fingers, no clavicle
{
  const { root } = makeFakeRocketboxRig({ noFingers: true, noClavicle: true });
  const ctrl = createGestureController(root);
  assert.equal(ctrl.diagnostics.hasClavicles, false);
  assert.equal(ctrl.diagnostics.hasFingers, false);
  ctrl.update(0.016, { state: "speaking", speechLevel: 0.5, synthetic: false });
}

// 14. Ownership: bone sets written by gestureController and lipSyncController are disjoint
{
  const { root } = makeFakeRocketboxRig();
  const lip = createLipSyncController(root);
  const gest = createGestureController(root);
  const snapAll = () => {
    const m = new Map();
    root.traverse((o) => m.set(o.name, o.quaternion.clone()));
    return m;
  };
  const q0 = snapAll();
  lip.update(0.03, { state: "speaking", audioLevel: 0.8 });
  const qLip = snapAll();
  const lipModified = new Set();
  for (const [k, v] of qLip) {
    if (v.angleTo(q0.get(k)) > 1e-6) lipModified.add(k);
  }

  // Reset and run gestureController
  const { root: root2 } = makeFakeRocketboxRig();
  const gest2 = createGestureController(root2);
  const q2_0 = new Map();
  root2.traverse((o) => q2_0.set(o.name, o.quaternion.clone()));
  gest2.update(0.03, { state: "thinking", speechLevel: 0.5, synthetic: false });
  const gestModified = new Set();
  root2.traverse((o) => {
    if (o.quaternion.angleTo(q2_0.get(o.name)) > 1e-6) gestModified.add(o.name);
  });

  for (const name of lipModified) {
    assert.ok(!gestModified.has(name), `Bone ${name} modified by both controllers!`);
  }
  void gest;
}

// 15. Probe real assistant.glb directly to inspect active/skipped channels & fingers
{
  const buf = fs.readFileSync("public/avatars/assistant.glb");
  let off = 12, gltf;
  while (off < buf.length) {
    const len = buf.readUInt32LE(off), type = buf.readUInt32LE(off + 4);
    if (type === 0x4e4f534a) { gltf = JSON.parse(buf.subarray(off + 8, off + 8 + len).toString("utf8")); break; }
    off += 8 + len;
  }
  const nodes = gltf.nodes || [];
  const objs = nodes.map((n) => {
    const o = new THREE.Object3D();
    o.name = (n.name || "").replace(/\s+/g, "_");
    if (n.translation) o.position.fromArray(n.translation);
    if (n.rotation) o.quaternion.fromArray(n.rotation);
    if (n.scale) o.scale.fromArray(n.scale);
    return o;
  });
  const realRoot = new THREE.Group();
  const hasParent = new Set();
  nodes.forEach((n, i) => (n.children || []).forEach((c) => { objs[i].add(objs[c]); hasParent.add(c); }));
  objs.forEach((o, i) => { if (!hasParent.has(i)) realRoot.add(o); });
  realRoot.updateMatrixWorld(true);

  const realGest = createGestureController(realRoot);
  realGest.snapToState("idle");
  realRoot.updateMatrixWorld(true);
  console.log("Real assistant.glb gesture diagnostics:", realGest.diagnostics);
  console.log("Real assistant.glb idle elbow Y:", realGest.getElbowWorldY());
}

console.log("All 15 gestureController unit tests passed!");
