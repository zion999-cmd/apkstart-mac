'use strict';
/**
 * 流量捕获。
 *
 * 目标：把 APK 发出的网络请求完整打出来 —— URL、方法、请求头（含 Cookie /
 * Authorization）、请求体、响应体。
 *
 * 难点不在「抓」，而在 **HTTPS 的解密**。这里必须先把 Android 的信任规则说清楚，
 * 否则会陷入「代理装好了但什么都看不到」的死循环：
 *
 *   1. API 24+ 起，应用默认**不信任用户安装的 CA**（只信 /system 里的）。
 *      所以把 mitmproxy 的证书「安装到用户凭据」对绝大多数现代应用没用 ——
 *      系统设置里明明显示「已安装」，抓包还是全是 CONNECT / TLS 握手失败。
 *   2. 因此只有三条可行路径：
 *      a) 把 CA 塞进系统信任库 —— 需要可写的 /system（`-writable-system` + 解 verity），
 *         在部分 emulator 版本上 remount 会失败（本机 32.1.15.0 实测卡在
 *         「could not map scratch image」，而且重启后 adb 会一直 offline）；
 *      b) 应用自带 networkSecurityConfig 信任用户 CA —— **如果你有这个应用的源码，
 *         这是最干净的路**（见 docs/network.md）；
 *      c) 用动态插桩（Frida）在应用层直接读明文 —— 不依赖证书，天然绕过证书固定。
 *   3. 还有一个完全不需要证书的办法：emulator 自带 `-tcpdump`，
 *      抓到的 pcap 能用 Wireshark 看，但 HTTPS 里面是密文。
 *
 * 本模块把 a) 的机械动作、b) 的检查、以及 pcap 模式都做出来，
 * 并在每一步失败时明确告诉你为什么、下一步该做什么。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const adb = require('./adb');
const runtime = require('./runtime');
const store = require('./store');
const { run } = require('./ui');

const MITM_DIR = path.join(os.homedir(), '.mitmproxy');
const CA_PEM = path.join(MITM_DIR, 'mitmproxy-ca-cert.pem');
const DEFAULT_PORT = 8080;

/* ------------------------------------------------------------------ *
 * mitmproxy 探测
 * ------------------------------------------------------------------ */

function findMitm() {
  const candidates = [
    'mitmdump',
    '/opt/homebrew/bin/mitmdump',
    '/usr/local/bin/mitmdump',
    path.join(os.homedir(), '.local/bin/mitmdump'),
  ];
  for (const c of candidates) {
    if (c.includes('/')) {
      if (fs.existsSync(c)) return c;
    } else {
      const r = require('child_process').spawnSync('command', ['-v', c], { shell: true });
      if (r.status === 0) {
        const p = String(r.stdout).trim();
        if (p) return p;
      }
    }
  }
  return '';
}

function mitmVersion(bin) {
  try {
    const r = require('child_process').execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000 });
    return r.split('\n')[0].trim();
  } catch (_) {
    return '';
  }
}

/* ------------------------------------------------------------------ *
 * CA 证书处理
 * ------------------------------------------------------------------ */

/**
 * Android 认证书的方式很死板：文件名必须是 `<subject_hash_old>.0`，
 * 内容是 PEM。用 openssl 算这个 hash。
 */
async function androidCertName(pemPath) {
  const r = await run('/usr/bin/openssl', ['x509', '-inform', 'PEM', '-subject_hash_old', '-in', pemPath, '-noout'], { timeout: 15000 });
  if (r.code !== 0) {
    // 新版 openssl 去掉了 -subject_hash_old，退回用 subject_hash（Android 10+ 也认）
    const r2 = await run('/usr/bin/openssl', ['x509', '-inform', 'PEM', '-subject_hash', '-in', pemPath, '-noout'], { timeout: 15000 });
    if (r2.code !== 0) throw new Error(`算证书 hash 失败：${(r.stderr || '').trim()}`);
    return `${r2.stdout.trim()}.0`;
  }
  return `${r.stdout.trim()}.0`;
}

/**
 * 装成**用户** CA（不需要写 /system）。
 *
 * 对 targetSdk >= 24 且没有 networkSecurityConfig 的应用**无效**，
 * 这个函数的存在意义是：让那些自己配了 trust-anchors、或者 targetSdk 较低的应用
 * 能立刻抓到包，而不必先去折腾可写系统分区。
 */
