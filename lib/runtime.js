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
const gpu = require('./gpu');
const { run, sleep } = require('./ui');

const AVD_HOME = path.join(os.homedir(), '.android', 'avd');

/**
 * AVD 调优参数。
 *
 * 这些值不是拍脑袋定的，是 test/ab.js 在同一台机器上多次对照量出来的
 * （3 轮取中位数）：
 *   4 核 / 16bit   → Janky 17.3%，p95 53ms，SlowDraw 26
 *   8 核 / 32bit   → Janky 3.5%，p95 36ms，SlowDraw 7
 *
 * 两条结论：
 *   1. **核数是最重要的一个参数**。avdmanager 默认给 4 核，但 Android 自己就要
 *      吃 SurfaceFlinger + system_server + App UI + RenderThread 好几个线程，
 *      4 核很快就编不动、排队；给到物理核数后卡顿帧直接降一个数量级。
 *   2. **加内存反而变差**。实测 4G 比 2G 的卡顿率更高 —— 不是因为 guest 不需要
 *      内存，而是宿主只剩几 GB 空闲时会把 qemu 的 guest RAM 换出去，
 *      一次换页就是几百毫秒的停顿。所以默认保持 2G，要加自己加。
 */
function hostsPhysicalCores() {
  try {
    const r = require('child_process').execFileSync('/usr/sbin/sysctl', ['-n', 'hw.physicalcpu'], {
      encoding: 'utf8', timeout: 10000,
    });
    const n = Number(String(r).trim());
    if (n > 0) return n;
  } catch (_) { /* 走下面的兜底 */ }
  return Math.max(1, Math.floor(os.cpus().length / 2));
}

/**
 * 读 `emulator -help` 得到这个版本实际支持的选项名。
 *
 * 为什么必须这样：不同 emulator 版本支持的参数集不一样。上游用的是 37.x，
 * 支持 `-no-metrics` / `-crash-report-mode`；而本机 SDK 里是 32.1.15.0，
 * 这两个参数一传就是 `unknown option: -no-metrics`，模拟器直接不启动 ——
 * 而且它的报错在日志末尾，很容易被误当成「启动超时」。
 *
 * 所以把「可选」参数全部过一遍能力表：支持就用，不支持就默默不用。
 */
let optCache = null;

async function supportedOptions(exe) {
  const key = `${exe}|${(() => {
    try { return fs.statSync(exe).mtimeMs; } catch (_) { return 0; }
  })()}`;
  if (optCache && optCache.key === key) return optCache.set;

  const r = await run(exe, ['-help'], { timeout: 20000 });
  const text = `${r.stdout}\n${r.stderr}`;
  const set = new Set();
  for (const line of text.split('\n')) {
    // 帮助里的选项行形如：`    -change-locale <locale>   use this locale ...`
    const m = /^\s{2,}(-[a-z0-9-]+)/i.exec(line);
    if (m) set.add(m[1]);
  }
  optCache = { key, set };
  return set;
}

function tuningFor(settings) {
  const t = (settings && settings.tuning) || {};
  const e = (settings && settings.engine) || {};
  const autoCores = Math.min(8, hostsPhysicalCores());
  const out = {
    'hw.cpu.ncore': String(t.cores && t.cores > 0 ? t.cores : autoCores),
    'hw.lcd.depth': String(t.lcdDepth || 32),
    'vm.heapSize': `${t.vmHeapMB || 256}M`,
  };
  // 内存必须是**数字 MB**。写 `4G` 这种带单位的字符串会被 emulator 静默忽略、
  // 回落成默认 2048 —— 我曾因此以为「加到 4G 没用」，实际上是根本没生效。
  if (t.ramMB && t.ramMB > 0) out['hw.ramSize'] = String(t.ramMB);
  // 虚拟 Wi-Fi：google_apis 镜像走 eth0 不需要，但 Play Store 镜像的网络
  // 走的是 wlan0，少了这行会一直 NO-CARRIER，应用里表现为「网络错误」。
  if (e.wifi !== false) out['hw.wifi'] = 'yes';
  return out;
}

/**
 * 要不要禁用 Vulkan。
 *
 * 上游的实测结论（Windows）：AMD + host 渲染后端上 Vulkan 初始化会失败，
 * 进程起来十几秒后 exit 1，然后被记成「host 不可用」，永久退回软件渲染 ——
 * 视频和滑动全面掉帧。关掉 Vulkan 让它走 GL 才能真吃到硬件加速。
 *
 * macOS 上不确定是否同理（模拟器在这里走的是 OpenGL 翻译），所以 'auto'
 * 沿用上游的平台限定（仅 Windows），macOS 要不要禁由 test/ab-vulkan.js 的实测决定。
 */
