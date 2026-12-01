'use strict';
/**
 * 从 APK 里离线提取「装之前就需要知道的东西」。
 *
 * 两条路径：
 *   1. aapt2 dump badging（有 build-tools 时）—— 能正确解出多语言 label 与
 *      各密度图标路径（也就是说 label 是资源引用时也能拿到真名）。
 *   2. 纯 JS 的 axml 解析 —— 不依赖任何外部二进制，永远可用；
 *      label 是资源引用时退回「application@label 的字面值 → 包名末段」。
 *
 * 屏幕方向只有 axml 能给（badging 不输出它），所以这条始终走 1 号路径。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const axml = require('./axml');
const { Zip } = require('./zip');
const sdk = require('./sdk');
const { run } = require('./ui');

const MANIFEST = 'AndroidManifest.xml';

/* ------------------------------------------------------------------ *
 * 1) aapt2 dump badging
 * ------------------------------------------------------------------ */

function parseBadging(text) {
  const r = {
    pkg: '', versionCode: '', versionName: '',
    label: '', icon: '', icons: {}, launchableActivity: '',
    sdkVersion: '', targetSdkVersion: '',
    usesPermissions: [],
  };
  for (const line of text.split('\n')) {
    const t = line.trim();
    let m;
    if ((m = /^package:\s+name='([^']*)'(.*)$/.exec(t))) {
      r.pkg = m[1];
      const vc = /versionCode='([^']*)'/.exec(m[2]);
      const vn = /versionName='([^']*)'/.exec(m[2]);
      if (vc) r.versionCode = vc[1];
      if (vn) r.versionName = vn[1];
    } else if ((m = /^application-label:\s*'(.*)'$/.exec(t))) {
      if (!r.label) r.label = m[1];
    } else if ((m = /^application-label-([\w-]+):\s*'(.*)'$/.exec(t))) {
      // 多语言 label：只当作补充信息，主 label 仍然是 application-label
      if (!r.labelAlt) r.labelAlt = [];
      r.labelAlt.push({ locale: m[1], value: m[2] });
    } else if ((m = /^application-icon-(\d+):\s*'(.*)'$/.exec(t))) {
      r.icons[Number(m[1])] = m[2];
      // 密度越高越好：badging 会列出 160/240/320/480/640 等
      if (!r.icon || Number(m[1]) >= (r._iconDens || 0)) {
        r._iconDens = Number(m[1]);
        r.icon = m[2];
      }
    } else if ((m = /^application-icon:\s*'(.*)'$/.exec(t))) {
      if (!r.icon) r.icon = m[1];
    } else if ((m = /^launchable-activity:\s+name='([^']*)'/.exec(t))) {
      r.launchableActivity = m[1];
    } else if ((m = /^sdkVersion:\s*'([^']*)'/.exec(t))) {
      r.sdkVersion = m[1];
    } else if ((m = /^targetSdkVersion:\s*'([^']*)'/.exec(t))) {
      r.targetSdkVersion = m[1];
    } else if ((m = /^uses-permission:\s+name='([^']*)'/.exec(t))) {
      r.usesPermissions.push(m[1]);
    }
  }
  delete r._iconDens;
  return r;
}

async function badging(apkPath) {
  const aapt2 = sdk.sdk().aapt2;
  if (!aapt2) return null;
  const r = await run(aapt2, ['dump', 'badging', apkPath], { timeout: 30000 });
  if (r.code !== 0) return null;
  return parseBadging(r.stdout);
}

/* ------------------------------------------------------------------ *
 * 2) 纯 JS AXML 路径
 * ------------------------------------------------------------------ */

const LAUNCHER_ACTION = 'android.intent.action.MAIN';
const LAUNCHER_CATEGORY = 'android.intent.category.LAUNCHER';

