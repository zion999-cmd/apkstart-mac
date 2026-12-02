'use strict';
/**
 * adb 薄封装。
 *
 * 所有对安卓的操作都走这里，所以运行时换掉（真机 / 别的模拟器 / 云机）时
 * 上层逻辑完全不用动 —— 这也是上游 engine.js 能保持平台无关的原因。
 */

const sdk = require('./sdk');
const { run } = require('./ui');

const DEFAULT_SERIAL = 'emulator-5554';

function adbPath() {
  const p = sdk.sdk().adb;
  if (!p) throw new Error('没有找到 adb，请先跑 `apkstart doctor`');
  return p;
}

/** 不带 -s 的 adb 命令（server 管理、devices 等） */
function raw(args, opts = {}) {
  return run(adbPath(), args, opts);
}

/** 绑定 serial 的 adb 命令 */
function dev(serial, args, opts = {}) {
  return run(adbPath(), ['-s', serial || DEFAULT_SERIAL, ...args], opts);
}

/**
 * adb shell。args 直接跟在 shell 后面（adb 会自己拼成一条命令）。
 * @returns {Promise<string>} 已 trim 的 stdout
 */
async function shell(serial, args, opts = {}) {
  const r = await dev(serial, ['shell', ...args], { timeout: opts.timeout || 20000 });
  if (r.code !== 0 && !opts.ignoreError) {
    const msg = (r.stderr || r.stdout || '').trim();
    if (msg && !/warning:/i.test(msg)) throw new Error(`adb shell 失败：${args.join(' ')}${msg ? `\n${msg}` : ''}`);
  }
  return r.stdout.replace(/\r/g, '').trim();
}

async function getProp(serial, name) {
  return shell(serial, ['getprop', name], { ignoreError: true });
}

/** 当前已连接的设备，返回 [{ serial, state }] */
async function devices() {
  const r = await raw(['devices']);
  const lines = r.stdout.split('\n').slice(1);
  const out = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    const [serial, state] = t.split(/\s+/);
    if (serial && state) out.push({ serial, state });
  }
  return out;
}

async function startServer() {
  return raw(['start-server'], { timeout: 15000 });
}

/**
 * 等到某台设备变成 device 状态并开机完成。
 * @param {object} o { serial, timeout, onTick }
 */
async function waitForBoot(o = {}) {
  const serial = o.serial || DEFAULT_SERIAL;
  const timeout = o.timeout || 240000;
  const started = Date.now();
  let seen = false;
  while (Date.now() - started < timeout) {
    const list = await devices();
    const hit = list.find((d) => d.serial === serial);
    if (hit && hit.state === 'device') {
      if (!seen) {
        seen = true;
        if (o.onTick) o.onTick('adb 已连上，等待开机完成');
      }
      const booted = await getProp(serial, 'sys.boot_completed');
      if (booted === '1') return { ok: true, serial, ms: Date.now() - started };
    } else if (o.onTick) {
      o.onTick(hit ? `设备状态 ${hit.state}` : '等待模拟器连上 adb');
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 2000));
  }
  return { ok: false, serial, ms: Date.now() - started };
}

/**
 * 确保 adbd 以 root 身份运行。
 *
 * 为什么需要：`cmd wifi connect-network` 在 shell uid(2000) 下会抛
 *   java.lang.SecurityException: Uid 2000 does not have access to connect-network
 * 也就是说「自动连虚拟 WiFi」这件事必须有 root。
 *
 * google_apis 镜像允许 adb root；google_apis_playstore 镜像禁止
 * （报 “cannot run as root in production builds”），那种情况下只能降级。
 */
