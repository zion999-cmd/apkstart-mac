'use strict';
/**
 * 性能测量的公共骨架：改配置 → 冷启动 → 等静默 → 多轮取中位数。
 *
 * 抽出来是因为 ab.js（AVD 配置对照）和 ab-vulkan.js（启动参数对照）需要
 * 完全相同的测量流程 —— 两边的「怎么测」一旦有差异，结论就没法互相印证。
 */

const adb = require('../lib/adb');
const runtime = require('../lib/runtime');
const store = require('../lib/store');
const { bench, currentConfig } = require('./bench');
const { sleep } = require('../lib/ui');

/** 彻底停掉模拟器（不保存快照），保证每次测量起点一致 */
async function hardKill() {
  const st = store.load();
  const pid = (st.meta || {}).emuPid;
  await adb.dev(`emulator-${st.settings.port}`, ['emu', 'kill'], { timeout: 10000 }).catch(() => {});
  for (let i = 0; i < 40; i += 1) {
    if (!runtime.pidAlive(pid)) break;
    // eslint-disable-next-line no-await-in-loop
    await sleep(500);
  }
  if (runtime.pidAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch (_) { /* ignore */ }
  }
  await runtime.waitPortFree(st.settings.port, 30000);
}

/**
 * 清理/预防系统的 ANR、崩溃弹框。
 *
 * 为什么必须有这一步：ANR 弹框是一个**模态窗口**，它会吃掉所有输入事件 ——
 * 滑动完全不生效，gfxinfo 显示「Total frames rendered: 0」。
 * 第一次做对照时就撞上了这个：SystemUI 在冷启动高峰 ANR，弹框一直盖在
 * 设置页上，结果测出「Janky 90%、p50 2350ms」这种完全假的数字。
 *
 * 两道处理：
 *   1. hide_error_dialogs=1 —— 让新的 ANR 根本不弹（CI 上的常规做法）；
 *   2. 已有的弹框得手动点掉（设 gate 不会让已经弹出来的自己消失）。
 */
async function clearDialogs(serial) {
  await adb.shell(serial, ['settings', 'put', 'global', 'hide_error_dialogs', '1'], { ignoreError: true });

  let dismissed = 0;
  for (let i = 0; i < 4; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const win = await adb.shell(serial, ['dumpsys', 'window', 'windows'], { ignoreError: true, timeout: 30000 });
    const hit = /Application Not Responding:|Application Error:|isn't responding/i.test(win);
    if (!hit) break;
    // BACK 对 ANR 对话框有效；不行再试右下「等待」按钮的常见位置
    // eslint-disable-next-line no-await-in-loop
    await adb.shell(serial, ['input', 'keyevent', 'KEYCODE_BACK'], { ignoreError: true });
    // eslint-disable-next-line no-await-in-loop
    await sleep(600);
    dismissed += 1;
  }
  return dismissed;
}

/** 当前有没有阻塞式弹框（用来判定测量数据是否可信） */
async function hasBlocker(serial) {
  const win = await adb.shell(serial, ['dumpsys', 'window', 'windows'], { ignoreError: true, timeout: 30000 });
  return /Application Not Responding:|Application Error:|isn't responding/i.test(win);
}

/**
 * 采一次 /proc/stat，返回各 CPU 时间累计值（jiffies）。
 */
async function cpuStat(serial) {
  const out = await adb.shell(serial, ['cat', '/proc/stat'], { ignoreError: true });
  const line = out.split('\n').find((l) => /^cpu\s/.test(l));
  if (!line) return null;
  const v = line.trim().split(/\s+/).slice(1).map(Number);
  const [user, nice, system, idle, iowait, irq, softirq, steal] = v;
  const total = v.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  return {
    total,
    idle: (idle || 0) + (iowait || 0),
    // 把 system/irq 单列出来：开机期它们很高，正是我们要等的「后台在干活」
    sys: (system || 0) + (irq || 0) + (softirq || 0),
    user: (user || 0) + (nice || 0),
  };
}

/**
 * 用两次 /proc/stat 的差值算真实忙碌百分比。
 *
 * 为什么不用 loadavg：Android 上 loadavg 会把大量 D 状态（不可中断睡眠）线程
 * 算进去，实测出现过 loadavg 5.94 而 top 显示 792% idle 的矛盾。
 * 拿 loadavg 当「静默了没」的判据，要么永远不收敛、要么一开机就误判通过。
 */
async function busyPercent(serial, windowMs = 5000) {
  const a = await cpuStat(serial);
  // eslint-disable-next-line no-await-in-loop
  await sleep(windowMs);
  const b = await cpuStat(serial);
  if (!a || !b) return null;
  const dt = b.total - a.total;
  const di = b.idle - a.idle;
  if (dt <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((1 - di / dt) * 100)));
}

/**
 * 等 guest 静默。
 *
 * 判据是「CPU 忙碌率连续多次低于阈值」，而不是 loadavg。两个坑（都真实踩过）：
 *   1. 冷启动后 dexopt / Play Services 还在抢 CPU，测出来的数字完全不可比
 *      （同一配置两次能差 20 个百分点）；
 *   2. 刚开机时任何瞬时指标都会骗人，必须「连续多次低于阈值」。
 */
