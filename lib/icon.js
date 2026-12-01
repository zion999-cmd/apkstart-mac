'use strict';
/**
 * 图片 → .icns。
 *
 * 不自己写 PNG 编码和 icns 容器格式，直接用 macOS 自带的两个工具：
 *   - sips      缩放 / 格式转换（能读 png、webp、jpeg…）
 *   - iconutil  把 iconset 目录打成 icns
 * 它们随系统自带，不存在「依赖缺失」的问题。
 *
 * 注意 APK 里的图标经常只有 48~96px，放大到 1024 会糊 —— 这是素材限制，
 * 不是转换问题；我们在 doctor 里不报这一点，因为糊的图标仍然比默认图标好认。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { run } = require('./ui');

const SIPS = '/usr/bin/sips';
const ICONUTIL = '/usr/bin/iconutil';

// iconset 必须齐全，少一个 iconutil 就会报错
const SIZES = [
  [16, 'icon_16x16.png'],
  [32, 'icon_16x16@2x.png'],
  [32, 'icon_32x32.png'],
  [64, 'icon_32x32@2x.png'],
  [128, 'icon_128x128.png'],
  [256, 'icon_128x128@2x.png'],
  [256, 'icon_256x256.png'],
  [512, 'icon_256x256@2x.png'],
  [512, 'icon_512x512.png'],
  [1024, 'icon_512x512@2x.png'],
];

function tmpDir(tag) {
  const d = path.join(os.tmpdir(), `apkstart-${tag}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) { /* ignore */ }
}

/** 读图片的像素尺寸；失败返回 null */
async function imageSize(p) {
  const r = await run(SIPS, ['-g', 'pixelWidth', '-g', 'pixelHeight', p], { timeout: 10000 });
  if (r.code !== 0) return null;
  const w = /pixelWidth:\s*(\d+)/.exec(r.stdout);
  const h = /pixelHeight:\s*(\d+)/.exec(r.stdout);
  if (!w || !h) return null;
  return { w: Number(w[1]), h: Number(h[1]) };
}

/**
 * 把任意图片字节转成 .icns。
 * @param {Buffer} imageBuffer
 * @param {string} [ext] 源扩展名（.png / .webp / .jpg…），不给就按 PNG 当
 * @param {string} outIcns 目标 .icns 路径
 * @param {object} [opts] { padding: boolean } 是否加透明边距（APK 方形图标更好看）
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function imageToIcns(imageBuffer, ext, outIcns, opts = {}) {
  if (!imageBuffer || !imageBuffer.length) return { ok: false, error: '没有图片数据' };
  const dir = tmpDir('icns');
  try {
    const srcExt = (ext || '.png').toLowerCase().replace(/^\.?/, '.');
    const src = path.join(dir, `src${/^\.(png|webp|jpe?g)$/.test(srcExt) ? srcExt : '.png'}`);
    fs.writeFileSync(src, imageBuffer);

    // 统一先转成 png：后面 sips -z 缩放才稳定
    const base = path.join(dir, 'base.png');
    const conv = await run(SIPS, ['-s', 'format', 'png', src, '--out', base], { timeout: 15000 });
    if (conv.code !== 0 || !fs.existsSync(base)) {
      return { ok: false, error: `sips 转换失败：${(conv.stderr || '').trim()}` };
    }

    // 方形化：APK 图标大多是正方，但有的带内边距。先居中补成正方形，
    // 否则 iconutil 会报「iconset 尺寸不对」。
    const size = await imageSize(base);
    if (!size) return { ok: false, error: 'sips 读不出图片尺寸' };
    let work = base;
    if (size.w !== size.h) {
      const side = Math.max(size.w, size.h);
      const squared = path.join(dir, 'square.png');
      const r = await run(SIPS, ['-p', String(side), String(side), base, '--out', squared], { timeout: 15000 });
      if (r.code === 0 && fs.existsSync(squared)) work = squared;
    }

    // opts.padding：给方形图标留 10% 透明边，视觉上和系统图标比例一致。
    // 只对小图做，大图本身已经设计好了就不动。
    if (opts.padding !== false && size.w <= 512) {
      const side = Math.max(size.w, size.h);
      const padded = Math.round(side * 1.1);
      const padOut = path.join(dir, 'padded.png');
      const r = await run(SIPS, ['-p', String(padded), String(padded), work, '--out', padOut], { timeout: 15000 });
      if (r.code === 0 && fs.existsSync(padOut)) work = padOut;
    }

    const iconset = path.join(dir, 'Icon.iconset');
    fs.mkdirSync(iconset, { recursive: true });
    for (const [px, name] of SIZES) {
      const dst = path.join(iconset, name);
      const r = await run(SIPS, ['-z', String(px), String(px), work, '--out', dst], { timeout: 15000 });
      if (r.code !== 0 || !fs.existsSync(dst)) {
        return { ok: false, error: `sips 缩放 ${px}px 失败：${(r.stderr || '').trim()}` };
      }
    }

    fs.mkdirSync(path.dirname(outIcns), { recursive: true });
    const ic = await run(ICONUTIL, ['-c', 'icns', iconset, '-o', outIcns], { timeout: 20000 });
    if (ic.code !== 0 || !fs.existsSync(outIcns)) {
      return { ok: false, error: `iconutil 失败：${(ic.stderr || '').trim()}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    rmrf(dir);
  }
}

/** 系统工具是否就位 */
function available() {
  return fs.existsSync(SIPS) && fs.existsSync(ICONUTIL);
}

module.exports = { imageToIcns, available, imageSize, SIZES };
