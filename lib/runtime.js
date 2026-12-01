'use strict';
/**
 * 运行时（模拟器）的生命周期：建 AVD、开机、切换面板方向、关机。
 *
 * 和上游最大的不同：**不下载、不打包任何运行时**。adbd / emulator / 系统镜像
 * 全部复用用户机器上已有的 Android SDK。代价是要求用户装过 Android Studio
 * （或至少装过 SDK），收益是程序本体只有几百 KB，也没有 830MB 的分发问题。
 *
 * 「面板方向」是这个项目唯一的硬技术点，和上游保持一致：
 * 安卓画面的形状由 AVD 的 hw.lcd.width/height（物理面板）决定，不是窗口大小。
 * 竖屏应用跑在横屏面板上会被信箱化成中间一条窄带，靠 wm size / 改窗口都填不满。
 * 所以装了横屏应用就要把面板换成横屏形状 —— 这必须改 config.ini 并重启模拟器
 * （约 20~40 秒），方向相同的应用之间切换则是秒开。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const sdk = require('./sdk');
const adb = require('./adb');
const store = require('./store');
const { run, sleep } = require('./ui');

const AVD_HOME = path.join(os.homedir(), '.android', 'avd');

function avdIni(name) {
  return path.join(AVD_HOME, `${name}.ini`);
}

function avdDir(name) {
  return path.join(AVD_HOME, `${name}.avd`);
}

function exists(name) {
  return fs.existsSync(avdIni(name)) && fs.existsSync(path.join(avdDir(name), 'config.ini'));
}

function readConfig(name) {
  const p = path.join(avdDir(name), 'config.ini');
  const map = {};
  try {
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      const i = line.indexOf('=');
      if (i > 0 && !line.trim().startsWith('#')) map[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  } catch (_) { /* ignore */ }
  return map;
}

/** 改 config.ini 里的若干键（已存在则替换，不存在则追加） */
function writeConfig(name, values) {
  const p = path.join(avdDir(name), 'config.ini');
  let text = '';
  try { text = fs.readFileSync(p, 'utf8'); } catch (_) { return false; }
  const lines = text.split('\n');
  const pending = { ...values };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    if (k in pending) {
      lines[i] = `${k} = ${pending[k]}`;
      delete pending[k];
    }
  }
  for (const [k, v] of Object.entries(pending)) lines.push(`${k} = ${v}`);
  try {
    fs.writeFileSync(p, lines.join('\n'), 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

/** 从 config.ini 判断当前面板方向 */
function panelKindOf(name) {
  const cfg = readConfig(name);
  const w = Number(cfg['hw.lcd.width'] || 0);
  const h = Number(cfg['hw.lcd.height'] || 0);
  if (!w || !h) return 'portrait';
  return w > h ? 'landscape' : 'portrait';
}

/** 当前面板尺寸，给窗口比例用 */
function panelOf(name) {
  const cfg = readConfig(name);
  return {
    width: Number(cfg['hw.lcd.width'] || 720),
    height: Number(cfg['hw.lcd.height'] || 1280),
    density: Number(cfg['hw.lcd.density'] || 320),
    kind: panelKindOf(name),
  };
}

/**
 * 建 AVD。
 * avdmanager 会交互问「是否自定义硬件配置」，所以要把 "no" 喂进 stdin。
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function createAvd(opts = {}) {
  const s = sdk.sdk();
  const name = opts.name || store.load().settings.avdName;
  if (!s.avdmanager) return { ok: false, error: '没有找到 avdmanager（装 Android SDK Command-line Tools）' };
  if (!s.systemImage) {
    return {
      ok: false,
      error: `没有可用的系统镜像（需要 ABI=${s.hostAbi}）。在 Android Studio 的 SDK Manager 里装一个 API 34 的 ${s.hostAbi} 镜像。`,
    };
  }

  const imageSpec = opts.image || s.systemImage.spec;
  const args = ['create', 'avd', '-n', name, '-k', imageSpec, '--force'];
  if (opts.device) args.push('-d', opts.device);

  // 需要一个「假的 pty」：直接 spawn 并把 stdin 关掉会让它按默认值继续，
  // 但有的版本会读到 EOF 就退。给一个 "no\n" 最稳。
  const r = await new Promise((resolve) => {
    const child = spawn(s.avdmanager, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let errOut = '';
    child.stdout.on('data', (b) => { out += b.toString(); });
    child.stderr.on('data', (b) => { errOut += b.toString(); });
    try { child.stdin.write('no\n'); child.stdin.end(); } catch (_) { /* ignore */ }
    child.on('error', (e) => resolve({ code: -1, out, errOut: errOut + e.message }));
    child.on('close', (code) => resolve({ code, out, errOut }));
  });

  if (!exists(name)) {
    const msg = (r.errOut || r.out || '').trim().split('\n').slice(-4).join('\n');
    return { ok: false, error: `创建 AVD 失败${msg ? `\n${msg}` : ''}` };
  }

  // 面板尺寸：avdmanager 按 device profile 生成的默认尺寸不适合「当应用窗口用」
  const settings = store.load().settings;
  const panel = opts.panel || settings.panel;
  applyPanel(name, panel.kind || (panel.width > panel.height ? 'landscape' : 'portrait'), settings);

  // 其它让「当应用跑」体验更好的键
  writeConfig(name, {
    'hw.keyboard': 'yes',
    'hw.keyboard.lid': 'no',
    'hw.gpu.enabled': 'yes',
    'hw.gpu.mode': 'auto',
    'hw.audioInput': 'no',
    'disk.dataPartition.size': '4G',
    'showDeviceFrame': 'no',
  });

  return { ok: true, name, image: imageSpec };
}

