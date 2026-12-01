'use strict';
/**
 * 宿主 GPU 探测。
 *
 * 为什么需要：
 *   - 上游有一处针对 **AMD + host GPU** 的兼容处理（见 runtime.js 里 Vulkan 的注释），
 *     逻辑本身要先知道「显卡是谁家的」；
 *   - 有些机器是双 GPU（这台 MacBook Pro 16,1 就是 Intel UHD 630 + AMD 5500M），
 *     模拟器会走独显，宿主的「自动切换显卡」会让 emulator 进程一直挂在独显上。
 *
 * 用 ioreg 而不是 system_profiler：前者是毫秒级的，后者要 0.7~1 秒，
 * 而这段代码在每次开机的路径上。
 */

const { execFileSync } = require('child_process');

let cache = null;

function readWithSystemProfiler() {
  try {
    const out = execFileSync('/usr/sbin/system_profiler', ['SPDisplaysDataType'], {
      encoding: 'utf8', timeout: 15000,
    });
    const names = [];
    for (const m of out.matchAll(/Chipset Model:\s*(.+)/g)) names.push(m[1].trim());
    return names;
  } catch (_) {
    return [];
  }
}

function vendorOf(name) {
  const s = String(name).toLowerCase();
  if (/radeon|amd|ati|firepro/.test(s)) return 'amd';
  if (/nvidia|geforce|quadro/.test(s)) return 'nvidia';
  if (/apple\s*m\d|apple\s*gpu/.test(s)) return 'apple';
  if (/intel/.test(s)) return 'intel';
  return 'unknown';
}

/** 多张卡时取「厂商优先级」最高的那张：独显 > 核显 > 未知 */
function pickVendor(names) {
  const rank = { amd: 4, nvidia: 4, apple: 3, intel: 1, unknown: 0 };
  let best = 'unknown';
  for (const n of names) {
    const v = vendorOf(n);
    if (rank[v] > rank[best]) best = v;
  }
  return best;
}

/**
 * @returns {{ names: string[], vendor: string, hasDiscrete: boolean, source: string }}
 */
function info() {
  if (cache && Date.now() - cache.at < 600000) return cache.value;

  // 只用 system_profiler。曾经试过更快的 `ioreg -l`，但它的输出有几十 MB，
  // 默认 1MB 的 maxBuffer 直接抛 ENOBUFS，回退后的结果反而更慢也更不可靠。
  // 这里 0.77s 的代价只付一次（下面有缓存），相对 4.5s 的开机可以忽略。
  let names = readWithSystemProfiler();
  const source = 'system_profiler';

  const vendor = pickVendor(names);
  const value = {
    names,
    vendor,
    // 「有没有可切换的独显」：names 里同时出现核显和独显
    hasDiscrete: names.some((n) => vendorOf(n) === 'amd' || vendorOf(n) === 'nvidia')
      && names.some((n) => vendorOf(n) === 'intel'),
    source,
  };
  cache = { at: Date.now(), value };
  return value;
}

module.exports = { info, vendorOf, pickVendor };