async function installUserCA(serial) {
  if (!fs.existsSync(CA_PEM)) return { ok: false, error: `没有 mitmproxy 证书（${CA_PEM}）。先启动一次 mitmdump 让它生成。` };
  const name = await androidCertName(CA_PEM);
  const tmp = path.join(os.tmpdir(), name);
  fs.copyFileSync(CA_PEM, tmp);

  await adb.shell(serial, ['settings', 'put', 'global', 'http_proxy', `10.0.2.2:${DEFAULT_PORT}`], { ignoreError: true });
  // 用户证书目录：/data/misc/user/0/cacerts-added，文件名就是 <hash>.0
  const dir = '/data/misc/user/0/cacerts-added';
  await adb.shell(serial, ['mkdir', '-p', dir], { ignoreError: true });
  const pushed = await adb.dev(serial, ['push', tmp, `${dir}/${name}`], { timeout: 30000 });
  if (pushed.code !== 0) {
    return { ok: false, error: `推送证书失败：${(pushed.stderr || '').trim()}` };
  }
  await adb.shell(serial, ['chmod', '644', `${dir}/${name}`], { ignoreError: true });
  await adb.shell(serial, ['chown', 'system:system', `${dir}/${name}`], { ignoreError: true });
  try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
  return { ok: true, name, dir, pem: CA_PEM };
}

/**
 * 装成**系统** CA。需要 /system 可写，也就是模拟器必须带 `-writable-system` 启动，
 * 并且 verity 已经关掉。
 */
async function installSystemCA(serial) {
  if (!fs.existsSync(CA_PEM)) return { ok: false, error: `没有 mitmproxy 证书（${CA_PEM}）` };
  const root = await adb.dev(serial, ['shell', 'id', '-u'], { ignoreError: true });
  if (String(root.stdout).trim() !== '0') {
    return { ok: false, error: 'adbd 不是 root。先 apkstart capture root（会执行 adb root）' };
  }
  // 探测系统分区是否真的可写：直接试着建个临时文件，比解析 mount 输出可靠
  const probe = await adb.shell(serial, ['touch', '/system/etc/security/cacerts/.apkstart-probe'], { ignoreError: true });
  const probeOk = await adb.shell(serial, ['ls', '/system/etc/security/cacerts/.apkstart-probe'], { ignoreError: true });
  if (!probeOk.includes('.apkstart-probe')) {
    await adb.shell(serial, ['rm', '-f', '/system/etc/security/cacerts/.apkstart-probe'], { ignoreError: true });
    return {
      ok: false,
      error: '系统分区只读',
      hint: [
        '需要：模拟器以 -writable-system 启动 + 关掉 verity',
        '本机 emulator 32.1.15.0 实测在 remount 时会报「could not map scratch image」，',
        '并且重启后 adb 会一直 offline —— 这条路在这个版本上不可靠。',
        '建议改用：① 给应用加 networkSecurityConfig 信任用户 CA（见 docs/network.md），或',
        '          ② 用 Frida 直接读明文。',
      ].join('\n'),
    };
  }
  await adb.shell(serial, ['rm', '-f', '/system/etc/security/cacerts/.apkstart-probe'], { ignoreError: true });

  const name = await androidCertName(CA_PEM);
  const tmp = path.join(os.tmpdir(), name);
  fs.copyFileSync(CA_PEM, tmp);
  const pushed = await adb.dev(serial, ['push', tmp, `/system/etc/security/cacerts/${name}`], { timeout: 30000 });
  try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
  if (pushed.code !== 0) return { ok: false, error: `推送失败：${(pushed.stderr || '').trim()}` };
  await adb.shell(serial, ['chmod', '644', `/system/etc/security/cacerts/${name}`], { ignoreError: true });
  return { ok: true, name, note: '需要重启应用（或重启模拟器）才生效' };
}

/* ------------------------------------------------------------------ *
 * 代理开关
 * ------------------------------------------------------------------ */

async function setProxy(serial, on, port = DEFAULT_PORT) {
  const value = on ? `10.0.2.2:${port}` : ':0';
  const r = await adb.shell(serial, ['settings', 'put', 'global', 'http_proxy', value], { ignoreError: true });
  // :0 是 Android 约定的「无代理」
  const check = await adb.shell(serial, ['settings', 'get', 'global', 'http_proxy'], { ignoreError: true });
  return { ok: !r.includes('Error'), value, current: check.trim() };
}

async function currentProxy(serial) {
  const v = await adb.shell(serial, ['settings', 'get', 'global', 'http_proxy'], { ignoreError: true });
  return v.trim();
}

/* ------------------------------------------------------------------ *
 * pcap 模式
 * ------------------------------------------------------------------ */

/**
 * 用 emulator 自带的 -tcpdump 抓 pcap。
 * 这条路不需要任何证书，但 HTTPS 内容是密文 —— 适合看「连了哪些域名、时序、流量大小」。
 * 需要重启模拟器（-tcpdump 是启动参数）。
 */
async function startPcap(outFile) {
  const abs = path.resolve(outFile);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  await runtime.shutdown({ force: true });
  const boot = await runtime.boot({ cold: true, tcpdump: abs });
  if (!boot.ok) return { ok: false, error: boot.error };
  return { ok: true, file: abs, serial: boot.serial };
}

/* ------------------------------------------------------------------ *
 * 应用信任规则检查
 * ------------------------------------------------------------------ */