/** 把一个 activity 节点上的 intent-filter 翻成 { main, launcher } */
function intentFlags(activity) {
  let main = false;
  let launcher = false;
  for (const f of axml.findAll(activity, 'intent-filter')) {
    for (const a of axml.findAll(f, 'action')) {
      if (String(axml.attr(a, 'name') || '') === LAUNCHER_ACTION) main = true;
    }
    for (const c of axml.findAll(f, 'category')) {
      const v = String(axml.attr(c, 'name') || '');
      if (v === LAUNCHER_CATEGORY) launcher = true;
    }
  }
  return { main, launcher };
}

/** activity 的完整类名：清单里常见 .Main / Main / com.foo.Main 三种写法 */
function fullClassName(pkg, name) {
  const s = String(name || '');
  if (!s) return '';
  if (s.startsWith('.')) return pkg + s;
  if (!s.includes('.')) return `${pkg}.${s}`;
  return s;
}

/**
 * 从清单里挑启动 Activity，并算出这个应用天然的方向。
 *
 * 方向不是看第一个 activity：一个 APK 里可能有十几个 activity，
 * 真正决定「用户第一眼看到什么形状」的是 launcher 入口。
 * 所以只对 launcher 计权；没有 launcher 方向时再看 application 级。
 */
function inspectManifest(buf) {
  const root = axml.parse(buf);
  const r = {
    pkg: '', versionCode: '', versionName: '',
    label: '', labelRef: 0, icon: '', iconRef: 0,
    activity: '', activityShort: '',
    orientation: 'unspecified',
    activities: [],
  };

  r.pkg = String(axml.attr(root, 'package') || '');
  const vc = axml.attr(root, 'versionCode');
  const vn = axml.attr(root, 'versionName');
  if (vc !== undefined) r.versionCode = String(vc);
  if (vn !== undefined) r.versionName = String(vn);

  const app = axml.find(root, 'application');
  if (app) {
    const lb = axml.attr(app, 'label');
    if (typeof lb === 'string') r.label = lb;
    else if (lb && typeof lb === 'object' && lb.ref) r.labelRef = lb.ref;
    const ic = axml.attr(app, 'icon');
    if (typeof ic === 'string') r.icon = ic;
    else if (ic && typeof ic === 'object' && ic.ref) r.iconRef = ic.ref;
    const appOrient = axml.attr(app, 'screenOrientation');
    if (typeof appOrient === 'number') r.orientation = ORIENTATION_NAME(appOrient);
  }

  // activity 与 activity-alias 都可能是 launcher 入口
  const nodes = [...axml.findAll(root, 'activity'), ...axml.findAll(root, 'activity-alias')];
  let best = null;
  for (const node of nodes) {
    const name = String(axml.attr(node, 'name') || axml.attr(node, 'targetActivity') || '');
    const f = intentFlags(node);
    const orient = axml.attr(node, 'screenOrientation');
    const rec = {
      name: fullClassName(r.pkg, name),
      main: f.main,
      launcher: f.launcher,
      orientation: typeof orient === 'number' ? ORIENTATION_NAME(orient) : 'unspecified',
      targetActivity: String(axml.attr(node, 'targetActivity') || ''),
    };
    r.activities.push(rec);
    if (f.launcher && f.main && !best) best = rec;
  }

  if (best) {
    // activity-alias 的 name 是别名，真正的启动 component 要用 targetActivity
    const target = best.targetActivity
      ? fullClassName(r.pkg, best.targetActivity)
      : best.name;
    r.activity = target;
    r.activityShort = best.name;
    if (best.orientation !== 'unspecified') {
      r.orientation = best.orientation;
    }
  } else {
    // 没有 LAUNCHER 入口：退化到「有方向声明的第一个 activity」
    const withOrient = r.activities.find((a) => a.orientation !== 'unspecified');
    if (withOrient) r.orientation = withOrient.orientation;
  }

  return r;
}

function ORIENTATION_NAME(v) {
  // 统一走 axml 的枚举表：这里曾经直接查数组，把 landscape(=0) 读成 undefined
  return axml.orientationName(v);
}

/* ------------------------------------------------------------------ *
 * 图标：从 zip 里挑最合适的那张
 * ------------------------------------------------------------------ */

