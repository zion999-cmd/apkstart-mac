#!/usr/bin/env node
'use strict';
/**
 * apkstart —— macOS 上的 APK 双击安装器
 *
 * 所有命令都在这里路由，业务逻辑在 ../lib。这样「命令行」和「双击 .app 图标」
 * 走的是同一份代码（.app 里其实只是调 `apkstart __open <包名>`）。
 */

const fs = require('fs');
const path = require('path');

const ui = require('../lib/ui');
const store = require('../lib/store');
const sdk = require('../lib/sdk');
const adb = require('../lib/adb');
const runtime = require('../lib/runtime');
const doctor = require('../lib/doctor');
const ops = require('../lib/ops');
const assoc = require('../lib/assoc');
const capture = require('../lib/capture');
const apk = require('../lib/apk');
const appbundle = require('../lib/appbundle');
const icon = require('../lib/icon');

const VERSION = require('../package.json').version;

/* ------------------------------------------------------------------ *
 * 参数解析：只支持 --flag / --key value，够用了
 * ------------------------------------------------------------------ */

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[a.slice(2)] = next;
          i += 1;
        } else {
          flags[a.slice(2)] = true;
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

/* ------------------------------------------------------------------ *
 * 输出格式
 * ------------------------------------------------------------------ */

function table(rows, headers) {
  const widths = headers.map((h, i) => Math.max(
    h.length,
    ...rows.map((r) => String(r[i] === undefined || r[i] === null ? '' : r[i]).length),
  ));
  const line = (cells) => cells.map((c, i) => {
    const s = String(c === undefined || c === null ? '' : c);
    return i === cells.length - 1 ? s : s.padEnd(widths[i]);
  }).join('  ');
  ui.out(ui.c.dim(line(headers)));
  ui.out(ui.c.dim(widths.map((w) => '─'.repeat(w)).join('  ')));
  rows.forEach((r) => ui.out(line(r)));
}

/* ------------------------------------------------------------------ *
 * 命令实现
 * ------------------------------------------------------------------ */

async function cmdDoctor() {
  const r = await doctor.diagnose();
  ui.title('环境自检');
  for (const it of r.items) {
    const mark = it.ok ? ui.c.green('✔') : ui.c.red('✘');
    ui.out(`${mark} ${it.name.padEnd(16)} ${ui.c.dim(it.detail || '')}`);
    if (!it.ok && it.hint) ui.out(`  ${ui.c.yellow('→ ' + it.hint)}`);
  }
  ui.out('');
  if (r.fatal) {
    ui.bad('有致命项没通过，先按上面的提示补齐再跑 apkstart install');
    return 1;
  }
  // 到这里 SDK + 加速都过了，AVD 只是「还没建」，不算失败
  const avdOk = r.items.find((i) => i.name.startsWith('AVD')) || { ok: true };
  if (!avdOk.ok) {
    ui.warn('还没建模拟器，跑一次 apkstart init 就会建好');
  } else if (!r.sdk.aapt2) {
    ui.warn('没有 aapt2：应用名/图标可能不准（功能不受影响）');
  } else {
    ui.ok('环境齐了，可以直接 apkstart install 某个.apk');
  }
  return 0;
}

async function cmdInit(flags) {
  const name = flags.avd || flags.name || store.load().settings.avdName;
  const sp = ui.spinner('检查系统镜像');
  const s = sdk.sdk();
  sp.done();
  if (!s.systemImage && !flags.image) {
    ui.bad(`没有可用的系统镜像（需要 ABI=${s.hostAbi}）`);
    ui.detail(`在 Android Studio 里：SDK Manager → SDK Platforms → 勾一个 API 34 的 ${s.hostAbi} 镜像`);
    return 1;
  }
  const existing = runtime.exists(name);
  if (existing && !flags.force) {
    ui.ok(`AVD「${name}」已存在（重建加 --force）`);
    ui.detail(`面板 ${JSON.stringify(runtime.panelOf(name))}`);
    return 0;
  }
  const sp2 = ui.spinner(`创建 AVD「${name}」（镜像 ${flags.image || s.systemImage.spec}）`);
  const r = await runtime.createAvd({ name, image: flags.image });
  sp2.done();
  if (!r.ok) {
    ui.bad(r.error.split('\n')[0]);
    ui.detail(r.error.split('\n').slice(1).join('\n'));
    return 1;
  }
  const panel = runtime.panelOf(name);
  ui.ok(`AVD「${name}」就绪，面板 ${panel.width}x${panel.height} @${panel.density}dpi`);
  ui.detail('下一步：apkstart install 某个.apk');
  return 0;
}

async function cmdUp(flags) {
  const sp = ui.spinner('启动模拟器');
  const t0 = Date.now();
  const r = await runtime.boot({
    cold: Boolean(flags.cold),
    noWindow: Boolean(flags['no-window']),
    waitNetwork: !flags['no-wait-network'],
    onTick: (m) => sp.set(m),
  });
  if (!r.ok) {
    sp.done();
    ui.bad(r.error);
    return 1;
  }
  sp.done();
  const total = ((Date.now() - t0) / 1000).toFixed(1);
  const bootOnly = (r.ms / 1000).toFixed(1);
  if (r.already) {
    ui.ok(`模拟器已经在跑（${r.serial}）`);
  } else {
    ui.ok(`模拟器起来了（${r.serial}）`);
    ui.detail(`开机 ${bootOnly}s，总耗时 ${total}s（含等待系统/网络就绪）`);
  }
  if (r.wifi) {
    if (r.wifi.ok) ui.detail(`WiFi  ${r.wifi.ssid}${r.wifi.ip ? ` (${r.wifi.ip})` : ''}`);
    else ui.warn(`WiFi 未连上：${r.wifi.error}`);
  }
  if (r.network) {
    if (r.network.ok) ui.detail(`网络  可用（${(r.network.ms / 1000).toFixed(1)}s 内就绪）`);
    else ui.warn(`网络 还没就绪（${r.network.reason || '未知'}）—— 可以用 apkstart up --no-wait-network 跳过等待`);
  }
  if (r.logFile) ui.detail(`日志：${r.logFile}`);
  return 0;
}

async function cmdDown(flags) {
  const sp = ui.spinner(flags.force ? '强制关闭模拟器（不保存快照）' : '关闭模拟器（保存快照）');
  const r = await runtime.shutdown({ force: Boolean(flags.force) });
  sp.done();
  if (!r.killed) {
    ui.info('模拟器本来就没在跑');
    return 0;
  }
  if (r.snapshotSaved) {
    ui.ok(`已关闭（${((r.ms || 0) / 1000).toFixed(1)}s），快照已保存，下次开机约 5 秒`);
  } else {
    ui.warn('已强制关闭，快照未保存 —— 下次开机要冷启动（约 40 秒）');
  }
  return 0;
}

/**
 * 把 AVD 性能调优写进配置。给「已经 init 过」的用户用。
 */
async function cmdTune(flags) {
  const settings = store.load().settings;
  const name = settings.avdName;
  if (!runtime.exists(name)) {
    ui.bad(`AVD「${name}」还不存在，先跑 apkstart init`);
    return 1;
  }
  const r = runtime.applyTuning(name, settings);
  ui.title('AVD 调优');
  const keys = Object.keys(r.changed);
  if (!keys.length) {
    ui.ok('配置已经是最优值，无需改动');
  } else {
    for (const k of keys) {
      ui.detail(`${k}: ${r.changed[k].from ?? '(未设置)'} → ${ui.c.green(r.changed[k].to)}`);
    }
  }
  const running = await runtime.isRunning();
  if (running.running) {
    if (flags.restart) {
      const sp = ui.spinner('重启模拟器');
      await runtime.shutdown({});
      const b = await runtime.boot({ cold: true, onTick: (m) => sp.set(m) });
      sp.done();
      if (!b.ok) {
        ui.bad(b.error);
        return 1;
      }
      ui.ok(`已重启（${(b.ms / 1000).toFixed(1)}s），新配置已生效`);
    } else {
      ui.warn('模拟器正在运行，这些配置要重启才生效：apkstart tune --restart');
    }
  } else {
    ui.ok('下次 apkstart up 生效');
  }
  return 0;
}

async function cmdStatus() {
  const settings = store.load().settings;
  const s = sdk.sdk();
  const running = await runtime.isRunning();
  ui.title('状态');
  ui.out(`  SDK        ${ui.c.dim(s.root || '未找到')}`);
  ui.out(`  AVD        ${settings.avdName} ${runtime.exists(settings.avdName) ? ui.c.green('已建') : ui.c.red('未建')}`);
  if (runtime.exists(settings.avdName)) {
    const p = runtime.panelOf(settings.avdName);
    ui.out(`  面板       ${p.width}x${p.height} @${p.density}dpi（${p.kind}）`);
  }
  ui.out(`  模拟器     ${running.running ? ui.c.green(`在跑 (pid ${running.pid || '?'})`) : ui.c.dim('未启动')}`);
  ui.out(`  数据目录   ${ui.c.dim(store.DATA_DIR)}`);
  ui.out(`  应用目录   ${ui.c.dim(settings.appsDir)}`);
  ui.out(`  已装应用   ${store.listApps().length} 个`);
  if (running.running) {
    const dev = await adb.devices();
    ui.out(`  adb        ${dev.map((d) => `${d.serial}(${d.state})`).join(' ') || '无设备'}`);
  }
  return 0;
}

async function cmdInstall(flags, pos) {
  if (!pos.length) {
    ui.bad('用法：apkstart install <文件.apk> [<更多.apk>]');
    return 1;
  }
  const results = [];
  for (const apkPath of pos) {
    ui.title(`安装 ${path.basename(apkPath)}`);
    const sp = ui.spinner('开始');
    try {
      const r = await ops.install(apkPath, {
        launch: Boolean(flags.launch) || flags['no-launch'] ? !flags['no-launch'] : undefined,
        cold: Boolean(flags.cold),
        mode: flags['script-mode'] ? 'script' : undefined,
        aapt2: flags['no-aapt2'] ? false : undefined,
        onProgress: (m) => sp.set(m),
      });
      sp.done();
      const a = r.app;
      ui.ok(`${a.label}  ${ui.c.dim(`(${a.pkg})`)}`);
      ui.detail(`入口      ${a.component}`);
      ui.detail(`方向      ${a.orientationKind}${a.orientation !== 'unspecified' ? ` (${a.orientation})` : ''}`);
      ui.detail(`图标      ${r.iconOk ? `${a.iconPath}（${r.iconSource === 'placeholder' ? '占位图，APK 里没有图标' : '从 APK 提取'}）` : '没生成，用系统默认图标'}`);
      ui.detail(`快捷方式  ${a.appPath}`);
      ui.detail(`启动器形态 ${a.launchMode}`);
      results.push(r);
    } catch (e) {
      sp.done();
      ui.bad(e.message);
      return 1;
    }
  }
  if (results.length === 1) {
    ui.out('');
    ui.info('现在可以直接双击 Finder 里那个 .app，或者在 Launchpad 里搜应用名');
  }
  return 0;
}

async function cmdOpen(flags, pos) {
  if (!pos.length) {
    ui.bad('用法：apkstart open <包名或应用名>');
    return 1;
  }
  const sp = ui.spinner('准备中');
  try {
    const r = await ops.launch(pos.join(' '), {
      force: Boolean(flags.force),
      onProgress: (m) => (m ? sp.set(m) : null),
    });
    sp.done();
    ui.ok(r.reused ? '应用已经在前台' : `已启动 ${r.component || pos.join(' ')}`);
    return 0;
  } catch (e) {
    sp.done();
    ui.bad(e.message);
    return 1;
  }
}

async function cmdList() {
  const apps = await ops.list();
  if (!apps.length) {
    ui.info('还没装任何应用。用 apkstart install 某个.apk');
    return 0;
  }
  ui.title(`已装应用（${apps.length}）`);
  table(
    apps.map((a) => [
      a.label,
      a.pkg,
      a.orientationKind,
      a.iconExists ? (a.iconSource === 'placeholder' ? '占位' : '有') : ui.c.red('缺'),
      a.appExists ? '有' : ui.c.red('缺'),
      a.onDevice === null ? ui.c.dim('未检查') : a.onDevice ? '在' : ui.c.red('不在'),
    ]),
    ['名称', '包名', '方向', '图标', '.app', '模拟器里'],
  );
  return 0;
}

async function cmdInfo(pos) {
  if (!pos.length) {
    ui.bad('用法：apkstart info <包名>');
    return 1;
  }
  const hits = store.findApps(pos.join(' '));
  if (!hits.length) {
    ui.bad(`没有找到「${pos.join(' ')}」`);
    return 1;
  }
  for (const a of hits) {
    ui.title(a.label);
    for (const [k, v] of Object.entries(a)) {
      ui.out(`  ${String(k).padEnd(14)} ${ui.c.dim(String(v))}`);
    }
  }
  return 0;
}

async function cmdUninstall(flags, pos) {
  if (!pos.length) {
    ui.bad('用法：apkstart uninstall <包名或应用名>');
    return 1;
  }
  const sp = ui.spinner('卸载');
  try {
    const r = await ops.uninstall(pos.join(' '));
    sp.done();
    ui.ok(`已卸载 ${r.app.label} (${r.app.pkg})`);
    ui.detail(r.app.appPath ? `已删除 ${r.app.appPath}` : '');
    return 0;
  } catch (e) {
    sp.done();
    ui.bad(e.message);
    return 1;
  }
}

async function cmdLog(flags) {
  const file = path.join(store.LOG_DIR, 'emulator.log');
  if (!fs.existsSync(file)) {
    ui.info('还没有模拟器日志');
    return 0;
  }
  const text = fs.readFileSync(file, 'utf8');
  const lines = (flags.n ? text.split('\n').slice(-Number(flags.n)) : text.split('\n')).join('\n');
  ui.out(lines);
  return 0;
}

async function cmdSettings(flags, pos) {
  const state = store.load();
  if (!pos.length) {
    ui.title(`设置（${store.APPS_FILE}）`);
    ui.out(JSON.stringify(state.settings, null, 2));
    return 0;
  }
  const key = pos[0];
  const value = pos.slice(1).join(' ');
  if (!value) {
    ui.out(JSON.stringify(state.settings[key], null, 2));
    return 0;
  }
  // 纯数字就存数字，true/false 存布尔，其余存字符串
  const parsed = /^-?\d+$/.test(value) ? Number(value)
    : value === 'true' ? true
      : value === 'false' ? false
        : value;
  store.updateSettings({ [key]: parsed });
  ui.ok(`${key} = ${JSON.stringify(parsed)}`);
  return 0;
}

/**
 * 虚拟 WiFi 开关。
 *
 * 默认是关的：开启后 WiFi 会成为默认网络，但它没有 DNS，
 * 应用会表现为「没有网络」（详见 store.js 里 engine.wifi 的注释）。
 */
async function cmdWifi(flags, pos) {
  const action = (pos[0] || 'status').toLowerCase();
  const settings = store.load().settings;
  const serial = `emulator-${settings.port}`;
  const running = (await runtime.isRunning()).running;

  const report = async () => {
    if (!running) {
      ui.info('模拟器没在跑');
      return;
    }
    const st = await adb.shell(serial, ['cmd', 'wifi', 'status'], { ignoreError: true });
    const ip = await adb.shell(serial, ['ip', '-4', 'addr', 'show', 'wlan0'], { ignoreError: true });
    const def = await adb.shell(serial, ['dumpsys', 'connectivity'], { ignoreError: true, timeout: 30000 });
    const defId = (/Active default network: (\d+)/.exec(def) || [])[1] || '';
    let defLine = '';
    if (defId) {
      const m = new RegExp(`network\\{${defId}\\}[\\s\\S]{0,2000}?Transports: ([A-Z_&|]+)`).exec(def);
      defLine = m ? m[1] : '';
    }
    ui.out(`  WiFi 状态    ${/Wifi is enabled/i.test(st) ? ui.c.green('已开启') : ui.c.dim('已关闭')}`);
    ui.out(`  连接        ${/connected to/i.test(st) ? ui.c.green((/connected to "([^"]+)"/.exec(st) || [])[1] || '已连') : ui.c.dim('未连接')}`);
    ui.out(`  wlan0 IP    ${(/inet\s+(\d+\.\d+\.\d+\.\d+)/.exec(ip) || [])[1] || ui.c.dim('无')}`);
    ui.out(`  默认网络    ${defLine || ui.c.dim('未知')}`);
    if (defLine === 'WIFI') {
      ui.warn('默认网络是 WIFI，而这个虚拟 AP 没有 DNS —— 应用可能表现为「没网」');
      ui.detail('要恢复：apkstart wifi off');
    }
  };

  if (action === 'status') {
    ui.title('虚拟 WiFi');
    ui.out(`  设置        engine.wifi = ${settings.engine && settings.engine.wifi ? ui.c.green('true') : ui.c.dim('false')}${(settings.engine || {}).wifi ? '' : '（默认关闭）'}`);
    await report();
    return 0;
  }

  if (action === 'off' || action === 'on') {
    const on = action === 'on';
    store.updateSettings({ engine: { wifi: on } });
    if (running) {
      // 运行中可以直接切，不需要重启模拟器
      const sp = ui.spinner(on ? '开启并连接 WiFi' : '关闭 WiFi');
      if (on) {
        const r = await runtime.ensureWifi(serial).catch((e) => ({ ok: false, error: e.message }));
        sp.done();
        if (!r.ok) {
          ui.warn(`连接失败：${r.error}`);
          ui.detail('可能是启动时没带 -feature Wifi（需要 apkstart down && apkstart up）');
        } else {
          ui.ok(`已连上 ${r.ssid}${r.ip ? ` (${r.ip})` : ''}`);
        }
      } else {
        await adb.shell(serial, ['svc', 'wifi', 'disable'], { ignoreError: true });
        sp.done();
        ui.ok('WiFi 已关闭，网络改走 eth0（CELLULAR）');
      }
      await new Promise((r) => setTimeout(r, 3000));
      await report();
    } else {
      ui.ok(`已保存 engine.wifi = ${on}，下次 apkstart up 生效`);
    }
    return 0;
  }

  ui.bad(`不知道 wifi ${action}`);
  ui.out('  apkstart wifi status   看状态');
  ui.out('  apkstart wifi on       开虚拟 WiFi（应用能看到 WIFI 传输类型）');
  ui.out('  apkstart wifi off      关掉，网络改走 eth0（推荐）');
  return 1;
}

/**
 * 流量捕获。
 */
async function cmdCapture(flags, pos) {
  const action = (pos[0] || 'status').toLowerCase();
  const serial = `emulator-${store.load().settings.port}`;

  if (action === 'status') {
    const st = await capture.status();
    ui.title('流量捕获状态');
    ui.out(`  模拟器      ${st.emulatorRunning ? ui.c.green('在跑 ' + st.serial) : ui.c.dim('未启动')}`);
    ui.out(`  mitmproxy   ${st.mitmproxy ? ui.c.green(`${st.mitmproxy.version}`) : ui.c.dim('未安装')}`);
    ui.out(`  代理        ${st.proxy ? (st.proxy.includes(':0') || !st.proxy ? ui.c.dim('未启用') : ui.c.green(st.proxy)) : ui.c.dim('-')}`);
    ui.out(`  CA 证书     ${st.caPem ? ui.c.green(st.caPem) : ui.c.dim('还没生成（启动一次 mitmdump 就会生成）')}`);
    ui.out(`  Frida       ${st.frida ? ui.c.green(st.frida) : ui.c.dim('未安装')}`);
    if (!st.mitmproxy) {
      ui.out('');
      ui.detail('装 mitmproxy：brew install mitmproxy');
      ui.detail('没有它也可以先看「连了哪些域名」：apkstart capture pcap /tmp/a.pcap');
    }
    return 0;
  }

  if (action === 'pcap') {
    const file = pos[1] || path.join(store.DATA_DIR, `capture-${Date.now()}.pcap`);
    const sp = ui.spinner('重启模拟器并开启抓包');
    const r = await capture.startPcap(file);
    sp.done();
    if (!r.ok) {
      ui.bad(r.error);
      return 1;
    }
    ui.ok(`已开始抓包：${r.file}`);
    ui.detail('用 Wireshark 打开可以看到所有连接（HTTPS 内容是密文）');
    ui.detail('停止抓包：apkstart capture off（或 apkstart down）');
    return 0;
  }

  if (action === 'off' || action === 'stop') {
    if (!(await runtime.isRunning()).running) {
      ui.info('模拟器没在跑');
      return 0;
    }
    const r = await capture.setProxy(serial, false);
    ui.ok(`代理已关闭（http_proxy = ${r.current}）`);
    ui.detail('注意：如果是用 pcap 模式抓的，停止后要 apkstart down 才能结束抓包');
    return 0;
  }

  if (action === 'root') {
    const r = await adb.dev(serial, ['root'], { timeout: 20000 });
    ui.out((r.stdout || r.stderr).trim());
    await new Promise((res) => setTimeout(res, 2500));
    const who = await adb.shell(serial, ['id', '-u'], { ignoreError: true });
    ui.ok(`当前 uid = ${who.trim()}（0 = root）`);
    return 0;
  }

  if (action === 'ca') {
    if (!(await runtime.isRunning()).running) {
      ui.bad('模拟器没在跑，先 apkstart up');
      return 1;
    }
    const mode = pos[1] || 'user';
    if (mode === 'system') {
      const r = await capture.installSystemCA(serial);
      if (!r.ok) {
        ui.bad(r.error);
        if (r.hint) {
          ui.out('');
          ui.warn('接下来可以怎么做：');
          for (const line of r.hint.split('\n')) ui.detail(line);
        }
        return 1;
      }
      ui.ok(`已装进系统信任库：${r.name}`);
      ui.detail(r.note || '');
      return 0;
    }
    const r = await capture.installUserCA(serial);
    if (!r.ok) {
      ui.bad(r.error);
      return 1;
    }
    ui.ok(`已装成用户 CA：${r.dir}/${r.name}`);
    ui.warn('注意：targetSdk >= 24 的应用默认**不信任**用户 CA');
    ui.detail('用 apkstart capture check <apk> 看这个包会不会生效');
    return 0;
  }

  if (action === 'check') {
    const p = pos[1];
    if (!p) {
      ui.bad('用法：apkstart capture check <apk>');
      return 1;
    }
    const meta = await apk.analyze(p, { quiet: true });
    const t = capture.trustAnalysis(meta);
    ui.title(`${meta.label}（${meta.pkg}）`);
    ui.out(`  targetSdk   ${meta.targetSdk || '未知'}`);
    ui.out(`  用户 CA     ${t.userCaWorks === true ? ui.c.green('能抓到') : t.userCaWorks === false ? ui.c.red('抓不到') : ui.c.yellow('要看配置')}`);
    ui.detail(t.reason);
    if (t.hint) {
      ui.out('');
      for (const line of t.hint.split('\n')) ui.detail(line);
    }
    return 0;
  }

  if (action === 'on' || action === 'proxy') {
    const mitm = capture.findMitm();
    if (!mitm) {
      ui.bad('没有 mitmproxy');
      ui.detail('brew install mitmproxy');
      ui.detail('或者先只用 pcap 模式：apkstart capture pcap /tmp/a.pcap');
      return 1;
    }
    if (!(await runtime.isRunning()).running) {
      ui.bad('模拟器没在跑，先 apkstart up');
      return 1;
    }
    const r = await capture.setProxy(serial, true, Number(flags.port || capture.DEFAULT_PORT));
    if (!r.ok) {
      ui.bad('设置代理失败');
      return 1;
    }
    ui.ok(`已让模拟器走代理 ${r.current}`);
    ui.detail('代理地址 10.0.2.2 是「宿主机」在模拟器里的固定地址');
    ui.out('');
    ui.info('现在在另一个终端跑：');
    ui.detail(`mitmdump -p ${flags.port || capture.DEFAULT_PORT}`);
    ui.detail('加 -w /tmp/flows.mitm 可以把请求存下来离线看');
    ui.out('');
    ui.warn('HTTPS 还需要证书，先跑：apkstart capture ca');
    return 0;
  }

  if (action === 'hosts') {
    const file = pos[1];
    if (!file || !fs.existsSync(file)) {
      ui.bad('用法：apkstart capture hosts <pcap 文件>');
      return 1;
    }
    const r = await capture.hostsFromPcap(file);
    ui.title(`pcap 里的目标（${file}）`);
    if (!r.sni.length && !r.plainDns.length) {
      ui.info('没提取到域名。可能：流量很少、或者 DNS 走了 DoT/DoH（加密）');
    }
    if (r.plainDns.length) {
      ui.out('  明文 DNS 查询：');
      for (const h of r.plainDns) ui.detail(h);
    }
    if (r.sni.length) {
      ui.out('  TLS SNI：');
      for (const h of r.sni) ui.detail(h);
    }
    if (r.httpHosts.length) {
      ui.out('  明文 HTTP Host：');
      for (const h of r.httpHosts) ui.detail(h);
    }
    if (r.dotOnly) {
      ui.warn('检测到 DoT/DoH（加密 DNS），所以抓不到明文域名 —— 这是安卓默认行为');
    }
    return 0;
  }

  ui.bad(`不知道 capture ${action}`);
  ui.out('  apkstart capture status            看状态');
  ui.out('  apkstart capture check <apk>       看这个包能不能靠用户 CA 抓到');
  ui.out('  apkstart capture on [--port 8080]  让模拟器走 mitmproxy');
  ui.out('  apkstart capture ca [system]       装 mitmproxy CA 证书');
  ui.out('  apkstart capture pcap [file]       用 emulator 自带 tcpdump 抓 pcap');
  ui.out('  apkstart capture hosts <pcap>      从 pcap 里提取域名（不需要证书）');
  ui.out('  apkstart capture off               关掉代理');
  ui.out('  apkstart capture root              adb root（抓系统级信息用）');
  return 1;
}

/**
 * 文件关联（双击 .apk 即安装）。
 */
async function cmdAssoc(flags, pos) {
  const action = (pos[0] || 'status').toLowerCase();
  if (action === 'on' || action === 'enable' || action === 'install') {
    const sp = ui.spinner('注册 .apk 文件类型');
    const r = await assoc.enable();
    sp.done();
    if (!r.ok) {
      ui.bad('注册失败');
      return 1;
    }
    ui.ok(`已在 Launch Services 注册（${assoc.UTI}）`);
    ui.detail(`安装器：${r.appPath}`);
    if (r.defaultSet) {
      ui.ok('已设为 .apk 默认打开方式（走 duti）');
    } else {
      ui.warn('没有安装 duti，无法自动设为默认打开方式');
      ui.detail('手动设置：右键任意 .apk → 显示简介 → 打开方式 → 选「ApkStart Installer」→ 全部更改');
      ui.detail(`或者：brew install duti 后重跑 apkstart assoc on（会全自动）`);
    }
    return 0;
  }
  if (action === 'off' || action === 'disable' || action === 'remove') {
    const sp = ui.spinner('注销 .apk 文件类型');
    const r = await assoc.disable();
    sp.done();
    ui.ok(r.ok ? '已注销并删除安装器' : '注销失败');
    return r.ok ? 0 : 1;
  }
  const st = assoc.status();
  ui.title('.apk 文件关联');
  ui.out(`  安装器    ${st.installed ? ui.c.green(st.appPath) : ui.c.dim('未注册')}`);
  ui.out(`  UTI       ${st.uti}`);
  ui.out(`  duti      ${st.duti ? ui.c.green('可用（能自动设默认）') : ui.c.dim('未安装（只能手动设默认）')}`);
  if (!st.installed) ui.detail('运行 apkstart assoc on 开启');
  return 0;
}

/**
 * .app 调用的内部命令。
 *
 * 不往终端打任何东西（Finder 启动时没有终端），只写日志 + 用系统通知给反馈。
 * 冷启动模拟器要 20~40 秒，没有通知的话用户会以为双击没反应。
 */
async function cmdInternalOpen(pos) {
  if (!pos.length) return 1;
  const pkgOrName = pos.join(' ');
  const logFile = path.join(store.LOG_DIR, 'open.log');
  const log = (m) => {
    try {
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${m}\n`);
    } catch (_) { /* ignore */ }
  };
  log(`open ${pkgOrName}`);

  // 先看要不要冷启动，冷启动就提前告知，别让用户对着空屏幕等
  const running = await runtime.isRunning().catch(() => ({ running: false }));
  if (!running.running) {
    await ui.notify(`正在启动 Android 运行时（首次约 30 秒）`, { title: 'ApkStart', subtitle: pkgOrName });
  }

  try {
    const r = await ops.launch(pkgOrName, {});
    log(`ok ${r.component || ''} reused=${Boolean(r.reused)}`);
    if (!r.reused) {
      await ui.notify(`已打开`, { title: 'ApkStart', subtitle: pkgOrName });
    }
    return 0;
  } catch (e) {
    log(`error ${e.message}`);
    await ui.notify(e.message.split('\n')[0].slice(0, 120), { title: 'ApkStart 打开失败' });
    return 1;
  }
}

/**
 * 文件关联安装器调用的内部命令：双击 .apk 时被 Finder 拉起。
 * 同样不能往终端打印（没有终端），只能写日志 + 系统通知。
 */
async function cmdInternalInstallFile(pos) {
  if (!pos.length) return 1;
  const apkPath = pos[0];
  const logFile = path.join(store.LOG_DIR, 'install.log');
  const log = (m) => {
    try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${m}\n`); } catch (_) { /* ignore */ }
  };
  log(`install ${apkPath}`);

  const running = await runtime.isRunning().catch(() => ({ running: false }));
  if (!running.running) {
    await ui.notify('正在启动 Android 运行时（首次约 30~60 秒）', { title: 'ApkStart', subtitle: path.basename(apkPath) });
  }

  try {
    const r = await ops.install(apkPath, { launch: true, onProgress: () => {} });
    log(`ok ${r.app.pkg} ${r.app.label} icon=${r.iconSource}`);
    await ui.notify(`已安装「${r.app.label}」`, { title: 'ApkStart', subtitle: '双击它自己的图标即可打开' });
    return 0;
  } catch (e) {
    log(`error ${e.message}`);
    await ui.notify(e.message.split('\n')[0].slice(0, 120), { title: 'ApkStart 安装失败' });
    return 1;
  }
}

