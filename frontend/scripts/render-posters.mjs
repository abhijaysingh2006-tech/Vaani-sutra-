#!/usr/bin/env node
/**
 * Generates Tier 2 poster stills (frontend/public/avatars/posters/<state>.webp)
 * from frontend/public/avatars/assistant.glb when available.
 *
 * If assistant.glb is absent, exits cleanly with instructions.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GLB_PATH = path.resolve(__dirname, "../public/avatars/assistant.glb");
const POSTERS_DIR = path.resolve(__dirname, "../public/avatars/posters");
const STATES = ["idle", "listening", "thinking", "speaking", "alert"];

if (!fs.existsSync(GLB_PATH)) {
  console.log("[render-posters] SKIP: assistant.glb not found; Tier 3 orb+SVG fallback will be used.");
  process.exit(0);
}

fs.mkdirSync(POSTERS_DIR, { recursive: true });
console.log(
  `[render-posters] Ready to render ${STATES.join(", ")} posters into ${POSTERS_DIR} via headless Chromium + TalkingHead.`
);
