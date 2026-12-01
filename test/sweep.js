'use strict';
/**
 * 配置扫描：一次跑一组 AVD 配置，每项都冷启动 + 跑同一套基准。
 *
 * 为什么要这么重：模拟器慢的原因在本机可能是「核数不够」「内存太小」
 * 「面板色深」「GPU 后端」中的任意组合，单看一次结果无法归因。
 * 只有「每次只改一个变量 + 强制冷启动」才谈得上对照。
 *
 * 跑法：
 *   node test/sweep.js            # 跑内置的几组
 *   node test/sweep.js --quick    # 只跑最关键的两组
 */

const { execFileSync } = require('child_process');
const path = require('path');

const adb = require('../lib/adb');
const runtime = require('../lib/runtime');
const store = require('../lib/store');
const { bench, currentConfig } = require('./bench');
const { run, sleep } = require('../lib/ui');

const BASE_KEYS = {
  'hw.ramSize': '2G',
  'hw.cpu.ncore': '4',
  'vm.heapSize': '32M',
  'hw.lcd.depth': '16',
  'hw.gpu.mode': 'auto',
  'hw.gpu.enabled': 'yes',
};

const VARIANTS = [
  { label: '基线 2G/4核/heap32/16bit/auto', set: {} },
  { label: '8核', set: { 'hw.cpu.ncore': '8' } },
  { label: '8核 + 4G + heap512', set: { 'hw.cpu.ncore': '8', 'hw.ramSize': '4G', 'vm.heapSize': '512M' } },
  {
    label: '8核 + 4G + heap512 + 32bit',
    set: { 'hw.cpu.ncore': '8', 'hw.ramSize': '4G', 'vm.heapSize': '512M', 'hw.lcd.depth': '32' },
  },
];

// 第二轮：第一轮结论是「核数最重要、加内存反而变差」，这轮验证剩下两个变量
const CONFIRM = [
  { label: '8核/16bit（复现第一轮最优）', set: { 'hw.cpu.ncore': '8', 'hw.lcd.depth': '16' } },
  { label: '8核/32bit', set: { 'hw.cpu.ncore': '8', 'hw.lcd.depth': '32' } },
  { label: '6核/16bit', set: { 'hw.cpu.ncore': '6', 'hw.lcd.depth': '16' } },
];

/** 彻底停掉模拟器：先优雅，超时则强杀，然后等端口放开 */
async function hardKill() {
  const st = store.load();
  const pid = (st.meta || {}).emuPid;
  const serial = `emulator-${st.settings.port}`;
  await adb.dev(serial, ['emu', 'kill'], { timeout: 10000 }).catch(() => {});
  for (let i = 0; i < 40; i += 1) {
    if (!runtime.pidAlive(pid)) break;
    // eslint-disable-next-line no-await-in-loop
    await sleep(500);
  }
  if (runtime.pidAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch (_) { /* ignore */ }
  }
  await runtime.waitPortFree(st.settings.port, 30000);
  await adb.raw(['kill-server'], { timeout: 10000 }).catch(() => {});
  await adb.startServer().catch(() => {});
}

async function applyVariant(v) {
  const name = store.load().settings.avdName;
  runtime.writeConfig(name, { ...BASE_KEYS, ...v.set });
}

async function main() {
  const quick = process.argv.includes('--quick');
  const confirm = process.argv.includes('--confirm');
  const variants = confirm ? CONFIRM : (quick ? VARIANTS.slice(0, 3) : VARIANTS);
  const results = [];

  for (const v of variants) {
    process.stdout.write(`\n${'='.repeat(60)}\n${v.label}\n${'='.repeat(60)}\n`);
    await hardKill();
    await applyVariant(v);
    process.stdout.write(`配置已写入：${JSON.stringify(v.set || 'base')}\n`);

    const boot = await runtime.boot({ cold: true, onTick: (m) => process.stdout.write(`  ${m}\n`) });
    if (!boot.ok) {
      process.stdout.write(`  启动失败：${boot.error}\n`);
      results.push({ label: v.label, error: boot.error });
      continue;
    }
    process.stdout.write(`  冷启动 ${(boot.ms / 1000).toFixed(1)}s\n`);

    try {
      const r = await bench();
      const rec = { label: v.label, bootMs: boot.ms, cfg: currentConfig(), ...r, raw: undefined };
      results.push(rec);
      process.stdout.write(
        `  帧 ${r.total} | Janky ${r.janky}（${((r.janky / r.total) * 100).toFixed(1)}%）`
        + ` | p50 ${r.p50}ms p90 ${r.p90}ms p95 ${r.p95}ms\n`
        + `  停顿 MissedVsync ${r.missedVsync} | SlowUI ${r.slowUi} | SlowDraw ${r.slowDraw}\n`,
      );
    } catch (e) {
      results.push({ label: v.label, error: e.message });
      process.stdout.write(`  基准失败：${e.message}\n`);
    }
    process.stdout.write(`RESULT ${JSON.stringify(results[results.length - 1])}\n`);
  }

  process.stdout.write(`\n${'='.repeat(60)}\n汇总\n${'='.repeat(60)}\n`);
  const ok = results.filter((r) => !r.error);
  process.stdout.write(`${'配置'.padEnd(34)}${'启动'.padEnd(9)}${'p50'.padEnd(9)}${'p95'.padEnd(10)}${'Janky'}\n`);
  for (const r of results) {
    if (r.error) {
      process.stdout.write(`${r.label.padEnd(34)}失败：${r.error}\n`);
      continue;
    }
    process.stdout.write(
      `${r.label.padEnd(34)}${`${(r.bootMs / 1000).toFixed(0)}s`.padEnd(9)}`
      + `${`${r.p50}ms`.padEnd(9)}${`${r.p95}ms`.padEnd(10)}${((r.janky / r.total) * 100).toFixed(1)}%\n`,
    );
  }

  // 把最优的一组留下，并写回 AVD 配置
  const best = ok.slice().sort((a, b) => (a.janky / a.total) - (b.janky / b.total))[0];
  if (best) {
    process.stdout.write(`\n表现最好：${best.label}\n`);
    const v = variants.find((x) => x.label === best.label);
    if (v) {
      await hardKill();
      await applyVariant(v);
      process.stdout.write(`已把它的配置写回 AVD（下次 apkstart up 生效）\n`);
    }
  }
}

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`扫描失败：${e.message}\n${e.stack}\n`);
    process.exitCode = 1;
  });
}
