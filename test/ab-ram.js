'use strict';
/**
 * guest 内存的 A/B 对照：2G vs 4G。
 *
 * 为什么值得重测一次：第一轮扫描里「4G 比 2G 更卡」，但那个结论是在
 * 「冷启动后立刻测 + 没有处理 ANR 弹框」的情况下得出的 —— 实测抓到过
 * SystemUI 在 2G 下 ANR（弹框挡住输入，测出 Janky 90% 的假数据）。
 * 也就是说当时的对照本身不干净。
 *
 * 这次加了：等 guest 静默、关掉/清掉 ANR 弹框、多轮取中位数。
 *
 * 跑法：node test/ab-ram.js
 */

const { measure, report, hardKill } = require('./perf');
const gadb = require('../lib/adb');
const runtime = require('../lib/runtime');
const store = require('../lib/store');

/** 顺便量一下 guest 内部的 swap 使用量：2G 下换页很凶，这是「卡」的直接线索 */
async function guestMem(serial) {
  const out = await gadb.shell(serial, ['cat', '/proc/meminfo'], { ignoreError: true });
  const get = (k) => {
    const m = new RegExp(`${k}:\\s+(\\d+) kB`).exec(out);
    return m ? Math.round(Number(m[1]) / 1024) : null;
  };
  const swap = await gadb.shell(serial, ['cat', '/proc/swaps'], { ignoreError: true });
  const usedSwap = /\/dev\/block\/zram0\s+\d+\s+(\d+)/.exec(swap);
  return {
    totalMB: get('MemTotal'),
    availMB: get('MemAvailable'),
    swapUsedMB: usedSwap ? Math.round(Number(usedSwap[1]) / 1024) : null,
  };
}

async function main() {
  const variants = [
    { label: '2G (2048)', ram: 2048 },
    { label: '4G (4096)', ram: 4096 },
  ];

  const res = [];
  for (const v of variants) {
    // eslint-disable-next-line no-await-in-loop
    const r = await measure(v.label, { config: { 'hw.ramSize': String(v.ram) }, rounds: 3 });
    if (!r.error) {
      // 补一次 guest 内存快照（在静默之后、测完的状态下）
      try {
        // eslint-disable-next-line no-await-in-loop
        const running = await runtime.isRunning();
        if (running.running) {
          // eslint-disable-next-line no-await-in-loop
          const mem = await guestMem(`emulator-${store.load().settings.port}`);
          r.guestMem = mem;
          process.stdout.write(`  guest 内存：${mem.totalMB}MB 总量 / 剩 ${mem.availMB}MB / swap 用了 ${mem.swapUsedMB}MB\n`);
        }
      } catch (_) { /* 拿不到就算了 */ }
    }
    res.push(r);
  }

  report(res, '内存对照（3 轮取中位数）');

  for (const r of res) {
    if (r.error || !r.guestMem) continue;
    process.stdout.write(`  ${r.label}: swap 占用 ${r.guestMem.swapUsedMB}MB\n`);
  }

  // 回到 2G 默认（这是我们目前的保守选择；宿主内存充裕时用户可以自己调大）
  await hardKill();
  const name = store.load().settings.avdName;
  runtime.writeConfig(name, { 'hw.ramSize': '2048' });
  process.stdout.write('\n已恢复 hw.ramSize = 2048\n');
}

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`对照失败：${e.message}\n${e.stack}\n`);
    process.exitCode = 1;
  });
}
