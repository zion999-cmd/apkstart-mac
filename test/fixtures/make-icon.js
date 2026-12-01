'use strict';
/**
 * 生成一张测试用的 512x512 PNG 图标（零依赖，自己写 PNG 编码）。
 *
 * 为什么不用 sips / 现成图片：夹具要能在任何机器上重建，
 * 不能依赖某张随仓库分发的二进制图，也不想引入图像库。
 * PNG 编码本身只有 IHDR + IDAT + IEND 三个 chunk，几十行就够。
 */

const zlib = require('zlib');
const fs = require('fs');

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // color type: RGBA
  ihdr[10] = 0;  // deflate
  ihdr[11] = 0;  // filter
  ihdr[12] = 0;  // no interlace

  // 每行前面加一个 filter 字节（0 = None）
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

/** 画一张「渐变底 + 白色三角」的图标，肉眼可辨、体积很小 */
function draw(size) {
  const buf = Buffer.alloc(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  const r = size * 0.28;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const i = (y * size + x) * 4;
      // 左上到右下的渐变
      const t = (x + y) / (2 * size);
      const rad = (x - cx) / size;
      const g = (y - cy) / size;
      buf[i] = Math.round(79 + rad * 60 + t * 20);
      buf[i + 1] = Math.round(124 - t * 60);
      buf[i + 2] = Math.round(255 - t * 40);
      buf[i + 3] = 255;

      // 白色播放三角
      const dx = x - cx;
      const dy = y - cy;
      const inside = dx > -r * 0.65 && dx < r * 1.1
        && Math.abs(dy) < (r * 1.0) * (1 - (dx + r * 0.65) / (r * 1.75));
      if (inside) {
        buf[i] = 255;
        buf[i + 1] = 255;
        buf[i + 2] = 255;
      }
    }
  }
  return buf;
}

if (require.main === module) {
  const size = Number(process.argv[2] || 512);
  const out = process.argv[3];
  const png = encodePng(size, size, draw(size));
  if (out) fs.writeFileSync(out, png);
  else process.stdout.write(png);
}

module.exports = { encodePng, draw };