/** 把面板换成指定方向（只改 config.ini，调用方负责重启模拟器） */
function applyPanel(name, kind, settingsArg) {
  const settings = settingsArg || store.load().settings;
  const src = kind === 'landscape' ? settings.landscapePanel : settings.panel;
  writeConfig(name, {
    'hw.lcd.width': String(src.width),
    'hw.lcd.height': String(src.height),
    'hw.lcd.density': String(src.density),
  });
  return { width: src.width, height: src.height, density: src.density, kind };
}

/* ------------------------------------------------------------------ *
 * 进程状态
 * ------------------------------------------------------------------ */

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

function recordPid(pid) {
  const state = store.load();
  state.meta = state.meta || {};
  state.meta.emuPid = pid;
  state.meta.emuStartedAt = new Date().toISOString();
  store.save(state);
  return pid;
}

/** 模拟器是否在跑（先看记录的 pid，再退回端口探测） */
async function isRunning() {
  const state = store.load();
  const pid = state.meta && state.meta.emuPid;
  if (pidAlive(pid)) return { running: true, pid };
  const list = await adb.devices();
  const hit = list.find((d) => d.serial === `emulator-${state.settings.port}`);
  if (hit) return { running: true, pid: 0, serial: hit.serial, state: hit.state };
  return { running: false, pid: 0 };
}

/** 用一个 TCP 探测确认端口被占（模拟器没起来但 qemu 残留时用） */
function portBusy(port) {
  const net = require('net');
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const fin = (v) => {
      if (done) return;
      done = true;
      try { s.destroy(); } catch (_) { /* ignore */ }
      resolve(v);
    };
    s.setTimeout(500, () => fin(false));
    s.once('connect', () => fin(true));
    s.once('error', () => fin(false));
  });
}

/** 等端口释放。qemu 优雅退出会占着端口最多 20 秒，不能立刻重开。 */
async function waitPortFree(port, timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await portBusy(port))) return true;
    // eslint-disable-next-line no-await-in-loop
    await sleep(1000);
  }
  return !(await portBusy(port));
}

