'use strict';
/**
 * Android SDK 定位。
 *
 * 设计前提：**不复用上游那套「自带 830MB 运行时」的路子**。
 * 这台机器（以及绝大多数装了 Android Studio 的 mac）已经有
 * platform-tools / emulator / system-images，所以这里只做「找到并复用」，
 * 找不到才在 doctor 里提示用户去装，绝不自己下载一份。
 *
 * 关键点：host 架构决定镜像 ABI —— Apple Silicon 上 HVF 不能跑 x86_64 镜像
 * （x86 在 arm 上是纯软件翻译，慢到不可用），所以必须按 arch 选 arm64-v8a。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

/** 本机能跑哪种镜像 ABI */
const HOST_ABI = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64';

/** 版本目录排序用：把 34.0.0 这类拆成数组比大小 */
function versionKey(name) {
  return String(name)
    .split(/[^\d]+/)
    .filter((x) => x !== '')
    .map(Number);
}

function newer(a, b) {
  const ka = versionKey(a);
  const kb = versionKey(b);
  const n = Math.max(ka.length, kb.length);
  for (let i = 0; i < n; i += 1) {
    const x = ka[i] || 0;
    const y = kb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch (_) { return false; }
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch (_) { return false; }
}

function subdirs(p) {
  try {
    return fs.readdirSync(p)
      .filter((n) => isDir(path.join(p, n)))
      .map((n) => path.join(p, n));
  } catch (_) {
    return [];
  }
}

/** 候选 SDK 根目录，按优先级排列 */
function sdkRoots() {
  const roots = [];
  for (const k of ['ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ANDROID_SDK']) {
    if (process.env[k] && isDir(process.env[k])) roots.push(process.env[k]);
  }
  const home = os.homedir();
  // Android Studio 默认落在这两处（历史大小写不一致）
  roots.push(path.join(home, 'Library', 'Android', 'sdk'));
  roots.push(path.join(home, 'Library', 'Android', 'Sdk'));
  // 便携安装常见位置
  roots.push(path.join(home, 'android-sdk'));
  roots.push(path.join(home, 'Android', 'Sdk'));
  // 去重
  return roots.filter((p, i) => isDir(p) && roots.indexOf(p) === i);
}

/**
 * 在 cmdline-tools 里找 avdmanager。
 * 布局有两种：cmdline-tools/<version>/bin 或 cmdline-tools/bin（老 sdkmanager 包）。
 */
function findCmdlineTool(root, tool) {
  const base = path.join(root, 'cmdline-tools');
  if (!isDir(base)) return '';
  const candidates = [];
  for (const v of subdirs(base)) candidates.push(path.join(v, 'bin', tool));
  candidates.push(path.join(base, 'bin', tool));
  const hit = candidates.find((p) => isFile(p));
  return hit || '';
}

/** 选一个可用的系统镜像；优先 google_apis（有 Play 服务的用 google_apis_playstore 会更有用，但签名受限） */
function pickSystemImage(root) {
  const base = path.join(root, 'system-images');
  if (!isDir(base)) return null;
  const found = [];
  for (const apiDir of subdirs(base)) {
    const api = path.basename(apiDir);
    for (const tagDir of subdirs(apiDir)) {
      const tag = path.basename(tagDir);
      for (const abiDir of subdirs(tagDir)) {
        const abi = path.basename(abiDir);
        if (abi !== HOST_ABI) continue;
        // 老布局把 x86_64 拆成 <api>/<tag>/x86_64，新布局一致，这里按目录存在即可
        const hasKernel = ['kernel-ranchu', 'kernel-ranchu-64', 'kernel-qemu', 'kernel-qemu2']
          .some((k) => isFile(path.join(abiDir, k)));
        if (!hasKernel) continue;
        found.push({ api, tag, abi, dir: abiDir, spec: `system-images;${api};${tag};${abi}` });
      }
    }
  }
  if (!found.length) return null;
  // google_apis > google_apis_playstore > 其它 tag；同 tag 下 api 越高越好
  const tagRank = (t) => (t === 'google_apis' ? 0 : t === 'google_apis_playstore' ? 1 : t === 'default' ? 2 : 3);
  found.sort((a, b) => (tagRank(a.tag) - tagRank(b.tag)) || (newer(b.api, a.api)));
  return found[0];
}

/**
 * 解析 SDK 里所有需要的工具。
 * @returns {object} 每个字段是绝对路径或空串；另附 notes 说明缺什么
 */
function resolve(opts = {}) {
  const notes = [];
  const roots = opts.root ? [opts.root] : sdkRoots();
  const root = roots[0] || '';
  if (!root) {
    return {
      ok: false, root: '', hostAbi: HOST_ABI,
      adb: '', emulator: '', avdmanager: '', aapt2: '', androidJar: '', systemImage: null,
      notes: ['没有找到 Android SDK（设 ANDROID_HOME 或装 Android Studio）'],
    };
  }

  const adb = [
    path.join(root, 'platform-tools', 'adb'),
  ].find(isFile) || '';

  const emulator = [
    path.join(root, 'emulator', 'emulator'),
    path.join(root, 'tools', 'emulator'),
  ].find(isFile) || '';

  const avdmanager = findCmdlineTool(root, 'avdmanager');

  // build-tools 取版本最高的那个
  const btDirs = subdirs(path.join(root, 'build-tools')).sort((a, b) => newer(path.basename(b), path.basename(a)));
  const aapt2 = btDirs.map((d) => path.join(d, 'aapt2')).find(isFile) || '';

  // android.jar 给 aapt2 link 用（测试夹具），也给 best-effort 兜底
  const platDirs = subdirs(path.join(root, 'platforms')).sort((a, b) => newer(path.basename(b), path.basename(a)));
  const androidJar = platDirs.map((d) => path.join(d, 'android.jar')).find(isFile) || '';

  const systemImage = opts.image ? null : pickSystemImage(root);

  if (!adb) notes.push('缺 platform-tools/adb（Android Studio → SDK Manager → SDK Platforms 里的 Android SDK Platform-Tools）');
  if (!emulator) notes.push('缺 emulator（SDK Manager → SDK Tools → Android Emulator）');
  if (!avdmanager) notes.push('缺 cmdline-tools（SDK Manager → SDK Tools → Android SDK Command-line Tools）');
  if (!aapt2) notes.push('缺 build-tools 里的 aapt2（不影响使用，只影响 APK 元信息的准确度与测试夹具）');
  if (!systemImage) notes.push(`缺可用的系统镜像（需要 ABI=${HOST_ABI}，SDK Manager → SDK Platforms 里勾一个 API 34 的镜像）`);

  return {
    ok: Boolean(root && adb && emulator && avdmanager),
    root,
    adb,
    emulator,
    avdmanager,
    aapt2,
    androidJar,
    systemImage,
    hostAbi: HOST_ABI,
    notes,
  };
}

/** 带缓存的 resolve，避免一次流程里反复 find */
let cached = null;
function sdk(opts) {
  if (opts && (opts.root || opts.image)) return resolve(opts);
  if (!cached) cached = resolve();
  return cached;
}

module.exports = { resolve, sdk, sdkRoots, pickSystemImage, HOST_ABI, newer, isFile, isDir, subdirs };