/* ------------------------------------------------------------------ *
 * 帮助
 * ------------------------------------------------------------------ */
function help() {
  ui.out(`apkstart ${VERSION} —— macOS 上的 APK 双击安装器

用法：apkstart <命令> [参数]

  doctor                       检查环境（先跑这个）
  init [--force] [--image X]   创建专用 AVD（apkstart 专用，不动你已有的 AVD）
  up [--cold] [--no-wait-network]  启动模拟器（默认等到网络就绪）
  down [--force]               关闭模拟器（默认等快照存完，--force 不存）
  tune [--restart]             把性能调优写进 AVD 配置
  status                       看运行时状态

  install <a.apk> [更多.apk]   安装 APK 并生成 .app 启动器
      --no-launch              装完不自动打开
      --cold                   这次冷启动模拟器（不用快照）
      --script-mode            用纯 shell 启动器（不用 AppleScript applet）
      --no-aapt2               不给 aapt2 参与解析（纯 JS 路径）

  open <包名|应用名>           打开已装应用
  list   (ls)                  列出已装应用
  info <包名|应用名>           看某个应用的详细信息
  uninstall <包名|应用名>       卸载（同时删 .app 和模拟器里的包）
  log [--n 200]                看模拟器日志
  settings [键 [值]]           看/改设置

  assoc [on|off]               .apk 文件关联（双击 APK 就开始装）
  capture [子命令]             流量捕获（代理 / CA / pcap）
  wifi [on|off|status]          虚拟 WiFi 开关（默认关）

  __open <包名>                内部命令，.app 启动器调用
  __install-file <apk>         内部命令，文件关联的安装器调用

工作原理：
  双击 .apk → 离线解析清单（包名/入口/方向/图标）→ 对齐模拟器面板方向
  → adb install → 把 APK 里的图标转成 .icns → 生成 .app 到 ~/Applications/ApkStart
  双击那个 .app → 模拟器里 am start 这个应用 → 模拟器自己的窗口就是「应用窗口」

注意：mac 上没有 Windows 的 SetParent，做不到把模拟器窗口嵌进自己的窗口里。
      所以这里用的是模拟器的原生窗口（上游称作「独立窗口模式」），
      代价是多一个 Dock 图标，好处是方向/缩放/输入全都由模拟器自己处理。
`);
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv.shift();
  const { pos, flags } = parseArgs(argv);

  switch (cmd) {
    case 'doctor':
    case 'check':
      return cmdDoctor();
    case 'init':
    case 'setup':
      return cmdInit(flags);
    case 'up':
    case 'boot':
    case 'start-runtime':
      return cmdUp(flags);
    case 'down':
    case 'stop':
    case 'kill':
      return cmdDown(flags);
    case 'tune':
      return cmdTune(flags);
    case 'status':
    case 'st':
      return cmdStatus();
    case 'install':
    case 'i':
    case 'add':
      return cmdInstall(flags, pos);
    case 'open':
    case 'launch':
    case 'run':
      return cmdOpen(flags, pos);
    case 'list':
    case 'ls':
    case 'apps':
      return cmdList();
    case 'info':
    case 'show':
      return cmdInfo(pos);
    case 'uninstall':
    case 'remove':
    case 'rm':
      return cmdUninstall(flags, pos);
    case 'log':
    case 'logs':
      return cmdLog(flags);
    case 'settings':
    case 'config':
      return cmdSettings(flags, pos);
    case 'assoc':
    case 'association':
      return cmdAssoc(flags, pos);
    case 'capture':
    case 'cap':
      return cmdCapture(flags, pos);
    case 'wifi':
      return cmdWifi(flags, pos);
    case '__open':
      return cmdInternalOpen(pos);
    case '__install-file':
      return cmdInternalInstallFile(pos);
    case 'version':
    case '-v':
    case '--version':
      ui.out(VERSION);
      return 0;
    case 'help':
    case '-h':
    case '--help':
    case undefined:
      help();
      return 0;
    default:
      ui.bad(`未知命令：${cmd}`);
      ui.out('');
      help();
      return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code || 0;
  })
  .catch((e) => {
    ui.bad(e && e.message ? e.message : String(e));
    if (process.env.APKSTART_DEBUG && e && e.stack) ui.out(e.stack);
    process.exitCode = 1;
  });
