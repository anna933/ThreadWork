// Рисует build/icon.png (512×512): тёмный скруглённый квадрат и три цветные «нити».
// Без зависимостей: пиксели считаются вручную, PNG собирается через zlib.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const S = 512;
const px = Buffer.alloc(S * S * 4);

const bg = [34, 38, 46];
const threads = [
  { color: [122, 167, 240], cy: 0.33, phase: 0.0 },  // Jira — синий
  { color: [180, 156, 242], cy: 0.50, phase: 0.7 },  // GitLab — фиолетовый
  { color: [124, 196, 127], cy: 0.67, phase: 1.4 },  // Claude — зелёный
];
const amp = 0.045 * S;
const freq = (2 * Math.PI) / (S * 0.62);
const half = 0.032 * S; // полутолщина нити
const radius = 0.22 * S;
const margin = 0.04 * S;

function insideRounded(x, y) {
  const lo = margin, hi = S - margin;
  const cx = Math.min(Math.max(x, lo + radius), hi - radius);
  const cy = Math.min(Math.max(y, lo + radius), hi - radius);
  const d = Math.hypot(x - cx, y - cy);
  return Math.max(0, Math.min(1, radius - d + 0.5)); // покрытие с антиалиасингом
}

function threadCoverage(t, x, y) {
  const x0 = margin + 0.14 * S, x1 = S - margin - 0.14 * S;
  const cx = Math.min(Math.max(x, x0), x1);
  const fy = t.cy * S + amp * Math.sin(cx * freq + t.phase);
  const slope = amp * freq * Math.cos(cx * freq + t.phase);
  const dy = (y - fy) / Math.sqrt(1 + slope * slope);
  const dx = x - cx; // скруглённые концы
  const d = Math.hypot(dx, dy);
  return Math.max(0, Math.min(1, half - d + 0.5));
}

for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const a = insideRounded(x + 0.5, y + 0.5);
    let c = [...bg];
    for (const t of threads) {
      const k = threadCoverage(t, x + 0.5, y + 0.5);
      if (k > 0) c = c.map((v, i) => v * (1 - k) + t.color[i] * k);
    }
    const o = (y * S + x) * 4;
    px[o] = Math.round(c[0]); px[o + 1] = Math.round(c[1]); px[o + 2] = Math.round(c[2]); px[o + 3] = Math.round(a * 255);
  }
}

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4);
ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
const raw = Buffer.alloc((S * 4 + 1) * S);
for (let y = 0; y < S; y++) { raw[y * (S * 4 + 1)] = 0; px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4); }
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
]);
const out = path.join(__dirname, '..', 'build', 'icon.png');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, png);
console.log('icon:', out, png.length, 'bytes');
