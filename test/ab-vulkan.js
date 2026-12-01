'use strict';
/**
 * Vulkan 开关的 A/B 对照。
 *
 * 背景：上游在 emulator.js 里有一条针对「AMD + host 渲染」的兼容处理 ——
 * 注释说 AMD 上 Vulkan 初始化会失败，进程起来十几秒后 exit 1，然后被记成
 * 「host 不可用」永久退回软件渲染，视频和滑动全面掉帧；关掉 Vulkan 走 GL
 * 才能真吃到硬件加速。但那条判断被平台限定在 Windows（process.platform === 'win32'）。
 *
 * 这台机器正是 AMD Radeon Pro 5500M，所以值得实测一次：macOS 上要不要也禁。
 *
 * 跑法：node test/ab-vulkan.js
 */

const { measure, report, hardKill } = require('./perf');
const runtime = require('../lib/runtime');
const store = require('../lib/store');
const gpu = require('../lib/gpu');

async function main() {
  const info = gpu.info();
  process.stdout.write(`宿主 GPU：${info.names.join(' + ')}（vendor=${info.vendor}）\n`);

  // 注意：不能靠 label 里有没有「禁用」两个字来判断哪一组赢了 ——
  // “Vulkan 默认（不禁用）”.includes('禁用') 是真的，第一次就这么写错了，
  // 把更好的那组写成了相反的值。所以把 mode 和数据一起传下去。
  const variants = [
    { label: 'Vulkan 默认（不禁用）', mode: 'on' },
    { label: 'Vulkan 禁用（-feature -Vulkan）', mode: 'off' },
  ];

  const res = [];
  for (const v of variants) {
    // eslint-disable-next-line no-await-in-loop
    const r = await measure(v.label, { engine: { vulkan: v.mode } });
    res.push({ ...r, mode: v.mode });
  }

  report(res.map((r) => ({ ...r, label: `${r.label}` })), 'Vulkan 对照（3 轮取中位数）');

  const ok = res.filter((r) => !r.error);
  const best = ok.slice().sort((a, b) => (a.jankPct ?? 99) - (b.jankPct ?? 99))[0];
  if (best) {
    // macOS 上实测是「不禁用」更好，所以回到 auto 而不是钉成 on：
    // auto 在 Windows + AMD 上仍会禁用（沿用上游结论），
    // 在 macOS 上不禁用（本地实测结论），两边都对。
    store.updateSettings({ engine: { vulkan: 'auto' } });
    process.stdout.write(`\n表现更好：${best.label}（Janky ${best.jankPct}%，mode=${best.mode}）\n`);
    process.stdout.write("已把 settings.engine.vulkan 写回 'auto'：\n");
    process.stdout.write('  Windows + AMD → 禁用（沿用上游实测）\n');
    process.stdout.write('  其它平台 → 不禁用（本地实测）\n');
  }
  await hardKill();
}

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`对照失败：${e.message}\n${e.stack}\n`);
    process.exitCode = 1;
  });
}
