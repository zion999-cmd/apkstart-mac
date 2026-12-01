'use strict';
/**
 * A/B 对照：两组配置，各冷启动一次，等系统静默后测多轮取中位数。
 *
 * 为什么要这样写（第一版吃过亏）：
 *   - 冷启动后 Android 还在跑 dexopt / Play Services 初始化，这时候测出来的
 *     数字完全不可比 —— 同一组配置两次跑出 21.9% 和 49.1% 的卡顿率；
 *   - 单次测量的噪声可能比参数本身的影响还大。
 *
 * 所以：开机后先等到 guest 自己的 loadavg 降下来（=后台活干完了），
 * 再连测 3 轮，取中位数。这样才敢说「A 比 B 好」。
 *
 * 跑法：node test/ab.js
 */

const adb = require('../lib/adb');
const runtime = require('../lib/runtime');
const store = require('../lib/store');
const { bench, currentConfig } = require('./bench');
const { sleep } = require('../lib/ui');

const A = { label: 'A 4核/16bit (原默认)', set: { 'hw.cpu.ncore': '4', 'hw.lcd.depth': '16', 'hw.ramSize': '2G', 'vm.heapSize': '32M' } };
const B = { label: 'B 8核/32bit', set: { 'hw.cpu.ncore': '8', 'hw.lcd.depth': '32', 'hw.ramSize': '2G', 'vm.heapSize': '32M' } };
const ROUNDS = 3;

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

/** 等 guest 静下来：读 guest 自己的 loadavg，低于阈值再开测 */
async function settle(serial, maxMs = 120000) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < maxMs) {
    // eslint-disable-next-line no-await-in-loop
    last = await adb.shell(serial, ['cat', '/proc/loadavg'], { ignoreError: true });
    const load1 = Number((last.split(/\s+/)[0] || '99'));
    if (load1 > 0 && load1 < 1.5) return { ok: true, waiteMs: Date.now() - t0, load: load1 };
    // eslint-disable-next-line no-await-in-loop
    await sleep(5000);
  }
  return { ok: false, waiteMs: Date.now() - t0, load: last };
}

function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

async function runVariant(v) {
  process.stdout.write(`\n${'='.repeat(64)}\n${v.label}\n${'='.repeat(64)}\n`);
  await hardKill();
  runtime.writeConfig(store.load().settings.avdName, v.set);
  const boot = await runtime.boot({ cold: true });
  if (!boot.ok) {
    process.stdout.write(`启动失败：${boot.error}\n`);
    return { label: v.label, error: boot.error };
  }
  const serial = boot.serial;
  process.stdout.write(`冷启动 ${(boot.ms / 1000).toFixed(1)}s\n`);

  const st = await settle(serial);
  process.stdout.write(`静默等待 ${(st.waiteMs / 1000).toFixed(1)}s（guest loadavg ${st.load}）\n`);

  const rounds = [];
  for (let i = 0; i < ROUNDS; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const r = await bench({ serial }).catch((e) => ({ error: e.message }));
    if (r.error) {
      process.stdout.write(`  第 ${i + 1} 轮失败：${r.error}\n`);
      continue;
    }
    rounds.push(r);
    process.stdout.write(
      `  第 ${i + 1} 轮  帧 ${r.total} | Janky ${((r.janky / r.total) * 100).toFixed(1)}%`
      + ` | p50 ${r.p50}ms | p95 ${r.p95}ms | 启动 ${r.launchMs}ms\n`,
    );
    // eslint-disable-next-line no-await-in-loop
    await settle(serial, 30000);
  }

  const ok = rounds.filter((r) => !r.error);
  const summary = {
    label: v.label,
    bootMs: boot.ms,
    cfg: currentConfig(),
    reps: ok.length,
    jankPct: median(ok.map((r) => Math.round((r.janky / r.total) * 1000) / 10)),
    p50: median(ok.map((r) => r.p50)),
    p90: median(ok.map((r) => r.p90)),
    p95: median(ok.map((r) => r.p95)),
    launchMs: median(ok.map((r) => r.launchMs)),
    slowUi: median(ok.map((r) => r.slowUi)),
    slowDraw: median(ok.map((r) => r.slowDraw)),
  };
  process.stdout.write(
    `  → 中位数：Janky ${summary.jankPct}% | p50 ${summary.p50}ms | p95 ${summary.p95}ms | 启动 ${summary.launchMs}ms\n`,
  );
  return summary;
}

async function main() {
  const res = [];
  for (const v of [A, B]) res.push(await runVariant(v));

  process.stdout.write(`\n${'='.repeat(64)}\n对照结论（${ROUNDS} 轮取中位数）\n${'='.repeat(64)}\n`);
  process.stdout.write(`${'配置'.padEnd(26)}${'Janky'.padEnd(10)}${'p50'.padEnd(9)}${'p95'.padEnd(9)}${'冷启动'}\n`);
  for (const r of res) {
    if (r.error) {
      process.stdout.write(`${r.label.padEnd(26)}失败：${r.error}\n`);
      continue;
    }
    process.stdout.write(
      `${r.label.padEnd(26)}${`${r.jankPct}%`.padEnd(10)}${`${r.p50}ms`.padEnd(9)}${`${r.p95}ms`.padEnd(9)}${`${(r.bootMs / 1000).toFixed(0)}s`}\n`,
    );
  }
  process.stdout.write(`RESULT ${JSON.stringify(res)}\n`);

  const good = res.find((r) => !r.error);
  if (good) {
    await hardKill();
    runtime.writeConfig(store.load().settings.avdName, B.set);
    process.stdout.write('\n已把 8核/32bit 写回 AVD 配置（下次 apkstart up 生效）\n');
  }
}

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`对照失败：${e.message}\n${e.stack}\n`);
    process.exitCode = 1;
  });
}
