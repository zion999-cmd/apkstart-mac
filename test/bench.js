'use strict';
/**
 * 性能基准：用同一套动作量出「卡不卡」。
 *
 * 为什么不用「感觉快了」来判断：模拟器卡顿有至少三种来源（软件渲染 / 加速器没生效 /
 * 给的内存太少），每种对应完全不同的修法。不量的话很容易改了一堆没用的参数、
 * 或者把「重启后恰好不卡」误当成优化有效。
 *
 * 指标取自 Android 自己的 gfxinfo（应用真实渲染耗时）：
 *   - Janky%（超过 16.67ms 一帧的比例）
 *   - 50/90/95/99 分位帧耗时（看尾部有多长）
 *   - Slow UI thread / Missed Vsync 计数（能区分「UI 线程堵」还是「渲染慢」）
 *
 * 跑法：
 *   node test/bench.js                # 用当前配置量一次
 *   node test/bench.js --label 基线    # 打标签，便于对比
 */

const path = require('path');

const adb = require('../lib/adb');
const runtime = require('../lib/runtime');
const store = require('../lib/store');

const SERIAL = () => `emulator-${store.load().settings.port}`;
const PKG = 'com.android.settings';
const SWIPES = 10;

/** 读真实面板尺寸：滑动的坐标必须跟着方向走，写死竖屏会让滑动落到屏幕外 */
async function screenSize(serial) {
  const out = await adb.shell(serial, ['wm', 'size'], { ignoreError: true });
  const over = /Override size:\s*(\d+)x(\d+)/.exec(out);
  const phys = /Physical size:\s*(\d+)x(\d+)/.exec(out);
  const m = over || phys;
  if (!m) return { w: 720, h: 1280 };
  return { w: Number(m[1]), h: Number(m[2]) };
}

function parseGfxinfo(text) {
  const num = (re) => {
    const m = re.exec(text);
    return m ? Number(m[1].replace(/,/g, '')) : null;
  };
  return {
    total: num(/Total frames rendered:\s*(\d+)/),
    janky: num(/Janky frames:\s*(\d+)/),
    jankyPct: num(/Janky frames:\s*(\d+)\s*\(([\d.]+)%\)/),
    p50: num(/50th percentile:\s*(\d+)ms/),
    p90: num(/90th percentile:\s*(\d+)ms/),
    p95: num(/95th percentile:\s*(\d+)ms/),
    p99: num(/99th percentile:\s*(\d+)ms/),
    missedVsync: num(/Number Missed Vsync:\s*(\d+)/),
    slowUi: num(/Number Slow UI thread:\s*(\d+)/),
    slowDraw: num(/Number Slow issue draw commands:\s*(\d+)/),
    slowUpload: num(/Number Slow bitmap uploads:\s*(\d+)/),
  };
}

/** 让屏幕稳定下来（设置页每次打开位置不同，先回顶部） */
async function normalize(serial, size) {
  const cx = Math.round(size.w / 2);
  for (let i = 0; i < 12; i += 1) {
    // 从 20% 往 80% 拉 = 回到列表顶部
    // eslint-disable-next-line no-await-in-loop
    await adb.shell(serial, ['input', 'swipe', String(cx), String(Math.round(size.h * 0.2)),
      String(cx), String(Math.round(size.h * 0.8)), '100'], { ignoreError: true });
  }
}

async function bench(opts = {}) {
  const serial = opts.serial || SERIAL();
  const running = await runtime.isRunning();
  if (!running.running) throw new Error('模拟器没在跑，先 apkstart up');

  // ANR / 崩溃弹框是模态窗口，会吃掉所有输入事件，导致「一帧都没采到」。
  // 先关掉它们的弹出开关，再清掉已经弹出来的（见 test/perf.js 的 clearDialogs）。
  await adb.shell(serial, ['settings', 'put', 'global', 'hide_error_dialogs', '1'], { ignoreError: true });
  for (let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const win = await adb.shell(serial, ['dumpsys', 'window', 'windows'], { ignoreError: true, timeout: 30000 });
    if (!/Application Not Responding:|Application Error:|isn't responding/i.test(win)) break;
    // eslint-disable-next-line no-await-in-loop
    await adb.shell(serial, ['input', 'keyevent', 'KEYCODE_BACK'], { ignoreError: true });
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 600));
  }

  // 「没采到帧」通常是滑动恰好落在动画间隙 / 应用刚切回前台，不是真的崩了。
  // 重试两次再报错，否则一次抖动就会把一整轮测量作废（实测发生过）。
  const attempts = opts.attempts || 3;
  let lastError = null;
  for (let a = 0; a < attempts; a += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await benchOnce(serial);
    } catch (e) {
      lastError = e;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastError;
}

