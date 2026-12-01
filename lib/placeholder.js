'use strict';
/**
 * 占位图标：APK 里没有可用图片时，给启动器画一个「首字母磁贴」。
 *
 * 为什么需要：相当一部分 APK 根本不带图标（只在清单里声明 label，
 * icon 交给系统默认）—— 比如本机的 free-sms-api 那个 debug 包，res/ 下
 * 一张图都没有。这种应用如果直接用系统通用图标，十几二十个 .app 摆在
 * Finder 里全长得一样，等于没有图标。
 *
 * 怎么画：不引入字体文件、不写文字渲染器，而是
 *   SVG（带圆角矩形 + 渐变 + <text>） → qlmanage -t 渲染成 PNG → 交给 icon.js 转 icns。
 * qlmanage 是 macOS 自带的 QuickLook 命令行，渲染 SVG 的排版用的是系统字体，
 * 中英文都正常；离心目中的「找个位图字体手拼字母」差了整整一个复杂度级别。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { run } = require('./ui');

const QLMANAGE = '/usr/bin/qlmanage';
const SIZE = 512;

function available() {
  return fs.existsSync(QLMANAGE);
}

/** FNV-1a：把包名散成一个稳定的数，保证同一个应用每次颜色一样 */
function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** HSL → #rrggbb */
function hslHex(h, s, l) {
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const to2 = (v) => Math.round(v * 255).toString(16).padStart(2, '0');
  return `#${to2(f(0))}${to2(f(8))}${to2(f(4))}`;
}

/** 从包名散列出两个渐变端点，避开太浅/太暗的颜色 */
function palette(pkg) {
  const h = hash(pkg);
  const hue = h % 360;
  return {
    from: hslHex(hue, 0.72, 0.55),
    to: hslHex((hue + 38) % 360, 0.68, 0.42),
  };
}

/**
 * 取一个能当「字母」用的字符：
 * 中文取第一个汉字，英文取首字母（跳过空格和标点）。
 */
function firstGlyph(label, pkg) {
  const chars = Array.from(String(label || '').trim());
  const letters = chars.filter((c) => /[\p{L}\p{N}]/u.test(c));
  if (letters.length) return letters[0].toUpperCase === undefined ? letters[0] : (letters[0].length === 1 ? letters[0].toUpperCase() : letters[0]);
  const seg = String(pkg || 'A').split('.').filter(Boolean).pop() || 'A';
  return seg[0].toUpperCase();
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function svgFor(glyph, pkg) {
  const p = palette(pkg);
  // 圆的半径按 iOS/macOS 的图标圆角比例来（约 22%）
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${p.from}"/>
      <stop offset="1" stop-color="${p.to}"/>
    </linearGradient>
  </defs>
  <rect width="${SIZE}" height="${SIZE}" rx="${Math.round(SIZE * 0.22)}" ry="${Math.round(SIZE * 0.22)}" fill="url(#g)"/>
  <text x="50%" y="50%" font-family="-apple-system, Helvetica Neue, PingFang SC" font-size="${Math.round(SIZE * 0.46)}"
        font-weight="600" fill="#ffffff" text-anchor="middle" dominant-baseline="central">${xmlEscape(glyph)}</text>
</svg>
`;
}

/**
 * 渲染一张占位图标 PNG。
 * @param {{label: string, pkg: string, outPath: string}} o
 * @returns {Promise<{ok: boolean, path?: string, error?: string}>}
 */
async function render(o) {
  if (!available()) return { ok: false, error: '没有 qlmanage' };
  const dir = path.join(os.tmpdir(), `apkstart-ph-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const svgPath = path.join(dir, 'icon.svg');
    fs.writeFileSync(svgPath, svgFor(firstGlyph(o.label, o.pkg), o.pkg), 'utf8');

    const r = await run(QLMANAGE, ['-t', '-s', String(SIZE), '-o', dir, svgPath], { timeout: 30000 });
    // qlmanage 的退出码不可靠（有时成功也返回非 0），以产物是否存在为准
    const produced = path.join(dir, 'icon.svg.png');
    if (!fs.existsSync(produced)) {
      return { ok: false, error: `qlmanage 没产出图片${r.stderr ? `：${r.stderr.trim().split('\n')[0]}` : ''}` };
    }
    fs.mkdirSync(path.dirname(o.outPath), { recursive: true });
    fs.copyFileSync(produced, o.outPath);
    return { ok: true, path: o.outPath };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

module.exports = { render, available, firstGlyph, palette, svgFor, hash };