const IMAGE_EXT = /\.(png|webp|jpg|jpeg)$/i;

/** res/mipmap-xxxhdpi-v4/ic_launcher.png → { base:'ic_launcher', stem:'mipmap-xxxhdpi-v4' } */
function splitResPath(p) {
  const m = /^res\/([^/]+)\/([^/.]+)/.exec(p || '');
  if (!m) return null;
  return { dir: m[1], base: m[2] };
}

/** 从目录名推断密度权重（xxxhdpi 最高） */
function densityRank(dir) {
  const ranks = {
    'mipmap-xxxhdpi': 6, 'drawable-xxxhdpi': 6,
    'mipmap-xxhdpi': 5, 'drawable-xxhdpi': 5,
    'mipmap-xhdpi': 4, 'drawable-xhdpi': 4,
    'mipmap-hdpi': 3, 'drawable-hdpi': 3,
    'mipmap-mdpi': 2, 'drawable-mdpi': 2,
    'mipmap-ldpi': 1, 'drawable-ldpi': 1,
  };
  const base = String(dir || '').split('-').slice(0, -1).join('-');
  for (const [k, v] of Object.entries(ranks)) {
    if (dir === k || dir.startsWith(`${k}-`)) return v;
  }
  return base ? 1 : 1;
}

/**
 * 挑图标。
 *
 * 三个坑：
 *  - 新 APK 常用 webp，不是 png；
 *  - adaptive icon（anydpi-v26 下的 XML）本身不是图片，得回退到同名的
 *    传统 PNG/WebP（这也是系统在旧设备上的做法）；
 *  - 有些 APK 的 ic_launcher 名字各不相同（Icon、app_icon…）。
 *
 * @returns {Buffer|null} 图片字节
 */