function shouldDisableVulkan(engine, hostGpu) {
  const mode = (engine && engine.vulkan) || 'auto';
  if (mode === 'off') return true;
  if (mode === 'on') return false;
  if (process.platform === 'win32') {
    const g = hostGpu || gpu.info();
    return g.vendor === 'amd';
  }
  return false;
}

/** 把调优值写进 config.ini，返回实际写的值（方便 tune 命令报告） */
function applyTuning(name, settings) {
  const values = tuningFor(settings);
  const before = readConfig(name);
  const changed = {};
  for (const [k, v] of Object.entries(values)) {
    if (before[k] !== v) changed[k] = { from: before[k], to: v };
  }
  writeConfig(name, values);
  return { values, changed };
}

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

/**
 * 把值写进 config.ini（已存在则替换，不存在则追加）。
 *
 * 还要同步 hardware-qemu.ini：那是 emulator 派生/缓存的「实际生效的硬件配置」，
 * 只改 config.ini 而不同步它，部分字段会继续用旧值。
 */
function writeConfig(name, values) {
  const files = [
    path.join(avdDir(name), 'config.ini'),
    path.join(avdDir(name), 'hardware-qemu.ini'),
  ];
  let wrote = false;
  for (const p of files) {
    // hardware-qemu.ini 不存在就不创建：它由 emulator 在启动时生成
    if (p.endsWith('hardware-qemu.ini') && !fs.existsSync(p)) continue;
    let text = '';
    try { text = fs.readFileSync(p, 'utf8'); } catch (_) { continue; }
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
    // config.ini 里缺的键要补上；hardware-qemu.ini 是派生文件，不硬塞新键
    if (!p.endsWith('hardware-qemu.ini')) {
      for (const [k, v] of Object.entries(pending)) lines.push(`${k} = ${v}`);
    }
    try {
      fs.writeFileSync(p, lines.join('\n'), 'utf8');
      wrote = true;
    } catch (_) { /* ignore */ }
  }
  return wrote;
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

  // 性能相关的调优（核数 / 色深 / 应用堆）。avdmanager 的默认值偏保守，
  // 在这类「当桌面应用窗口用」的场景下明显不够。
  applyTuning(name, settings);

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

  // 开机前顺手把调优值写进 config.ini（只改配置不改别的，对已起的实例无影响）。
  // 这样从旧版本升级过来的用户（AVD 是 4 核/16bit 建的）不用手跑 tune 也能拿到新默认值。
  if (!(await isRunning()).running) applyTuning(name, settings);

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
    if (booted.ok) {
      // 已在跑也要确认「真能用了」：可能刚重启完，还在 FallbackHome
      const ready = await adb.waitForReady({ serial: `emulator-${port}`, onTick: opts.onTick });
      return {
        ok: true, serial: `emulator-${port}`, already: true, pid: cur.pid,
        ms: booted.ms, ready: ready.ok,
      };
    }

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

  // 下面的参数都有版本差异，一律先查能力表（见 supportedOptions 的注释）。
  // 不支持时宁可不用，也不能因为一个可选优化把启动搞砸。
  const supported = await supportedOptions(s.emulator);
  const allowed = (flag) => supported.has(flag);
  const push = (...a) => { if (allowed(a[0])) args.push(...a); };

  const engine = settings.engine || {};
  push('-no-metrics');                                    // 关 Google 遥测（37.x 才有）
  push('-crash-report-mode', 'disabled');                 // 避免「同意上传」弹框阻塞开机（37.x 才有）
  if (engine.dnsServer) push('-dns-server', engine.dnsServer);
  // 系统语言：`-prop persist.sys.locale` 无效（受保护属性），只有 -change-locale 真生效。
  //
  // 但它有个严重副作用：**每次带这个参数启动，framework 都会重启一次**
  // （日志：Boot completed → Changing locale → Restarting framework）。
  // 重启期间 PackageManager 短暂不可用，表现为 adb install 报
  // `Failure calling service package: Broken pipe` / `Can't find service: package`
  // —— 用户看到的就是「双击 APK 装不上」「双击 .app 应用没出来」。
  // 而语言只需要设一次（会写进 /data），所以用 marker 记住「已经设过」，
  // 只在第一次（或改语言后）才带这个参数。
  if (engine.locale && engine.locale !== 'off') {
    const marker = path.join(avdDir(name), '.apkstart-locale');
    let applied = '';
    try { applied = fs.readFileSync(marker, 'utf8').trim(); } catch (_) { applied = ''; }
    if (applied !== engine.locale) {
      push('-change-locale', engine.locale);
      opts._localeMarker = { file: marker, value: engine.locale };
    }
  }
  if (shouldDisableVulkan(engine, opts.hostGpu)) push('-feature', '-Vulkan');
  // 虚拟 WiFi：光在 config.ini 里写 hw.wifi=yes 是不够的，**必须开这个 feature**。
  //
  // 不开的后果：wlan0 存在但一直 NO-CARRIER（没有 AP 可连），安卓就把 eth0
  // 标成 Transports: CELLULAR —— 应用看到的网络类型是「移动网络」而不是 WiFi。
  //
  // **但默认不开**（engine.wifi = false），原因见 store.js 里那段注释：
  // 开了之后 WiFi 会成为默认网络，而它没有 DNS，反而让应用表现为「没网」。
  // 开了的话模拟器会提供一个虚拟 AP（SSID AndroidWifi），但不会自动连，
  // 还得进 guest 主动 connect（见 ensureWifi）。
  if (engine.wifi === true && allowed('-feature')) args.push('-feature', 'Wifi');
  if (opts.cold) args.push('-no-snapshot-load');
  if (opts.noWindow) args.push('-no-window');
  // 流量捕获：emulator 自带 tcpdump，直接把所有流量写成 pcap。
  // 优点是不需要任何证书；缺点是 HTTPS 里面是密文（要看明文得走代理 MITM）。
  if (opts.tcpdump && allowed('-tcpdump')) args.push('-tcpdump', path.resolve(opts.tcpdump));
  // 可写系统分区：要用系统 CA 抓 HTTPS 时必需（会让 /system 可写）。
  if (opts.writableSystem && allowed('-writable-system')) args.push('-writable-system');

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
  // boot_completed=1 不等于「能用了」：Launcher 可能还没起，前台是 FallbackHome。
  // 不等这一步的后果：am start 之后应用被 Launcher 抢走，用户看到「双击了但没出来」。
  if (opts.onTick) opts.onTick('等待系统就绪');
  const ready = await adb.waitForReady({ serial: `emulator-${port}`, onTick: opts.onTick });
  // 语言真正生效后才写 marker：下次开机不再带 -change-locale，也就不会重启 framework。
  if (ready.ok && opts._localeMarker) {
    try { fs.writeFileSync(opts._localeMarker.file, opts._localeMarker.value, 'utf8'); } catch (_) { /* ignore */ }
  }

  // 连虚拟 WiFi（仅在显式开启 engine.wifi 时）。
  // 失败不阻断开机 —— 没有 WiFi 也能用（走 eth0），只是应用看到的是「移动网络」。
  let wifi = null;
  if (ready.ok && (settings.engine || {}).wifi === true) {
    wifi = await ensureWifi(`emulator-${port}`, { onTick: opts.onTick }).catch((e) => ({ ok: false, error: e.message }));
  }

  // 等网络真的可用。不等的话，用户启动后前 20~30 秒里应用会报网络错误 ——
  // 和「模拟器没网」看起来一模一样（实测刚开机 ping 域名失败、
  // Active default network 都还不存在，半分钟后才正常）。
  let network = null;
  if (ready.ok && opts.waitNetwork !== false) {
    if (opts.onTick) opts.onTick('等待网络就绪');
    network = await adb
      .waitForNetwork(`emulator-${port}`, { timeout: opts.networkTimeout || 60000, onTick: opts.onTick })
      .catch((e) => ({ ok: false, reason: e.message }));
  }

  return {
    ok: true, serial: `emulator-${port}`, pid: child.pid,
    ms: planned.ms, logFile, ready: ready.ok, wifi, network,
  };
}

