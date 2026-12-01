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

/** 安装 APK；返回 { ok, stdout, message } */
async function install(serial, apkPath, opts = {}) {
  const args = ['install'];
  if (opts.replace !== false) args.push('-r');
  // -g：装完直接把运行时权限授予，避免首次启动卡在系统授权框
  if (opts.grant !== false) args.push('-g');
  // 测试包要显式 -t 才装得进去
  if (opts.testOnly) args.push('-t');
  if (opts.downgrade) args.push('-d');
  args.push(apkPath);
  const r = await dev(serial, args, { timeout: opts.timeout || 180000 });
  const text = `${r.stdout}\n${r.stderr}`.trim();
  return {
    ok: r.code === 0 && !/Failure/i.test(text),
    code: r.code,
    stdout: r.stdout,
    stderr: r.stderr,
    message: text.split('\n').filter(Boolean).pop() || '',
  };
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

module.exports = {
  DEFAULT_SERIAL,
  adbPath, raw, dev, shell, getProp, devices, startServer,
  waitForBoot, install, amStart, hasPackage, emuKill,
};