async function ensureRoot(serial, opts = {}) {
  const uidOf = async () => {
    const r = await dev(serial, ['shell', 'id', '-u'], { timeout: 15000 });
    return String(r.stdout || '').trim();
  };
  if (await uidOf() === '0') return { ok: true, root: true, already: true };

  const r = await dev(serial, ['root'], { timeout: 25000 });
  const text = `${r.stdout}${r.stderr}`;
  if (/cannot run as root|cannot run as root in production builds/i.test(text)) {
    return { ok: false, root: false, error: '这个镜像不允许 adb root（playstore 镜像的限制）' };
  }

  // adb root 会重启 adbd，连接会瞬断，所以重试到能应答为止
  const started = Date.now();
  while (Date.now() - started < (opts.timeout || 20000)) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((res) => setTimeout(res, 1200));
    // eslint-disable-next-line no-await-in-loop
    const u = await uidOf().catch(() => '');
    if (u === '0') return { ok: true, root: true };
  }
  return { ok: false, root: false, error: 'adb root 后 adbd 未恢复' };
}

/**
 * 安装 APK；返回 { ok, stdout, message }
 *
 * 对**瞬时错误**做重试：刚重启完的模拟器上，PackageManagerService 可能在初始化中途
 * 拒绝请求，报 `Failure calling service package: Broken pipe` 或
 * `Can't find service: package`。这不是 APK 的问题，重试一次就好 ——
 * 不重试的后果是用户双击 APK 后看到「安装失败」，而其实什么都没错。
 * 真正的失败（INSTALL_FAILED_*）不重试，直接返回。
 */
async function install(serial, apkPath, opts = {}) {
  const args = ['install'];
  if (opts.replace !== false) args.push('-r');
  // -g：装完直接把运行时权限授予，避免首次启动卡在系统授权框
  if (opts.grant !== false) args.push('-g');
  // 测试包要显式 -t 才装得进去
  if (opts.testOnly) args.push('-t');
  if (opts.downgrade) args.push('-d');
  args.push(apkPath);

  const attempts = opts.attempts || 3;
  let last = null;
  for (let i = 0; i < attempts; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const r = await dev(serial, args, { timeout: opts.timeout || 180000 });
    const text = `${r.stdout}\n${r.stderr}`.trim();
    const transient = /Broken pipe|Can't find service|dead object|Service not found|error: closed/i.test(text);
    last = {
      ok: r.code === 0 && !/Failure/i.test(text),
      code: r.code,
      stdout: r.stdout,
      stderr: r.stderr,
      message: text.split('\n').filter(Boolean).pop() || '',
      attempts: i + 1,
    };
    if (last.ok) return last;
    if (!transient) return last;   // 真失败，不重试
    // eslint-disable-next-line no-await-in-loop
    await new Promise((res) => setTimeout(res, 3000));
  }
  return last;
}

/** 启动 Activity；component 形如 com.foo/.Main */
async function amStart(serial, component, opts = {}) {
  const args = ['am', 'start', '-n', component];
  if (opts.flags) args.push(...opts.flags);
  return dev(serial, ['shell', ...args], { timeout: 20000 });
}

/** 包是不是已经装在这台设备上 */
async function hasPackage(serial, pkg) {
  const r = await dev(serial, ['shell', 'pm', 'path', pkg], { ignoreError: true });
  return /package:/i.test(r.stdout || '');
}

async function emuKill(serial) {
  return dev(serial, ['emu', 'kill'], { timeout: 15000 });
}

/**
 * 等到系统「真的能用了」。
 *
 * 为什么不能只看 sys.boot_completed：
 * 实测面板切换重启后，boot_completed 早就置 1，但 Launcher 还没起来，
 * 前台是 com.android.settings/.FallbackHome（开机过渡页）。这时候跑 am start，
 * 应用确实起来了，但紧接着 Launcher 起完抢走前台 —— 用户看到的现象就是
 * 「双击了 .app，但应用没出来」。
 *
 * 所以要多等一步：前台离开 FallbackHome、并且 package 服务可用了。
 */
