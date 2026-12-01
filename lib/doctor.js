'use strict';
/**
 * 环境自检：把「这台机器能不能跑」一次性说清楚。
 *
 * 上游的 doctor.js 有 603 行，因为它要探测 WHPX/HAXM/显卡驱动/磁盘/注册表。
 * macOS 上这些几乎都不存在，需要检查的东西少得多：
 *   - SDK 里四件套在不在（adb / emulator / avdmanager / 系统镜像）
 *   - Hypervisor.Framework 能不能用（emulator -accel-check 的权威结论）
 *   - AVD 建没建、面板尺寸对不对
 *   - sips / iconutil 在不在（决定图标能不能生成）
 */

const fs = require('fs');
const os = require('os');

const sdk = require('./sdk');
const adb = require('./adb');
const runtime = require('./runtime');
const store = require('./store');
const icon = require('./icon');
const { run } = require('./ui');

/** emulator -accel-check：退出码 0 = 可用，输出里有具体原因 */
async function accelCheck() {
  const s = sdk.sdk();
  if (!s.emulator) return { ok: false, kind: 'none', detail: '没有 emulator' };
  const r = await run(s.emulator, ['-accel-check'], { timeout: 30000 });
  const text = `${r.stdout}\n${r.stderr}`.trim();
  const available = r.code === 0;
  let kind = 'none';
  if (/Hypervisor\.Framework/i.test(text)) kind = 'hvf';
  else if (/HVF/i.test(text)) kind = 'hvf';
  else if (/\bKVM\b/i.test(text)) kind = 'kvm';
  else if (/\bWHPX\b/i.test(text)) kind = 'whpx';
  // 0 = 可用；1 = 不可用；其它是各种错误
  return { ok: available, kind, detail: text.split('\n').filter(Boolean).slice(0, 3).join(' / ') };
}

/** 磁盘剩余空间（GB） */
function freeGB(p) {
  try {
    const st = fs.statfsSync(p);
    return (st.bavail * st.bsize) / 1024 ** 3;
  } catch (_) {
    return null;
  }
}

/**
 * 跑完整自检。
 * @returns {Promise<{items: Array, fatal: boolean}>}
 */
async function diagnose() {
  const s = sdk.sdk();
  const settings = store.load().settings;
  const items = [];

  const add = (name, ok, detail, hint) => items.push({ name, ok, detail, hint });

  add('Android SDK', Boolean(s.root), s.root || '未找到', s.root ? '' : '设置 ANDROID_HOME，或安装 Android Studio');
  add('adb', Boolean(s.adb), s.adb ? versionOfAdb(s.adb) : '未找到', 'SDK Manager → SDK Platform-Tools');
  add('emulator', Boolean(s.emulator), s.emulator || '未找到', 'SDK Manager → SDK Tools → Android Emulator');
  add('avdmanager', Boolean(s.avdmanager), s.avdmanager || '未找到', 'SDK Manager → SDK Tools → Command-line Tools');
  add('aapt2', Boolean(s.aapt2), s.aapt2 || '未找到（不影响使用，只让 APK 元信息更准）', 'SDK Manager → SDK Build-Tools');
  add(
    `系统镜像 (${s.hostAbi})`,
    Boolean(s.systemImage),
    s.systemImage ? s.systemImage.spec : '未找到',
    s.systemImage ? '' : `SDK Manager 装一个 API 34 的 ${s.hostAbi} 镜像`,
  );

  const accel = await accelCheck();
  add(
    '硬件加速',
    accel.ok,
    accel.ok ? `${accel.kind.toUpperCase()}（${accel.detail}）` : accel.detail || '不可用',
    accel.ok ? '' : 'Apple Silicon 上必须用 arm64-v8a 镜像；Intel 上需要 Hypervisor.Framework',
  );

  const avdOk = runtime.exists(settings.avdName);
  const panel = avdOk ? runtime.panelOf(settings.avdName) : null;
  add(
    `AVD「${settings.avdName}」`,
    avdOk,
    avdOk ? `面板 ${panel.width}x${panel.height} @${panel.density}dpi（${panel.kind}）` : '还没建',
    avdOk ? '' : '运行 apkstart init',
  );

  add('sips / iconutil', icon.available(), icon.available() ? '可用，能把 APK 内图标转成 .icns' : '缺失', '系统工具，正常情况下一定有');

  // 数据目录：顺手建出来，避免第一次 install 时才因为目录不存在而报错
  store.ensureDirs();
  add('数据目录', fs.existsSync(store.DATA_DIR), store.DATA_DIR, '');

  const free = freeGB(os.homedir());
  add('磁盘', free === null || free > 10, free === null ? '无法读取' : `剩余 ${free.toFixed(1)} GB`, free !== null && free < 10 ? '空间偏紧，模拟器数据分区需要几 GB' : '');

  // 代码里没有任何一处依赖 Rosetta，但如果整套东西跑在 Rosetta 下会慢到没法用
  const rosetta = process.arch === 'x64' && os.cpus()[0] && /Apple/i.test(os.cpus()[0].model || '');
  add(
    'Node 架构',
    true,
    `${process.arch} / ${os.cpus()[0] ? os.cpus()[0].model.trim() : 'unknown'}`,
    rosetta ? '看起来是 Apple Silicon 跑在 Rosetta 下的 x64 Node' : '',
  );

  const fatal = !(s.ok && accel.ok);
  return { items, fatal, sdk: s, accel, settings };
}

/** 只给 adb 用的版本输出 */
function versionOfAdb(bin) {
  try {
    const r = require('child_process').execFileSync(bin, ['version'], { encoding: 'utf8', timeout: 10000 });
    const m = /version (\S+)/i.exec(r);
    return m ? `v${m[1].trim()}  ${bin}` : bin;
  } catch (_) {
    return bin;
  }
}

module.exports = { diagnose, accelCheck, freeGB, versionOfAdb };