async function settle(serial, opts = {}) {
  const maxMs = opts.maxMs || 240000;
  const minWaitMs = opts.minWaitMs ?? 30000;
  const needStreak = opts.needStreak ?? 3;
  const threshold = opts.threshold ?? 25;   // 忙碌率 < 25% 就算静默
  const t0 = Date.now();
  let streak = 0;
  let last = null;

  while (Date.now() - t0 < maxMs) {
    // eslint-disable-next-line no-await-in-loop
    const busy = await busyPercent(serial, 5000);
    last = busy;
    const waitedLongEnough = Date.now() - t0 >= minWaitMs;
    if (busy !== null && waitedLongEnough && busy < threshold) {
      streak += 1;
      if (streak >= needStreak) return { ok: true, waiteMs: Date.now() - t0, busy, streak };
    } else {
      streak = 0;
    }
  }
  return { ok: false, waiteMs: Date.now() - t0, busy: last, streak };
}

function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

/**
 * 测一组配置。
 * @param {string} label
 * @param {{ config?: object, engine?: object, rounds?: number }} o
 *        config 写进 AVD 的 config.ini；engine 写进 settings.engine（启动参数层）
 */
async function measure(label, o = {}) {
  const rounds = o.rounds || 3;
  process.stdout.write(`\n${'='.repeat(64)}\n${label}\n${'='.repeat(64)}\n`);

  await hardKill();
  if (o.config) {
    const name = store.load().settings.avdName;
    runtime.writeConfig(name, o.config);
  }
  if (o.engine) store.updateSettings({ engine: o.engine });

  const boot = await runtime.boot({ cold: true, onTick: (m) => process.stdout.write(`  ${m}\n`) });
  if (!boot.ok) {
    process.stdout.write(`  启动失败：${boot.error}\n`);
    return { label, error: boot.error };
  }
  const serial = boot.serial;
  process.stdout.write(`  冷启动 ${(boot.ms / 1000).toFixed(1)}s\n`);

  const st = await settle(serial);
  process.stdout.write(`  静默 ${(st.waiteMs / 1000).toFixed(1)}s（CPU 忙碌 ${st.busy ?? '?'}%）${st.ok ? '' : ' — 未收敛，仍继续'}\n`);
  const dismissed = await clearDialogs(serial);
  if (dismissed) process.stdout.write(`  清掉 ${dismissed} 个阻塞弹框（ANR/崩溃）\n`);

  const got = [];
  // 先跑一轮预热并不计入结果。
  //
  // 为什么：实测同一次测量里三轮依次是 18.4% → 13.5% → 8.7%，单调变好 ——
  // 这说明系统还在热起来（页面缓存、JIT、GPU 纹理），首轮不能算数。
  // 之前的 21.9% / 49.1% 差异很大一部分也是这个原因。
  if (o.warmup !== false) {
    // eslint-disable-next-line no-await-in-loop
    const w = await bench({ serial }).catch(() => null);
    if (w && !w.error) {
      process.stdout.write(`  预热  Janky ${((w.janky / w.total) * 100).toFixed(1)}%（不计入）\n`);
    }
    // eslint-disable-next-line no-await-in-loop
    await settle(serial, { maxMs: 60000, minWaitMs: 0, needStreak: 2 });
  }

  for (let i = 0; i < rounds; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const r = await bench({ serial }).catch((e) => ({ error: e.message }));
    if (r.error) {
      process.stdout.write(`  第 ${i + 1} 轮失败：${r.error}\n`);
      continue;
    }
    got.push(r);
    process.stdout.write(
      `  第 ${i + 1} 轮  帧 ${r.total} | Janky ${((r.janky / r.total) * 100).toFixed(1)}%`
      + ` | p50 ${r.p50}ms | p95 ${r.p95}ms | 启动 ${r.launchMs}ms\n`,
    );
    // eslint-disable-next-line no-await-in-loop
    await settle(serial, { maxMs: 60000, minWaitMs: 0, needStreak: 2 });
  }

  const summary = {
    label,
    bootMs: boot.ms,
    cfg: currentConfig(),
    engine: store.load().settings.engine,
    reps: got.length,
    jankPct: median(got.map((r) => Math.round((r.janky / r.total) * 1000) / 10)),
    p50: median(got.map((r) => r.p50)),
    p90: median(got.map((r) => r.p90)),
    p95: median(got.map((r) => r.p95)),
    launchMs: median(got.map((r) => r.launchMs)),
    slowUi: median(got.map((r) => r.slowUi)),
    slowDraw: median(got.map((r) => r.slowDraw)),
  };
  process.stdout.write(`  → 中位数：Janky ${summary.jankPct}% | p50 ${summary.p50}ms | p95 ${summary.p95}ms\n`);
  return summary;
}

/** 打印对照表 */
function report(results, title) {
  process.stdout.write(`\n${'='.repeat(64)}\n${title}\n${'='.repeat(64)}\n`);
  process.stdout.write(`${'配置'.padEnd(30)}${'Janky'.padEnd(10)}${'p50'.padEnd(9)}${'p95'.padEnd(9)}${'冷启动'}\n`);
  for (const r of results) {
    if (r.error) {
      process.stdout.write(`${r.label.padEnd(30)}失败：${r.error}\n`);
      continue;
    }
    process.stdout.write(
      `${r.label.padEnd(30)}${`${r.jankPct}%`.padEnd(10)}${`${r.p50}ms`.padEnd(9)}`
      + `${`${r.p95}ms`.padEnd(9)}${`${(r.bootMs / 1000).toFixed(0)}s`}\n`,
    );
  }
  process.stdout.write(`RESULT ${JSON.stringify(results)}\n`);
}

module.exports = { measure, report, hardKill, settle, median, clearDialogs, hasBlocker, busyPercent, cpuStat };