/** 判断 waitForBoot 的结果（避免直接写 !planned.ok 时被静态检查误判） */
function aliasWaitOk(r) {
  return Boolean(r && r.ok);
}

/**
 * 关机。
 *
 * 这里的关键不是「关掉」，而是**让它有机会把快照存完**。
 * 模拟器退出时会写 snapshots/default_boot（包含一整份 guest RAM），
 * 2G 的内存写盘要十几二十秒。以前这里只等 5 秒就 SIGKILL，
 * 快照永远写不完 → 每次开机都退回冷启动（实测 38s vs 快照恢复 4.7s）。
 * 所以：先 `adb emu kill`，再耐心等到进程真的退出，只有超时才强杀。
 *
 * @param {object} [opts] { timeout: 优雅等待上限（默认 90s）, force: 直接 SIGKILL }
 */
async function shutdown(opts = {}) {
  const state = store.load();
  const serial = `emulator-${state.settings.port}`;
  const pid = state.meta && state.meta.emuPid;
  const timeout = opts.timeout || 90000;

  const force = () => {
    if (pidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch (_) { /* ignore */ }
      return true;
    }
    return false;
  };

  if (opts.force) {
    const killed = force();
    await waitPortFree(state.settings.port, 15000);
    return { ok: true, killed, snapshotSaved: false, forced: true };
  }

  const list = await adb.devices();
  const hit = list.find((d) => d.serial === serial);
  if (!hit && !pidAlive(pid)) return { ok: true, killed: false, snapshotSaved: true };

  if (hit) await adb.emuKill(serial).catch(() => { /* 走下面的等待 */ });
  else { try { process.kill(pid, 'SIGTERM'); } catch (_) { /* ignore */ } }

  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (!pidAlive(pid)) {
      await waitPortFree(state.settings.port, 10000);
      return { ok: true, killed: true, snapshotSaved: true, ms: Date.now() - started };
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(1000);
  }

  const killed = force();
  await waitPortFree(state.settings.port, 15000);
  return { ok: true, killed, snapshotSaved: false, forced: true, ms: Date.now() - started };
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

/**
 * 确保 guest 真的连上了虚拟 WiFi。
 *
 * 背景：模拟器开了 `-feature Wifi` 之后，会提供一个虚拟 AP（SSID `AndroidWifi`），
 * 网络配置里也已经记住了它（Network Id 0, open），但它**不会自动连** ——
 * 实测开机后 wlan0 一直是 NO-CARRIER / “Wifi is not connected”。
 * 手动 `cmd wifi connect-network AndroidWifi open` 就连上了（拿到 10.0.2.16）。
 *
 * 这里做成幂等：已经连上就什么都不做。
 */
async function ensureWifi(serial, opts = {}) {
  const SSID = 'AndroidWifi';

  // 判据必须是「wlan0 真的拿到了 IP」，不能只看 `cmd wifi status` 里的 "connected"。
  // 实测：从快照恢复时，wifi 服务状态会谎报「connected to AndroidWifi」，
  // 但 wlan0 上一分钱没有 —— 只看状态就会误判为「已经搞定」而跳过重连，
  // 结果应用看到的仍然是没有 WiFi 的状态。
  const hasIp = async () => {
    const ip = await adb.shell(serial, ['ip', '-4', 'addr', 'show', 'wlan0'], { ignoreError: true });
    return /inet\s+\d+/i.test(ip);
  };
  if (await hasIp()) return { ok: true, already: true, ssid: SSID };

  // 0) WiFi 开关关着就先打开
  let st = await adb.shell(serial, ['cmd', 'wifi', 'status'], { ignoreError: true });
  if (/Wifi is disabled/i.test(st)) {
    await adb.shell(serial, ['svc', 'wifi', 'enable'], { ignoreError: true });
    // eslint-disable-next-line no-await-in-loop
    await sleep(2000);
  }

  // 1) 先扫描（刚开机的 WiFi 栈需要一次扫描才会列出 AP）
  if (opts.onTick) opts.onTick('连接虚拟 WiFi');
  await adb.shell(serial, ['cmd', 'wifi', 'start-scan'], { ignoreError: true });
  // eslint-disable-next-line no-await-in-loop
  await sleep(3000);

  // 2) 发起连接（open = 无密码）。已配置的网络再 connect 一次会重新关联，是幂等的。
  //    注意：这个命令要 root。shell uid(2000) 会抛 SecurityException。
  const root = await adb.ensureRoot(serial);
  if (!root.ok) {
    return { ok: false, ssid: SSID, error: `需要 root：${root.error}` };
  }
  const conn = await adb.shell(serial, ['cmd', 'wifi', 'connect-network', SSID, 'open'], { ignoreError: true });
  if (conn && /error|exception/i.test(conn)) {
    return { ok: false, ssid: SSID, error: conn.split('\n')[0] };
  }

  // 3) 等它拿到 IP（DHCP 在 guest 里跑，一般 5~15 秒）
  const started = Date.now();
  while (Date.now() - started < 30000) {
    // eslint-disable-next-line no-await-in-loop
    if (await hasIp()) {
      // eslint-disable-next-line no-await-in-loop
      const ip = await adb.shell(serial, ['ip', '-4', 'addr', 'show', 'wlan0'], { ignoreError: true });
      const addr = (/inet\s+(\d+\.\d+\.\d+\.\d+)/i.exec(ip) || [])[1] || '';
      return { ok: true, ssid: SSID, ip: addr, ms: Date.now() - started };
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(1500);
  }
  return { ok: false, ssid: SSID, error: `发起连接后 ${Math.round((Date.now() - started) / 1000)}s 没拿到 IP` };
}

module.exports = {
  AVD_HOME,
  avdIni, avdDir, exists, readConfig, writeConfig,
  panelKindOf, panelOf, applyPanel, createAvd, applyTuning, tuningFor, hostsPhysicalCores,
  shouldDisableVulkan, supportedOptions, ensureWifi,
  isRunning, pidAlive, portBusy, waitPortFree, boot, shutdown, ensurePanel, focusWindow,
};