/**
 * 开机。
 *
 * 关键：**不带 -no-window**。模拟器自己的窗口就是「应用窗口」（上游的「独立窗口
 * 模式」思路）。mac 上没有 SetParent，做不到把一个别人的窗口嵌进自己窗口，
 * 所以我们老老实实用它自己的窗口 —— 代价是多一个 Dock 图标，
 * 收益是方向、缩放、输入全由模拟器自己处理，不会出现信箱黑边 / 坐标错位。
 */
async function boot(opts = {}) {
  const state = store.load();
  const settings = state.settings;
  const name = settings.avdName;
  const port = settings.port;
  const s = sdk.sdk();

  if (!s.emulator) return { ok: false, error: '没有找到 emulator 可执行文件' };
  if (!exists(name)) return { ok: false, error: `AVD「${name}」还不存在，先跑 apkstart init` };

  const cur = await isRunning();
  if (cur.running) {
    // 「已经在跑」要分两种情况：真有进程在（可能正在开机，慢慢等）、
    // 只是 adb 里有一条上次留下的设备记录（进程早没了，那就是残影，
    // 不能傻等 —— 之前这里直接等 60 秒然后放弃，表现成「切方向永远失败」）。
    const alive = pidAlive(cur.pid);
    const booted = await adb.waitForBoot({
      serial: `emulator-${port}`,
      timeout: alive ? 120000 : 30000,
      onTick: opts.onTick,
    });
    if (booted.ok) return { ok: true, serial: `emulator-${port}`, already: true, pid: cur.pid, ms: booted.ms };

    if (alive) {
      return { ok: false, error: `模拟器进程在（pid ${cur.pid}）但 ${(booted.ms / 1000).toFixed(0)}s 内没开机完成，看日志：${path.join(store.LOG_DIR, 'emulator.log')}` };
    }

    // 进程不在：这是 adb 的残留记录，重启 server 把脏状态清掉，然后继续往下真启动
    if (opts.onTick) opts.onTick('清理残留的设备记录');
    await adb.raw(['kill-server'], { timeout: 15000 }).catch(() => {});
    await adb.startServer().catch(() => {});
  }

  // 端口被占：先等一会儿。切面板时刚 kill 掉上一个模拟器，qemu 回收端口
  // 要几秒到二十秒，这里直接报错的后果是「每次切方向都失败」（实测踩过）。
  if (await portBusy(port)) {
    if (opts.onTick) opts.onTick('等待上一个模拟器释放端口');
    const freed = await waitPortFree(port, opts.portWait || 30000);
    if (!freed) {
      return { ok: false, error: `端口 ${port} 一直被占用（可能是上次残留的模拟器），先跑 apkstart down` };
    }
  }

  const logFile = path.join(store.LOG_DIR, 'emulator.log');
  let logFd;
  try {
    logFd = fs.openSync(logFile, 'a');
  } catch (_) {
    logFd = 'ignore';
  }

  const args = [
    '-avd', name,
    '-port', String(port),
    '-no-audio',
    '-no-boot-anim',
    '-gpu', opts.gpu || 'auto',
    '-netdelay', 'none',
    '-netspeed', 'full',
  ];
  if (opts.cold) args.push('-no-snapshot-load');
  if (opts.noWindow) args.push('-no-window');

  // detached：模拟器要活过 CLI 进程。点 .app 时 CLI 几十毫秒就退出了，
  // 如果模拟器是子进程会被一起带走。
  const child = spawn(s.emulator, args, {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    cwd: path.dirname(s.emulator),
  });
  child.unref();
  recordPid(child.pid);

  if (opts.onTick) opts.onTick('模拟器已拉起，等待 adb');
  const planned = await adb.waitForBoot({
    serial: `emulator-${port}`,
    timeout: opts.timeout || 240000,
    onTick: opts.onTick,
  });
  if (!aliasWaitOk(planned)) {
    return { ok: false, error: `模拟器启动超时（${Math.round(planned.ms / 1000)}s），日志：${logFile}` };
  }
  return { ok: true, serial: `emulator-${port}`, pid: child.pid, ms: planned.ms, logFile };
}