async function waitForReady(o = {}) {
  const serial = o.serial || DEFAULT_SERIAL;
  const timeout = o.timeout || 90000;
  const started = Date.now();
  while (Date.now() - started < timeout) {
    // 两项都满足才算就绪：package 服务在、前台不是 FallbackHome
    // eslint-disable-next-line no-await-in-loop
    const svc = await run(adbPath(), ['-s', serial, 'shell', 'service', 'check', 'package'], { timeout: 15000 });
    const svcOk = /found/i.test(`${svc.stdout}${svc.stderr}`) && !/not found/i.test(`${svc.stdout}${svc.stderr}`);
    if (svcOk) {
      // service check 只证明「服务已注册」，不代表它已经能应答。
      // 这里用一次真实的查询去验：pm path android（android 是系统包，必然存在）。
      // 实测：只看 service check 会在 PackageManagerService 还在初始化时就放行，
      // 随后 adb install 报 `Failure calling service package: Broken pipe`。
      // eslint-disable-next-line no-await-in-loop
      const probe = await run(adbPath(), ['-s', serial, 'shell', 'pm', 'path', 'android'], { timeout: 20000 });
      const pmOk = /package:/i.test(probe.stdout);
      if (pmOk) {
        // eslint-disable-next-line no-await-in-loop
        const top = await run(adbPath(), ['-s', serial, 'shell', 'dumpsys', 'activity', 'activities'], { timeout: 30000 });
        const isnfallback = /topResumedActivity=[^\n]*FallbackHome/i.test(top.stdout);
        const hasTop = /topResumedActivity=\S/i.test(top.stdout);
        if (hasTop && !isnfallback) {
          return { ok: true, ms: Date.now() - started };
        }
        if (o.onTick) o.onTick(isnfallback ? '系统还在开机过渡页' : '等待前台 Activity');
      } else if (o.onTick) {
        o.onTick('等待 PackageManager 就绪');
      }
    } else if (o.onTick) {
      o.onTick('等待 package 服务就绪');
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 2000));
  }
  return { ok: false, ms: Date.now() - started };
}

/**
 * 等 guest 真的能上网。
 *
 * 为什么需要：`boot_completed=1` + 前台 Activity 就绪之后，**网络还可能要再等 20~30 秒**。
 * 实测：模拟器刚起来时 `ping www.baidu.com` 失败、`Active default network` 都不存在；
 * 半分钟后就正常了（48ms）。如果不等就在这个窗口里打开应用，
 * 用户看到的就是「应用报网络错误」——和「模拟器没网」是一模一样的现象。
 *
 * 两级探测：
 *   1. 用 IP  ping（223.5.5.5）证明路由通了；
 *   2. 用域名 ping（www.baidu.com）证明 DNS 通了。
 * 两级都过才算好 —— 只查 IP 会漏掉「有路由但 DNS 没起」的情况（最常见）。
 *
 * 宿主本来就没网时不报错，只是返回 ok:false，上层不阻断开机。
 */
async function waitForNetwork(serial, opts = {}) {
  const timeout = opts.timeout || 60000;
  const started = Date.now();
  let lastSeen = '';
  // 允许宿主机本身就不能上网：连续探测失败只说明「现在还不通」，不证明「永远不通」，
  // 所以循环到超时为止，但不抛错。
  while (Date.now() - started < timeout) {
    // eslint-disable-next-line no-await-in-loop
    const ip = await run(adbPath(), ['-s', serial, 'shell', 'ping', '-c', '1', '-W', '2', '223.5.5.5'], { timeout: 12000 });
    const hasIp = /1 (packets )?received/i.test(`${ip.stdout}`);
    if (hasIp) {
      // eslint-disable-next-line no-await-in-loop
      const dns = await run(adbPath(), ['-s', serial, 'shell', 'ping', '-c', '1', '-W', '3', 'www.baidu.com'], { timeout: 15000 });
      const hasDns = /1 (packets )?received/i.test(`${dns.stdout}`);
      if (hasDns) return { ok: true, ms: Date.now() - started };
      lastSeen = '路由通了，但 DNS 还没就绪';
    } else {
      lastSeen = '还没有默认网络';
    }
    if (opts.onTick) opts.onTick(lastSeen);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 3000));
  }
  return { ok: false, ms: Date.now() - started, reason: lastSeen };
}

module.exports = {
  DEFAULT_SERIAL,
  adbPath, raw, dev, shell, getProp, devices, startServer,
  waitForBoot, waitForReady, waitForNetwork, install, amStart, hasPackage, emuKill, ensureRoot,
};