/**
 * 判断这个 APK 能不能靠「用户 CA」抓到 HTTPS。
 *
 * 规则（Android 7.0 / API 24 起）：
 *   - targetSdk <= 23：默认信任用户 CA → 能抓
 *   - targetSdk >= 24 且没有 networkSecurityConfig：不信任用户 CA → 抓不到
 *   - 有 networkSecurityConfig：看它是否显式 trust user certs
 */
function trustAnalysis(meta) {
  const target = Number(meta.targetSdk || 0);
  const hasNsc = Boolean(meta.networkSecurityConfig);
  if (target && target <= 23) {
    return { userCaWorks: true, reason: `targetSdk ${target} <= 23，默认信任用户 CA` };
  }
  if (hasNsc) {
    return {
      userCaWorks: null,
      reason: `targetSdk ${target}，但应用带 networkSecurityConfig —— 要看它有没有 trust-anchors 用户证书`,
      hint: '把它 dump 出来看：aapt2 dump xmltree --file res/xml/network_security_config.xml <apk>',
    };
  }
  return {
    userCaWorks: false,
    reason: `targetSdk ${target} >= 24 且没有 networkSecurityConfig，默认**不信任**用户安装的 CA`,
    hint: [
      '三条出路：',
      '  ① 有源码 → 加 networkSecurityConfig 信任用户 CA（最干净，见 docs/network.md）',
      '  ② 系统 CA（需要可写 /system，本机 emulator 版本上不可靠）',
      '  ③ Frida 动态插桩直接读明文（不依赖证书，也能绕过证书固定）',
    ].join('\n'),
  };
}

async function status() {
  const serial = `emulator-${store.load().settings.port}`;
  const running = await runtime.isRunning();
  const mitm = findMitm();
  const out = {
    serial,
    emulatorRunning: running.running,
    mitmproxy: mitm ? { bin: mitm, version: mitmVersion(mitm) } : null,
    caPem: fs.existsSync(CA_PEM) ? CA_PEM : null,
    proxy: running.running ? await currentProxy(serial) : null,
    frida: (() => {
      const r = require('child_process').spawnSync('command', ['-v', 'frida'], { shell: true });
      return r.status === 0 ? String(r.stdout).trim() : null;
    })(),
  };
  return out;
}

/**
 * 从 pcap 里抽取「连了哪些域名」。三条来源：
 *   - 明文 DNS 查询（A/AAAA 记录）
 *   - TLS ClientHello 里的 SNI
 *   - 明文 HTTP 的 Host 头
 *
 * 用系统的 tcpdump 读（macOS 自带），不引 pcap 解析库。
 * 注意：安卓默认会走 DoT/DoH，那种情况下明文 DNS 是空的，只能靠 SNI；
 * 如果应用只发 ECH/加密 SNI，那就只能看 IP 了。
 */
async function hostsFromPcap(file) {
  const sni = new Set();
  const plainDns = new Set();
  const httpHosts = new Set();

  const all = await run('/usr/sbin/tcpdump', ['-nr', file], { timeout: 120000 });
  const text = `${all.stdout}\n${all.stderr}`;

  // TLS SNI：tcpdump 在 -v 以上才会解析出来，所以用简单启发式：
  // 单独再跑一次 -v，抓 ClientHello 那一行里的域名
  const verbose = await run('/usr/sbin/tcpdump', ['-nrv', file], { timeout: 120000 });
  for (const line of `${verbose.stdout}`.split('\n')) {
    // 形如：... Client Hello, ... SNI: example.com
    const m = /SNI[: ]\s*"?([a-z0-9][a-z0-9.-]+\.[a-z]{2,})"?/i.exec(line);
    if (m) sni.add(m[1].toLowerCase());
  }

  for (const line of text.split('\n')) {
    // 明文 DNS 查询：`A? www.example.com.`
    for (const m of line.matchAll(/\s(?:A|AAAA|HTTPS)\?\s+([a-z0-9][a-z0-9.-]+\.[a-z]{2,})\./gi)) {
      plainDns.add(m[1].toLowerCase());
    }
    for (const m of line.matchAll(/Host:\s*([a-z0-9][a-z0-9.:-]+\.[a-z]{2,})/gi)) {
      httpHosts.add(m[1].toLowerCase());
    }
  }

  const dotOnly = /\b853\b/.test(text) && !plainDns.size;
  return {
    sni: [...sni].sort(),
    plainDns: [...plainDns].sort(),
    httpHosts: [...httpHosts].sort(),
    dotOnly,
    packets: text.split('\n').filter((l) => /^\d/.test(l)).length,
  };
}

module.exports = {
  findMitm, mitmVersion, androidCertName,
  installUserCA, installSystemCA,
  setProxy, currentProxy, startPcap, trustAnalysis, status, hostsFromPcap,
  MITM_DIR, CA_PEM, DEFAULT_PORT,
};