function pickIcon(zip, meta) {
  // 一次性把条目建成索引：APK 动辄上万个条目，逐个 zip.list() 会退化成 O(n²)
  const all = zip.list();
  const fileOf = new Map(all.map((e) => [e.name, e]));
  const files = all.map((e) => e.name).filter((n) => n.startsWith('res/') && IMAGE_EXT.test(n));

  const byBase = (base, dirHint) => {
    let best = null;
    for (const f of files) {
      const sp = splitResPath(f);
      if (!sp || sp.base !== base) continue;
      // 优先 mipmap，其次 drawable
      const kindRank = sp.dir.startsWith('mipmap') ? 2 : 1;
      const dens = dirHint && sp.dir.includes(dirHint) ? 3 : 0;
      const score = kindRank * 10 + dens * 10 + densityRank(sp.dir);
      if (!best || score > best.score) best = { file: f, score };
    }
    return best ? best.file : null;
  };

  // 1) aapt2 给的路径最可信；但如果是 XML（adaptive），换成同名图片
  let target = null;
  if (meta.icon && IMAGE_EXT.test(`x${meta.icon}`)) {
    if (zip.has(meta.icon)) target = meta.icon;
    else {
      const sp = splitResPath(meta.icon);
      if (sp) target = byBase(sp.base);
    }
  } else if (meta.icon && /\.xml$/i.test(meta.icon)) {
    const sp = splitResPath(meta.icon);
    if (sp) target = byBase(sp.base);
  }

  // 2) 按常见名字猜
  if (!target) {
    for (const guess of ['ic_launcher', 'ic_launcher_foreground', 'app_icon', 'icon', 'logo']) {
      target = byBase(guess);
      if (target) break;
    }
  }

  // 3) 最后：所有 res 图片里最大那张
  if (!target) {
    let biggest = null;
    for (const f of files) {
      const e = fileOf.get(f);
      const size = e ? e.size : 0;
      if (!biggest || size > biggest.size) biggest = { file: f, size };
    }
    target = biggest ? biggest.file : null;
  }

  if (!target) return null;
  try {
    return zip.read(target);
  } catch (_) {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * 对外入口
 * ------------------------------------------------------------------ */

/**
 * 分析一个 APK。
 * @param {string} apkPath
 * @param {{aapt2?: boolean}} [opts]
 * @returns {Promise<object>} { pkg, label, activity, orientation, iconBuffer, ... }
 */
async function analyze(apkPath, opts = {}) {
  if (!fs.existsSync(apkPath)) throw new Error(`APK 不存在：${apkPath}`);
  const stat = fs.statSync(apkPath);

  const zip = new Zip(apkPath);
  // 注意：这里不能提前 close —— 后面还要从同一个 zip 里读图标
  if (!zip.has(MANIFEST)) {
    zip.close();
    throw new Error('这个文件里没有 AndroidManifest.xml，可能不是 APK');
  }
  const manifestBuf = zip.read(MANIFEST);

  let fromJs = null;
  try {
    fromJs = inspectManifest(manifestBuf);
  } catch (e) {
    fromJs = null;
    if (!opts.quiet) {
      // 不致命：aapt2 路径可能还能给出结论
    }
  }

  let fromAapt2 = null;
  if (opts.aapt2 !== false) {
    fromAapt2 = await badging(apkPath).catch(() => null);
  }

  const pkg = (fromJs && fromJs.pkg) || (fromAapt2 && fromAapt2.pkg) || '';
  if (!pkg) {
    zip.close();
    throw new Error('解析不出包名（清单可能是文本格式且没有 aapt2 可用）');
  }

  // label 优先级：aapt2 的 application-label（已解资源）> 清单里的字面值 > 包名末段
  let label = (fromAapt2 && fromAapt2.label) || (fromJs && fromJs.label) || '';
  if (!label.trim()) {
    const seg = pkg.split('.').filter(Boolean).pop() || pkg;
    label = seg.replace(/[_-]+/g, ' ').replace(/\b[a-z]/g, (m) => m.toUpperCase());
  }

  // 启动 Activity：两者都可能给，aapt2 的已是完整类名
  let activity = (fromAapt2 && fromAapt2.launchableActivity) || (fromJs && fromJs.activity) || '';

  // 方向只有我们自己解析的清单能给出
  const orientation = (fromJs && fromJs.orientation) || 'unspecified';

  let iconBuffer = null;
  let iconFile = '';
  try {
    const meta = {
      icon: (fromAapt2 && fromAapt2.icon) || (fromJs && fromJs.icon) || '',
    };
    iconBuffer = pickIcon(zip, meta);
    if (iconBuffer) iconFile = (fromAapt2 && fromAapt2.icon) || (fromJs && fromJs.icon) || 'res/(guessed)';
  } catch (_) {
    iconBuffer = null;
  }
  zip.close();

  return {
    apkPath,
    apkSize: stat.size,
    pkg,
    label,
    activity,
    orientation,
    orientationKind: orientationKind(orientation),
    versionCode: (fromAapt2 && fromAapt2.versionCode) || (fromJs && fromJs.versionCode) || '',
    versionName: (fromAapt2 && fromAapt2.versionName) || (fromJs && fromJs.versionName) || '',
    targetSdk: (fromAapt2 && fromAapt2.targetSdkVersion) || '',
    minSdk: (fromAapt2 && fromAapt2.sdkVersion) || '',
    iconBuffer,
    iconFile,
    hasIcon: Boolean(iconBuffer),
    source: fromAapt2 ? 'aapt2+axml' : 'axml',
  };
}

/** 把方向归成三类，决定模拟器面板要用哪种 */
function orientationKind(o) {
  switch (o) {
    case 'portrait':
    case 'sensorPortrait':
    case 'userPortrait':
    case 'reversePortrait':
      return 'portrait';
    case 'landscape':
    case 'sensorLandscape':
    case 'userLandscape':
    case 'reverseLandscape':
      return 'landscape';
    case 'sensor':
    case 'fullSensor':
    case 'user':
    case 'fullUser':
      return 'sensor';
    case 'locked':
      return 'locked';
    default:
      return 'auto';
  }
}

module.exports = { analyze, inspectManifest, pickIcon, badging, parseBadging, orientationKind };
