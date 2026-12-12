/**
 * Generate the MediMart application icons without external tooling.
 *
 * A tiny PNG encoder writes the same mark that `apps/web/public/favicon.svg` and the Android
 * adaptive icon use, so the desktop window, taskbar, installer and phone launcher all show one
 * identity. Rerun with `node scripts/generate-icons.mjs`.
 *
 * The colours below are the approved MEDIMART palette. `assets/logo.png` (the full lockup used by
 * the desktop splash) is rendered from assets/branding/medimart-bello360.svg and is not touched
 * here; only the square icon set is generated.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const crcTable = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
function png(size, pixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  let offset = 0;
  for (let y = 0; y < size; y++) {
    raw[offset++] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x, y, size);
      raw[offset++] = r;
      raw[offset++] = g;
      raw[offset++] = b;
      raw[offset++] = a;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * The approved mark: rounded square in brand blue, white medical cross with the gold swoosh the
 * cart lockup uses, and a quiet green corner accent. One drawing, all sizes.
 */
const NAVY = [11, 52, 123];
const BLUE = [22, 117, 209];
const GREEN = [17, 132, 71];
const GOLD = [245, 201, 74];
const WHITE = [255, 255, 255];

function blend(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function pixel(x, y, size) {
  const u = (x + 0.5) / size;
  const v = (y + 0.5) / size;
  const radius = 0.22;
  const inside = (() => {
    if (u < radius && v < radius) return (u - radius) ** 2 + (v - radius) ** 2 <= radius ** 2;
    if (u > 1 - radius && v < radius)
      return (u - (1 - radius)) ** 2 + (v - radius) ** 2 <= radius ** 2;
    if (u < radius && v > 1 - radius)
      return (u - radius) ** 2 + (v - (1 - radius)) ** 2 <= radius ** 2;
    if (u > 1 - radius && v > 1 - radius)
      return (u - (1 - radius)) ** 2 + (v - (1 - radius)) ** 2 <= radius ** 2;
    return true;
  })();
  if (!inside) return [0, 0, 0, 0];

  // Background: navy in the top-left corner, brand blue over the rest of the field.
  const field = blend(NAVY, BLUE, Math.min(1, (u + v) / 1.5));

  // Gold swoosh: the cart handle's arc, drawn as a thick quadratic band across the top.
  const swoosh = Math.abs(v - (0.2 + 0.28 * (u - 0.12) ** 2)) < 0.045 && u > 0.1 && u < 0.92;
  if (swoosh) return [...GOLD, 255];

  // White medical cross, optically centred.
  const crossH = u > 0.24 && u < 0.76 && v > 0.4 && v < 0.6;
  const crossV = u > 0.4 && u < 0.6 && v > 0.24 && v < 0.76;
  if (crossH || crossV) return [...WHITE, 255];

  // Green accent bar at the foot of the square, echoing the lockup's underline.
  if (v > 0.84 && v < 0.875 && u > 0.32 && u < 0.68) return [...GREEN, 255];

  return [...field, 255];
}

// apps/desktop/assets is committed (not a `build/` folder, which is git-ignored).
// `logo.png` (the full lockup used by the desktop splash) and `icon.svg` are rendered from the
// approved brand artwork and are intentionally not regenerated here.
mkdirSync(join('apps/desktop/assets'), { recursive: true });
for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
  writeFileSync(join('apps/desktop/assets', `icon-${size}.png`), png(size, pixel));
}
writeFileSync(join('apps/desktop/assets', 'icon.png'), png(256, pixel));
console.log('wrote 9 icons to apps/desktop/assets');
