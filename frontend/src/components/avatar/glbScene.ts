import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import type { AvatarState } from "../../types";
import {
  createGestureController,
  GESTURES_ENABLED,
  type GestureController,
} from "./gestureController";
import { createLipSyncController, type LipSyncController } from "./lipSyncController";

export const MODEL_YAW = 0;
export const FRAMING: "upper-body" | "bust" = "upper-body";
const GLB_URL = "/avatars/assistant.glb";
const LOAD_TIMEOUT_MS = 15000;

export interface CachedCameraFraming {
  position: THREE.Vector3;
  target: THREE.Vector3;
  elbowWorldY: number | null;
  spanHeight: number;
}

export interface GlbAvatarInstance {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controller: LipSyncController;
  gesture: GestureController;
  framing: CachedCameraFraming;
  resize: (width: number, height: number) => void;
  render: () => void;
  dispose: () => void;
}

function disposeObjectTree(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry) {
      mesh.geometry.dispose();
    }
    const matOrArr = mesh.material;
    if (Array.isArray(matOrArr)) {
      for (const m of matOrArr) disposeMaterial(m);
    } else if (matOrArr) {
      disposeMaterial(matOrArr);
    }
  });
}

function disposeMaterial(mat: THREE.Material): void {
  for (const val of Object.values(mat)) {
    if (val && typeof val === "object" && (val as THREE.Texture).isTexture) {
      (val as THREE.Texture).dispose();
    }
  }
  mat.dispose();
}

/**
 * Compute camera framing from the idle base posture.
 * Must be called while the rig is in the idle base posture (never in a lifted state pose).
 */
export function computeAvatarFraming(
  root: THREE.Object3D,
  elbowWorldY: number | null,
  framingMode: "upper-body" | "bust" = FRAMING,
  fovDeg = 30
): CachedCameraFraming {
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(size);
  box.getCenter(center);

  let headBone: THREE.Object3D | null = null;
  root.traverse((obj) => {
    if (!headBone && /head$|head /i.test(obj.name) && !/headtop|head_end/i.test(obj.name)) {
      headBone = obj;
    }
  });
  if (!headBone) {
    root.traverse((obj) => {
      if (!headBone && /head/i.test(obj.name)) headBone = obj;
    });
  }

  let targetX = center.x;
  let targetY = center.y;
  let targetZ = center.z;
  let eyeY = center.y;
  let spanHeight = Math.max(0.4, size.y);
  let fillRatio = framingMode === "upper-body" ? 0.88 : 0.8;

  if (headBone) {
    const headPos = new THREE.Vector3();
    (headBone as THREE.Object3D).getWorldPosition(headPos);
    const crownY = box.max.y > headPos.y ? box.max.y : headPos.y + 0.14;
    const headH = Math.max(0.18, (crownY - headPos.y) * 2.1);

    let bottomY: number;
    if (framingMode === "upper-body" && elbowWorldY !== null) {
      // Solve: bottomY = elbowY - 0.15 * (crownY - bottomY) => bottomY = (elbowY - 0.15 * crownY) / 0.85
      bottomY = (elbowWorldY - 0.15 * crownY) / 0.85;
      if (bottomY >= headPos.y - 0.2) {
        bottomY = headPos.y - 1.8 * headH;
      }
    } else if (framingMode === "upper-body") {
      bottomY = headPos.y - 2.0 * headH;
    } else {
      bottomY = headPos.y - 1.1 * headH;
    }

    spanHeight = Math.max(0.35, crownY - bottomY);
    targetX = headPos.x;
    targetY = (crownY + bottomY) * 0.5;
    targetZ = headPos.z;
    eyeY = framingMode === "upper-body" ? targetY + spanHeight * 0.08 : headPos.y + 0.03;
  } else if (size.x > 0 && size.y / size.x > 2.2) {
    spanHeight = size.y * (framingMode === "upper-body" ? 0.52 : 0.35);
    targetY = box.max.y - spanHeight * 0.5;
    eyeY = targetY + spanHeight * 0.12;
  }

  const fovRad = THREE.MathUtils.degToRad(fovDeg);
  const distance = spanHeight / fillRatio / 2 / Math.tan(fovRad / 2);

  return {
    position: new THREE.Vector3(targetX, eyeY, targetZ + distance),
    target: new THREE.Vector3(targetX, targetY, targetZ),
    elbowWorldY,
    spanHeight,
  };
}

