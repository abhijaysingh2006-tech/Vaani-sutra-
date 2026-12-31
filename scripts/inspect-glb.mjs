import fs from "node:fs";
import path from "node:path";

const glbPath = process.argv[2] || path.resolve("frontend/public/avatars/assistant.glb");
const buf = fs.readFileSync(glbPath);

const magic = buf.readUInt32LE(0);
const version = buf.readUInt32LE(4);
const totalLen = buf.readUInt32LE(8);
if (magic !== 0x46546c67 || version !== 2) {
  throw new Error(`Invalid GLB header: magic=0x${magic.toString(16)} version=${version}`);
}

let offset = 12;
let gltf = null;
while (offset < totalLen && offset + 8 <= buf.length) {
  const chunkLen = buf.readUInt32LE(offset);
  const chunkType = buf.readUInt32LE(offset + 4);
  const chunkData = buf.subarray(offset + 8, offset + 8 + chunkLen);
  if (chunkType === 0x4e4f534a) {
    gltf = JSON.parse(chunkData.toString("utf8"));
    break;
  }
  offset += 8 + chunkLen;
}
if (!gltf) {
  throw new Error("Missing JSON chunk in GLB");
}

const fileSizeMB = buf.length / (1024 * 1024);
console.log(`File: ${glbPath}`);
console.log(`Size: ${buf.length} bytes (${fileSizeMB.toFixed(2)} MB)`);
if (buf.length > 15 * 1024 * 1024) {
  console.warn("WARNING: File size exceeds 15 MB!");
}
console.log("extensionsUsed:", gltf.extensionsUsed || []);
console.log("extensionsRequired:", gltf.extensionsRequired || []);

const accessors = gltf.accessors || [];
const meshes = gltf.meshes || [];
let totalTriangles = 0;
let totalPrimitives = 0;

console.log("\nMeshes:");
meshes.forEach((m, mi) => {
  const prims = m.primitives || [];
  let meshTris = 0;
  const targetCounts = [];
  const targetNames = [];

  prims.forEach((p, pi) => {
    totalPrimitives += 1;
    let tris = 0;
    if (p.indices !== undefined && accessors[p.indices]) {
      tris = Math.floor(accessors[p.indices].count / 3);
    } else if (p.attributes && p.attributes.POSITION !== undefined && accessors[p.attributes.POSITION]) {
      tris = Math.floor(accessors[p.attributes.POSITION].count / 3);
    }
    meshTris += tris;
    const tCount = Array.isArray(p.targets) ? p.targets.length : 0;
    targetCounts.push(tCount);
    if (tCount > 0) {
      const names = m.extras?.targetNames || p.extras?.targetNames || null;
      if (Array.isArray(names) && names.length > 0) {
        targetNames.push(...names);
      } else {
        targetNames.push(`prim[${pi}]: unnamed targets (${tCount})`);
      }
    }
  });

  totalTriangles += meshTris;
  const maxTargets = targetCounts.length ? Math.max(...targetCounts) : 0;
  console.log(
    `  [${mi}] ${m.name || "(unnamed)"}: primitives=${prims.length}, triangles=${meshTris}, morphTargets=${maxTargets}` +
      (maxTargets > 0 ? `, targetNames=${JSON.stringify(targetNames)}` : "")
  );
});
console.log(`Total meshes: ${meshes.length}, primitives: ${totalPrimitives}, triangles: ${totalTriangles}`);
console.log(`Animations: ${(gltf.animations || []).length}`);

// Skins & bones
const nodes = gltf.nodes || [];
const skins = gltf.skins || [];
const allJointNames = [];
skins.forEach((skin, si) => {
  const joints = skin.joints || [];
  const names = joints.map((ji) => nodes[ji]?.name || `node_${ji}`);
  allJointNames.push(...names);
  console.log(`\nSkin[${si}] (${skin.name || "unnamed"}): ${joints.length} joints`);
});

const hasBone = (re) => allJointNames.some((n) => re.test(n));
console.log("Bone checks:", {
  head: hasBone(/head/i),
  neck: hasBone(/neck/i),
  spineOrChest: hasBone(/spine|chest/i),
  jaw: hasBone(/jaw|chin/i),
  eye: hasBone(/eye(?!blink|lid)/i),
  eyelid: hasBone(/eyeblink|eyelid/i),
  mouthCorner: hasBone(/mouth.?corner/i),
});