async function benchOnce(serial) {
  // 1) 冷启动耗时：先 force-stop，再 am start，量到窗口出现
  await adb.shell(serial, ['am', 'force-stop', PKG], { ignoreError: true });
  const t0 = Date.now();
  await adb.amStart(serial, `${PKG}/.Settings`);
  let appeared = null;
  for (let i = 0; i < 200; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const top = await adb.shell(serial, ['dumpsys', 'activity', 'activities'], { ignoreError: true, timeout: 15000 });
    if (new RegExp(`${PKG}/\\.[A-Za-z.]*Settings`).test(top.split('topResumedActivity')[1] || top)) {
      appeared = Date.now() - t0;
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 100));
  }
  const launchMs = appeared || Date.now() - t0;

  // 2) 帧统计：先清空历史，再做固定数量的滑动
  const size = await screenSize(serial);
  await new Promise((r) => setTimeout(r, 1500));
  await normalize(serial, size);
  await adb.shell(serial, ['dumpsys', 'gfxinfo', PKG, 'reset'], { ignoreError: true });
  await new Promise((r) => setTimeout(r, 500));

  const cx = Math.round(size.w / 2);
  const y1 = Math.round(size.h * 0.75);
  const y2 = Math.round(size.h * 0.22);
  for (let i = 0; i < SWIPES; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await adb.shell(serial, ['input', 'swipe', String(cx), String(y1), String(cx), String(y2), '110'], { ignoreError: true });
  }
  await new Promise((r) => setTimeout(r, 800));

  const raw = await adb.shell(serial, ['dumpsys', 'gfxinfo', PKG], { ignoreError: true, timeout: 30000 });
  const stats = parseGfxinfo(raw);
  // total=0 时各分位是占位值（4950ms），不能当数据用
  if (!stats.total) {
    throw new Error(`没采到帧（面板 ${size.w}x${size.h}）。滑动可能落在屏幕外，或应用不是前台`);
  }
  return { launchMs, size, ...stats, raw };
}
/** 当前 AVD 的关键配置，方便和结果一起记录 */
function currentConfig() {
  const name = store.load().settings.avdName;
  const cfg = runtime.readConfig(name);
  return {
    ram: cfg['hw.ramSize'],
    cores: cfg['hw.cpu.ncore'],
    heap: cfg['vm.heapSize'],
    panel: `${cfg['hw.lcd.width']}x${cfg['hw.lcd.height']}`,
    gpu: cfg['hw.gpu.mode'],
  };
}

async function main() {
  const label = process.argv.find((a) => a.startsWith('--label='))?.split('=')[1] || '';
  const r = await bench();
  const cfg = currentConfig();

  const lines = [
    '',
    `基准结果${label ? `（${label}）` : ''}`,
    `  配置        RAM ${cfg.ram} | ${cfg.cores} 核 | heap ${cfg.heap} | 面板 ${cfg.panel} | GPU ${cfg.gpu}`,
    `  冷启动到窗口  ${r.launchMs} ms`,
    `  帧数        ${r.total ?? '?'}（${SWIPES} 次滑动）`,
    `  Janky       ${r.janky ?? '?'} 帧${r.jankyPct === null ? '' : `（${((r.janky || 0) / (r.total || 1) * 100).toFixed(1)}%）`}`,
    `  分位        p50 ${r.p50}ms | p90 ${r.p90}ms | p95 ${r.p95}ms | p99 ${r.p99}ms`,
    `  停顿来源    MissedVsync ${r.missedVsync} | SlowUI ${r.slowUi} | SlowDraw ${r.slowDraw} | SlowUpload ${r.slowUpload}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n\n`);
  // 给脚本化对比用的机器可读一行
  process.stdout.write(`RESULT ${JSON.stringify({ label, cfg, ...r, raw: undefined })}\n`);
}

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`基准失败：${e.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { bench, parseGfxinfo, currentConfig };
