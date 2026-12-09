/**
 * Purpose: Deterministically generate MBot app icons and macOS monochrome tray template icon.
 * Context: Produces PNG sizes, macOS icon.icns via iconutil, and 44x44 tray-icon.png under src-tauri/icons/.
 * Usage: Run `npm --prefix packages/desktop run icons` (Node >= 22.18 ESM).
 * Prerequisites: macOS `/usr/bin/iconutil` for `.icns` bundling; zero external npm image dependencies.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ICONS_DIR = path.resolve(SCRIPT_DIR, '../src-tauri/icons');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, makePngChunk('IHDR', ihdr), makePngChunk('IDAT', idat), makePngChunk('IEND', Buffer.alloc(0))]);
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  const t = lenSq === 0 ? 0 : clamp01(((px - ax) * vx + (py - ay) * vy) / lenSq);
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return Math.hypot(dx, dy);
}

function roundedBoxSdf(x, y, halfSize, radius) {
  const qx = Math.abs(x) - (halfSize - radius);
  const qy = Math.abs(y) - (halfSize - radius);
  const outDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inDist = Math.min(Math.max(qx, qy), 0);
  return outDist + inDist - radius;
}

function emblemCoverage(nx, ny, halfStroke) {
  const d1 = distToSegment(nx, ny, -0.25, 0.23, -0.25, -0.23);
  const d2 = distToSegment(nx, ny, -0.25, -0.23, 0.0, 0.08);
  const d3 = distToSegment(nx, ny, 0.0, 0.08, 0.25, -0.23);
  const d4 = distToSegment(nx, ny, 0.25, -0.23, 0.25, 0.23);
  return Math.min(d1, d2, d3, d4) - halfStroke;
}

function renderAppIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const pxScale = 1.0 / size;
  const aa = Math.max(1.2 * pxScale, 0.004);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const nx = (x + 0.5) / size - 0.5;
      const ny = (y + 0.5) / size - 0.5;
      const boxAlpha = clamp01(0.5 - roundedBoxSdf(nx, ny, 0.44, 0.11) / aa);
      const letterAlpha = clamp01(0.5 - emblemCoverage(nx, ny, 0.056) / aa);
      const idx = (y * size + x) * 4;
      const bgR = 0x18 + Math.round((0x24 - 0x18) * (0.5 - ny));
      rgba[idx] = Math.round(bgR + (248 - bgR) * letterAlpha);
      rgba[idx + 1] = Math.round(bgR + (248 - bgR) * letterAlpha);
      rgba[idx + 2] = Math.round(bgR + (250 - bgR) * letterAlpha);
      rgba[idx + 3] = Math.round(boxAlpha * 255);
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

function renderTrayIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = Math.max(1.4 / size, 0.02);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const nx = (x + 0.5) / size - 0.5;
      const ny = (y + 0.5) / size - 0.5;
      const outerAlpha = clamp01(0.5 - roundedBoxSdf(nx, ny, 0.42, 0.11) / aa);
      const innerAlpha = clamp01(0.5 - roundedBoxSdf(nx, ny, 0.34, 0.07) / aa);
      const borderAlpha = clamp01(outerAlpha - innerAlpha);
      const letterAlpha = clamp01(0.5 - emblemCoverage(nx * 1.15, ny * 1.15, 0.062) / aa);
      const idx = (y * size + x) * 4;
      rgba[idx] = 0;
      rgba[idx + 1] = 0;
      rgba[idx + 2] = 0;
      rgba[idx + 3] = Math.round(Math.max(borderAlpha, letterAlpha) * 255);
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

function buildIcns(iconsDir) {
  const iconsetDir = path.join(iconsDir, 'mbot.iconset');
  const outIcns = path.join(iconsDir, 'icon.icns');
  fs.rmSync(iconsetDir, { recursive: true, force: true });
  fs.mkdirSync(iconsetDir, { recursive: true });
  const specs = [
    ['icon_16x16.png', 16],
    ['icon_16x16@2x.png', 32],
    ['icon_32x32.png', 32],
    ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128],
    ['icon_128x128@2x.png', 256],
    ['icon_256x256.png', 256],
    ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512],
    ['icon_512x512@2x.png', 1024],
  ];
  try {
    for (const [name, size] of specs) {
      fs.writeFileSync(path.join(iconsetDir, name), renderAppIcon(size));
    }
    try {
      execFileSync('/usr/bin/iconutil', ['-c', 'icns', iconsetDir, '-o', outIcns], { stdio: 'pipe' });
    } catch {
      execFileSync('/usr/bin/sips', ['-s', 'format', 'icns', path.join(iconsDir, 'icon.png'), '--out', outIcns], { stdio: 'pipe' });
    }
  } finally {
    fs.rmSync(iconsetDir, { recursive: true, force: true });
  }
}

function main() {
  fs.mkdirSync(ICONS_DIR, { recursive: true });
  fs.writeFileSync(path.join(ICONS_DIR, '32x32.png'), renderAppIcon(32));
  fs.writeFileSync(path.join(ICONS_DIR, '128x128.png'), renderAppIcon(128));
  fs.writeFileSync(path.join(ICONS_DIR, '128x128@2x.png'), renderAppIcon(256));
  fs.writeFileSync(path.join(ICONS_DIR, 'icon.png'), renderAppIcon(512));
  fs.writeFileSync(path.join(ICONS_DIR, 'tray-icon.png'), renderTrayIcon(44));
  buildIcns(ICONS_DIR);
}

main();