// Images
const bufferViews = gltf.bufferViews || [];
const images = gltf.images || [];
console.log(`\nImages (${images.length}):`);
images.forEach((img, ii) => {
  let byteSize = 0;
  if (img.bufferView !== undefined && bufferViews[img.bufferView]) {
    byteSize = bufferViews[img.bufferView].byteLength || 0;
  } else if (typeof img.uri === "string" && img.uri.startsWith("data:")) {
    const b64 = img.uri.split(",")[1] || "";
    byteSize = Math.floor((b64.length * 3) / 4);
  }
  console.log(`  [${ii}] mime=${img.mimeType || "unknown"}, bytes=${byteSize}`);
  if (byteSize > 2 * 1024 * 1024) {
    console.warn(`  WARNING: Image[${ii}] exceeds 2 MB (${byteSize} bytes)`);
  }
});

// Materials
const materials = gltf.materials || [];
console.log(`\nMaterials (${materials.length}):`);
materials.forEach((mat, mi) => {
  console.log(`  [${mi}] ${mat.name || "(unnamed)"}: alphaMode=${mat.alphaMode || "OPAQUE"}`);
});

// Hierarchy & World Transforms (4x4 column-major matrices)
function mat4Identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}
function mat4Mul(a, b) {
  const out = new Array(16).fill(0);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3];
    }
  }
  return out;
}
function mat4FromTRS(t = [0, 0, 0], q = [0, 0, 0, 1], s = [1, 1, 1]) {
  const [x, y, z, w] = q;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const [sx, sy, sz] = s;
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    t[0], t[1], t[2], 1,
  ];
}

const worldMats = new Array(nodes.length);
const parentIdx = new Array(nodes.length).fill(-1);
nodes.forEach((n, idx) => {
  (n.children || []).forEach((c) => {
    parentIdx[c] = idx;
  });
});

function getWorldMat(idx) {
  if (worldMats[idx]) return worldMats[idx];
  const n = nodes[idx];
  const local = n.matrix ? n.matrix : mat4FromTRS(n.translation, n.rotation, n.scale);
  const p = parentIdx[idx];
  worldMats[idx] = p >= 0 ? mat4Mul(getWorldMat(p), local) : local;
  return worldMats[idx];
}

function getWorldPos(idx) {
  const m = getWorldMat(idx);
  return [m[12], m[13], m[14]];
}

const findNode = (re) => nodes.findIndex((n) => n.name && re.test(n.name));
const headIdx = findNode(/head$/i) >= 0 ? findNode(/head$/i) : findNode(/head/i);
const pelvisIdx = findNode(/pelvis|hips/i);
const eyeIdx = findNode(/eye(?!blink|lid)/i);
const noseIdx = findNode(/nose/i);
const lUpperArmIdx = findNode(/l.?upperarm|left.?arm/i);
const lForearmIdx = findNode(/l.?forearm|left.?forearm/i);

console.log("\nHierarchy / Pose Checks:");
if (headIdx >= 0) {
  const headPos = getWorldPos(headIdx);
  console.log(`  Head bone (${nodes[headIdx].name}) world pos:`, headPos.map((v) => Number(v.toFixed(4))));
  if (pelvisIdx >= 0) {
    const pelvisPos = getWorldPos(pelvisIdx);
    console.log(`  Upright (head Y > pelvis Y): ${headPos[1] > pelvisPos[1]} (headY=${headPos[1].toFixed(3)}, pelvisY=${pelvisPos[1].toFixed(3)})`);
  }
  const frontIdx = noseIdx >= 0 ? noseIdx : eyeIdx;
  if (frontIdx >= 0) {
    const frontPos = getWorldPos(frontIdx);
    const dz = frontPos[2] - headPos[2];
    console.log(`  Facing (${nodes[frontIdx].name} dz=${dz.toFixed(4)}): ${dz >= 0 ? "+Z" : "-Z"}`);
  }
}
if (lUpperArmIdx >= 0 && lForearmIdx >= 0) {
  const u = getWorldPos(lUpperArmIdx);
  const f = getWorldPos(lForearmIdx);
  const dx = Math.abs(f[0] - u[0]);
  const dy = f[1] - u[1];
  const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
  console.log(`  Arms pose (upper->forearm angle=${angleDeg.toFixed(1)} deg): ${angleDeg < -15 ? "A-pose" : "T-pose"}`);
}