export async function loadGlbAvatarScene(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  isDisposed: () => boolean,
  options?: {
    initialState?: AvatarState;
    reducedMotion?: boolean;
    gesturesEnabled?: boolean;
  }
): Promise<GlbAvatarInstance> {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    alpha: true,
    antialias: true,
    powerPreference: "high-performance",
  });
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(Math.max(1, width), Math.max(1, height), false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();

  const pmremGen = new THREE.PMREMGenerator(renderer);
  const roomEnv = new RoomEnvironment();
  const pmremTarget = pmremGen.fromScene(roomEnv, 0.04);
  roomEnv.dispose();
  pmremGen.dispose();
  scene.environment = pmremTarget.texture;
  if ("environmentIntensity" in scene) {
    (scene as THREE.Scene & { environmentIntensity: number }).environmentIntensity = 0.55;
  }

  const keyLight = new THREE.DirectionalLight(0xfff5e8, 1.35);
  keyLight.position.set(1.5, 2.2, 2.6);
  const fillLight = new THREE.DirectionalLight(0xdcebff, 0.65);
  fillLight.position.set(-2.0, 1.2, 1.8);
  const rimLight = new THREE.DirectionalLight(0xcffafe, 0.75);
  rimLight.position.set(0.2, 2.0, -2.2);
  scene.add(keyLight, fillLight, rimLight);

  const camera = new THREE.PerspectiveCamera(
    30,
    Math.max(1, width) / Math.max(1, height),
    0.05,
    50
  );

  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);

  let timerId = 0;
  const loadPromise = loader.loadAsync(GLB_URL);
  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = window.setTimeout(() => reject(new Error("GLB load timeout")), LOAD_TIMEOUT_MS);
  });

  let gltf;
  try {
    gltf = await Promise.race([loadPromise, timeoutPromise]);
  } catch (err) {
    window.clearTimeout(timerId);
    pmremTarget.dispose();
    renderer.dispose();
    throw err;
  }
  window.clearTimeout(timerId);

  if (isDisposed()) {
    disposeObjectTree(gltf.scene);
    pmremTarget.dispose();
    renderer.dispose();
    throw new Error("Disposed before GLB ready");
  }

  const rootGroup = new THREE.Group();
  rootGroup.rotation.y = MODEL_YAW;
  rootGroup.add(gltf.scene);
  scene.add(rootGroup);

  rootGroup.traverse((obj) => {
    if ((obj as THREE.SkinnedMesh).isSkinnedMesh) {
      obj.frustumCulled = false;
    }
  });

  // Init order:
  // 1. Create both controllers
  const controller = createLipSyncController(rootGroup);
  const allowGestures = (options?.gesturesEnabled ?? GESTURES_ENABLED) && GESTURES_ENABLED;
  let gesture: GestureController;
  try {
    gesture = createGestureController(rootGroup, { enabled: allowGestures });
  } catch {
    gesture = createGestureController(rootGroup, { enabled: false });
  }

  // 2. Snap to 'idle' base posture (never current state) -> updateMatrixWorld
  const reduced = Boolean(options?.reducedMotion);
  gesture.snapToState("idle", reduced);
  rootGroup.updateMatrixWorld(true);

  // 3. Measure elbow world height & compute cached camera framing from idle base posture
  const elbowWorldY = gesture.getElbowWorldY();
  const framing = computeAvatarFraming(rootGroup, elbowWorldY, FRAMING, camera.fov);
  camera.position.copy(framing.position);
  camera.lookAt(framing.target);
  camera.updateProjectionMatrix();

  // 4. Snap springs to active state's targets (zero velocity) -> updateMatrixWorld
  gesture.snapToState(options?.initialState ?? "idle", reduced);
  rootGroup.updateMatrixWorld(true);

  const resize = (w: number, h: number) => {
    const safeW = Math.max(1, w);
    const safeH = Math.max(1, h);
    camera.aspect = safeW / safeH;
    camera.position.copy(framing.position);
    camera.lookAt(framing.target);
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(safeW, safeH, false);
  };

  const render = () => {
    renderer.render(scene, camera);
  };

  const dispose = () => {
    disposeObjectTree(rootGroup);
    pmremTarget.dispose();
    renderer.dispose();
    try {
      renderer.forceContextLoss();
    } catch {
      // ignore
    }
  };

  return {
    renderer,
    scene,
    camera,
    controller,
    gesture,
    framing,
    resize,
    render,
    dispose,
  };
}
