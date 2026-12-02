'use strict';
/**
 * 本地状态：已装应用清单 + 设置。
 *
 * 放在 ~/.apkstart，和上游放在 %APPDATA%\apkstart 的思路一致：
 * 程序目录（甚至整个项目目录）可以随便删，已装应用和它们的 .app 不会丢。
 *
 * 为什么坚持用 JSON 而不是 sqlite：这个文件只有几十条记录，人眼可读、
 * 出问题能直接手改，比引入一个数据库依赖划算。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = path.join(os.homedir(), '.apkstart');
const APPS_FILE = path.join(DATA_DIR, 'apps.json');
const LOG_DIR = path.join(DATA_DIR, 'logs');

const DEFAULT_SETTINGS = {
  // AVD 名：apkstart 专用的那个，和用户在 Android Studio 里建的 AVD 分开
  avdName: 'apkstart',
  // 面板尺寸就是「画面的真实形状」。竖屏手机比例，720p 在 mac 上缩放代价最小
  panel: { width: 720, height: 1280, density: 320 },
  landscapePanel: { width: 1280, height: 720, density: 320 },
  // .app 落到哪里：~/Applications 会被 Launchpad 索引，但塞满了会很乱，
  // 所以单独放一个子目录
  appsDir: path.join(os.homedir(), 'Applications', 'ApkStart'),
  port: 5554,
  // AVD 调优：见 runtime.js 的 tuningFor 上的实测数据。
  // cores = 0 表示按宿主物理核数自动选（上限 8）；实测 4→8 核让卡顿帧从 17% 降到 3.5%。
  // 内存默认维持 2G：加大会让宿主换页，实测反而更卡。
  tuning: {
    cores: 0,
    lcdDepth: 32,
    vmHeapMB: 256,
    // guest 内存（MB）。0 = 保持 avdmanager/AVD 里的原值。
    // 实测：2G 下 SystemUI 会 ANR（弹框本身就是「卡」的一部分），4G 明显好很多。
    // 注意一定要写数字，`4G` 这种格式会被 emulator 静默忽略。
    ramMB: 0,
  },
  /** 这些是启动参数层面的开关，与 AVD 配置无关 */
  engine: {
    // 关掉 Google 遥测
    noMetrics: true,
    // 关掉崩溃上报的「同意上传」弹框：它会阻塞主线程，表现是永远开不了机
    crashReport: 'disabled',
    // 手写 DNS：主机走 VPN / 公司网时 10.0.2.3 转发可能拖到几百毫秒
    dnsServer: '223.5.5.5,119.29.29.29',
    // 系统语言。注意只能用 -change-locale，-prop persist.sys.locale 是无效的
    locale: 'zh-CN',
    // Vulkan：'auto' = 只在「AMD + host GPU」上禁用（上游那套逻辑，适用于 Windows）；
    // 'off' = 总是禁用；'on' = 总是启用。禁用时传 `-feature -Vulkan`。
    vulkan: 'auto',
    // 显式拉虚拟 Wi-Fi。
    //
    // **默认关闭**，因为实测在 emulator 32.1.15.0 上开了反而坏事：
    //   - 开了之后 WiFi 优先级高于以太网，会成为「默认网络」；
    //   - 但那个虚拟 AP 虽然能拿到 IP(10.0.2.16)，却**没有 DNS**
    //     (DnsAddresses 为空) 且从未 VALIDATED，标记是 PARTIAL_CONNECTIVITY；
    //   - 结果：应用看到「默认网络没有 DNS/没网络」，比不开还差。
    // 关掉时默认网络是 CELLULAR(eth0)，DNS 是 10.0.2.3，一切正常。
    //
    // 什么时候该开：应用硬性要求 Transports 里包含 WIFI 时（比如「仅 WiFi 下载」）。
    // 用 `apkstart wifi on` 临时开。要真正可用还需要自己补 DNS。
    wifi: false,
  },
  // 装完是否自动打开
  autoLaunch: true,
  // 装完是否顺手把模拟器窗口提到前台
  focusWindow: true,
};

function ensureDirs() {
  for (const d of [DATA_DIR, LOG_DIR]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  }
}

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

/** 读全部状态；文件不存在时返回默认结构 */
function load() {
  ensureDirs();
  const data = readJson(APPS_FILE, null) || {};
  return {
    apps: data.apps && typeof data.apps === 'object' ? data.apps : {},
    settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
    meta: data.meta || {},
  };
}

function save(state) {
  ensureDirs();
  const tmp = `${APPS_FILE}.tmp`;
  const body = JSON.stringify({
    apps: state.apps || {},
    settings: state.settings || {},
    meta: state.meta || {},
  }, null, 2);
  fs.writeFileSync(tmp, body, 'utf8');
  fs.renameSync(tmp, APPS_FILE);
  return state;
}

/** 改设置（深合并一层，panel 这种嵌套对象也能局部改） */
function updateSettings(patch) {
  const state = load();
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && state.settings[k] && typeof state.settings[k] === 'object') {
      state.settings[k] = { ...state.settings[k], ...v };
    } else {
      state.settings[k] = v;
    }
  }
  return save(state);
}

function getApp(pkg) {
  return load().apps[pkg] || null;
}

function putApp(app) {
  const state = load();
  state.apps[app.pkg] = app;
  return save(state);
}

function removeApp(pkg) {
  const state = load();
  delete state.apps[pkg];
  save(state);
  return true;
}

function listApps() {
  const state = load();
  return Object.values(state.apps).sort((a, b) =>
    String(a.label || a.pkg).localeCompare(String(b.label || b.pkg), 'zh-Hans-CN'));
}

/** 按 label 找已装应用（给 `apkstart open 微信` 这类模糊输入用） */
function findApps(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const apps = listApps();
  const exact = apps.filter((a) => a.pkg.toLowerCase() === q);
  if (exact.length) return exact;
  return apps.filter((a) =>
    a.pkg.toLowerCase().includes(q) || String(a.label || '').toLowerCase().includes(q));
}

module.exports = {
  DATA_DIR, APPS_FILE, LOG_DIR, DEFAULT_SETTINGS,
  load, save, updateSettings, getApp, putApp, removeApp, listApps, findApps, ensureDirs,
};