/** 判断 waitForBoot 的结果（避免直接写 !planned.ok 时被静态检查误判） */
function aliasWaitOk(r) {
  return Boolean(r && r.ok);
}

/** 关机 */
async function shutdown() {
  const state = store.load();
  const serial = `emulator-${state.settings.port}`;
  const list = await adb.devices();
  const hit = list.find((d) => d.serial === serial);
  if (hit) {
    await adb.emuKill(serial).catch(() => { /* ignore */ });
    // 给它 5 秒优雅退出（保存快照），超时就 SIGKILL
    const pid = state.meta && state.meta.emuPid;
    for (let i = 0; i < 10; i += 1) {
      if (!pidAlive(pid)) break;
      // eslint-disable-next-line no-await-in-loop
      await sleep(500);
    }
    if (pidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch (_) { /* ignore */ }
    }
    return { ok: true, killed: true };
  }
  const pid = state.meta && state.meta.emuPid;
  if (pidAlive(pid)) {
    try { process.kill(pid, 'SIGTERM'); } catch (_) { /* ignore */ }
    return { ok: true, killed: true };
  }
  return { ok: true, killed: false };
}

/**
 * 确保面板方向与应用一致。
 * 方向不同时必须重启模拟器（约 20~40 秒），这是上游同样付出的代价。
 * @returns {Promise<{ok: boolean, restarted?: boolean, panel?: object, error?: string}>}
 */
async function ensurePanel(kind, opts = {}) {
  const settings = store.load().settings;
  const name = settings.avdName;
  if (!exists(name)) return { ok: false, error: 'AVD 不存在' };

  // auto / unspecified：这个应用没有声明方向（大多数手机应用是这样，
  // 比如横竖都能用）。这种情况**不要**强行切成竖屏 —— 保持当前面板就好，
  // 否则装一个没声明方向的 App 会把用户的横屏面板抢回竖屏。
  if (kind === 'auto') {
    return { ok: true, restarted: false, panel: panelOf(name), kept: true };
  }

  const want = kind === 'landscape' ? 'landscape' : 'portrait';
  const cur = panelKindOf(name);

  if (cur === want) {
    return { ok: true, restarted: false, panel: panelOf(name) };
  }

  // 方向要变：先关机（config.ini 在运行时改会被模拟器覆盖回去）
  const wasRunning = (await isRunning()).running;
  if (wasRunning) await shutdown();
  // 关机是异步的（qemu 要优雅退出），等端口真的放开再改配置
  await waitPortFree(settings.port, 30000);
  applyPanel(name, want, settings);
  if (wasRunning && !opts.deferBoot) {
    const r = await boot({ cold: true, onTick: opts.onTick });
    return { ok: r.ok, restarted: true, panel: panelOf(name), error: r.error };
  }
  return { ok: true, restarted: false, panel: panelOf(name), needBoot: wasRunning };
}

/**
 * 把模拟器窗口提到前台。
 * macOS 没有「按 pid 激活窗口」的公开 API，走 System Events 的 frontmost。
 */
async function focusWindow(pidArg) {
  const pid = pidArg || (store.load().meta || {}).emuPid;
  if (!pid || !pidAlive(pid)) return false;
  const script = `tell application "System Events"
  set p to first process whose unix id is ${Number(pid)}
  set frontmost of p to true
end tell`;
  const r = await run('/usr/bin/osascript', ['-e', script], { timeout: 8000 });
  return r.code === 0;
}

module.exports = {
  AVD_HOME,
  avdIni, avdDir, exists, readConfig, writeConfig,
  panelKindOf, panelOf, applyPanel, createAvd,
  isRunning, pidAlive, portBusy, waitPortFree, boot, shutdown, ensurePanel, focusWindow,
};
