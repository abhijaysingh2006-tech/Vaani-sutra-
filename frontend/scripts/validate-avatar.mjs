#!/usr/bin/env node
/**
 * Validates frontend/public/avatars/assistant.glb:
 *  - glTF 2.0 / GLB binary header & JSON chunk validity
 *  - File size <= 5 MB
 *  - Total triangle count <= 40,000
 *  - All 52 ARKit blendshape morph targets + 15 Oculus viseme_* morph targets present
 *
 * Usage:
 *   node scripts/validate-avatar.mjs [--strict]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GLB_PATH = path.resolve(__dirname, "../public/avatars/assistant.glb");
const strict = process.argv.includes("--strict");

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_TRIANGLES = 40_000;

const ARKIT_52 = [
  "browDownLeft", "browDownRight", "browInnerUp", "browOuterUpLeft", "browOuterUpRight",
  "cheekPuff", "cheekSquintLeft", "cheekSquintRight",
  "eyeBlinkLeft", "eyeBlinkRight", "eyeLookDownLeft", "eyeLookDownRight",
  "eyeLookInLeft", "eyeLookInRight", "eyeLookOutLeft", "eyeLookOutRight",
  "eyeLookUpLeft", "eyeLookUpRight", "eyeSquintLeft", "eyeSquintRight",
  "eyeWideLeft", "eyeWideRight",
  "jawForward", "jawLeft", "jawOpen", "jawRight",
  "mouthClose", "mouthDimpleLeft", "mouthDimpleRight", "mouthFrownLeft", "mouthFrownRight",
  "mouthFunnel", "mouthLeft", "mouthLowerDownLeft", "mouthLowerDownRight",
  "mouthPressLeft", "mouthPressRight", "mouthPucker", "mouthRight",
  "mouthRollLower", "mouthRollUpper", "mouthShrugLower", "mouthShrugUpper",
  "mouthSmileLeft", "mouthSmileRight", "mouthStretchLeft", "mouthStretchRight",
  "mouthUpperUpLeft", "mouthUpperUpRight",
  "noseSneerLeft", "noseSneerRight", "tongueOut",
];

const OCULUS_15 = [
  "viseme_sil", "viseme_PP", "viseme_FF", "viseme_TH", "viseme_DD",
  "viseme_kk", "viseme_CH", "viseme_SS", "viseme_nn", "viseme_RR",
  "viseme_aa", "viseme_E", "viseme_I", "viseme_O", "viseme_U",
];

if (!fs.existsSync(GLB_PATH)) {
  const msg = `[validate-avatar] ${GLB_PATH} not found. App will use Tier 2/3 fallback.`;
  if (strict) {
    console.error(`ERROR: ${msg}`);
    process.exit(1);
  } else {
    console.log(`SKIP: ${msg}`);
    process.exit(0);
  }
}

const buf = fs.readFileSync(GLB_PATH);
if (buf.byteLength > MAX_BYTES) {
  console.error(`FAIL: assistant.glb is ${(buf.byteLength / 1024 / 1024).toFixed(2)} MB (limit: 5 MB)`);
  process.exit(1);
}

// Parse GLB header (magic = 'glTF' = 0x46546C67, version = 2)
if (buf.byteLength < 20 || buf.readUInt32LE(0) !== 0x46546c67 || buf.readUInt32LE(4) !== 2) {
  console.error("FAIL: Invalid GLB v2 header");
  process.exit(1);
}

const jsonChunkLen = buf.readUInt32LE(12);
const jsonChunkType = buf.readUInt32LE(16);
if (jsonChunkType !== 0x4e4f534a) {
  console.error("FAIL: First GLB chunk is not JSON");
  process.exit(1);
}

const gltf = JSON.parse(buf.subarray(20, 20 + jsonChunkLen).toString("utf8"));

// Count triangles & collect morph target names
let triangles = 0;
const targetNames = new Set();

for (const mesh of gltf.meshes || []) {
  for (const name of mesh.extras?.targetNames || []) {
    targetNames.add(name);
  }
  for (const prim of mesh.primitives || []) {
    for (const name of prim.extras?.targetNames || []) {
      targetNames.add(name);
    }
    if (prim.indices !== undefined && gltf.accessors?.[prim.indices]) {
      triangles += Math.floor(gltf.accessors[prim.indices].count / 3);
    } else if (prim.attributes?.POSITION !== undefined && gltf.accessors?.[prim.attributes.POSITION]) {
      triangles += Math.floor(gltf.accessors[prim.attributes.POSITION].count / 3);
    }
  }
}

if (triangles > MAX_TRIANGLES) {
  console.error(`FAIL: Triangle count ${triangles} exceeds ${MAX_TRIANGLES}`);
  process.exit(1);
}

const missingArkit = ARKIT_52.filter((t) => !targetNames.has(t));
const missingVisemes = OCULUS_15.filter((t) => !targetNames.has(t));

if (missingArkit.length > 0 || missingVisemes.length > 0) {
  console.error("FAIL: Missing required morph targets:", { missingArkit, missingVisemes });
  process.exit(1);
}

console.log(
  `PASS: assistant.glb (${(buf.byteLength / 1024 / 1024).toFixed(2)} MB, ${triangles} tris, 52 ARKit + 15 visemes verified)`
);
