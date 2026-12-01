'use strict';
/**
 * 生成 macOS 的 .app 启动器。
 *
 * 上游在 Windows 上靠 .lnk + 注册表做「双击图标就打开这个应用」，macOS 没有
 * 等价物：Finder 不认 freedesktop 的 .desktop，Launchpad/Dock 只认 .app bundle。
 * 所以每个装好的应用在这里被包装成一个真正的 .app。
 *
 * 两种形态：
 *   applet（默认）
 *     用 osacompile 生成 AppleScript applet，再把 Contents/Resources/applet.icns
 *     换成应用真图标。**只有 applet 才会在 Dock 里显示自己的图标** ——
 *     纯 Info.plist + shell 脚本的 bundle 跑起来 Dock 是通用「exec」图标，
 *     观感差很多。这也是选它的唯一理由。
 *   script
 *     Info.plist + Contents/MacOS 里的 shell 脚本。零工具依赖，最快，
 *     但 Dock 图标是通用的。osacompile 不在或被禁用时的兜底。
 *
 * 启动器做的事只有一件：把控制权交给 CLI 的 __open 子命令，然后立刻退出。
 * 模拟器进程是独立的（up 时已经 detach 到自己的会话），所以 .app 退出不影响应用。
 */

const fs = require('fs');
const path = require('path');

const { run } = require('./ui');

/** 从 label 生成安全的文件名（Finder 允许很多字符，但避开 / : 和结尾点） */
function safeName(label, fallback) {
  let s = String(label || '').trim();
  s = s.replace(/[\u0000-\u001f]/g, '');
  s = s.replace(/[/:\\]/g, '-');
  s = s.replace(/[.]+$/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) s = fallback || 'Android App';
  if (s.length > 80) s = s.slice(0, 80).trim();
  return s;
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** AppleScript 字符串转义（buildApplet 已改成不再拼长命令，保留给以后用） */
function asEscape(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * 启动器实际执行的命令。
 * 用绝对 node 路径 + PATH 兜底：用户换了 node 版本（nvm）时前者会失效，
 * 后者还能救回来。
 *
 * @param {string} pkg 包名
 * @param {{command?: string}} [opts] 直接指定 CLI 子命令（比如安装器用 __install-file "$1"）
 */
function launcherShell(nodePath, cliPath, pkg, opts = {}) {
  const command = opts.command || `__open ${JSON.stringify(pkg)}`;
  return [
    '#!/bin/sh',
    '# 由 apkstart 生成，请勿手改；重装/卸载应用请用 apkstart 命令。',
    `NODE="${nodePath}"`,
    `CLI="${cliPath}"`,
    'if [ ! -x "$NODE" ]; then NODE="$(command -v node 2>/dev/null)"; fi',
    'if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then',
    '  /usr/bin/osascript -e \'display notification "找不到 node，请重新运行 apkstart doctor" with title "ApkStart"\' >/dev/null 2>&1',
    '  exit 1',
    'fi',
    `exec "$NODE" "$CLI" ${command}`,
    '',
  ].join('\n');
}

function infoPlist(o) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${xmlEscape(o.name)}</string>
  <key>CFBundleDisplayName</key><string>${xmlEscape(o.label)}</string>
  <key>CFBundleExecutable</key><string>${xmlEscape(o.executable)}</string>
  <key>CFBundleIdentifier</key><string>${xmlEscape(o.bundleId)}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${xmlEscape(o.version)}</string>
  <key>CFBundleVersion</key><string>${xmlEscape(o.buildVersion)}</string>
  <key>CFBundleIconFile</key><string>${xmlEscape(o.iconName || '')}</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSUIElement</key><false/>
  <key>NSHighResolutionCapable</key><true/>
  <key>ApkStartPackage</key><string>${xmlEscape(o.pkg)}</string>
  <key>ApkStartActivity</key><string>${xmlEscape(o.activity || '')}</string>
</dict>
</plist>
`;
}

/**
 * 生成 .app。
 * @param {object} o
 * @param {string} o.appPath       目标 .app 路径
 * @param {string} o.label         显示名
 * @param {string} o.pkg           包名
 * @param {string} o.activity      启动 component（pkg/Activity）
 * @param {string} o.version
 * @param {string} [o.icnsPath]    已生成的 .icns
 * @param {string} o.nodePath      node 可执行文件绝对路径
 * @param {string} o.cliPath       bin/apkstart.js 绝对路径
 * @param {'applet'|'script'} [o.mode]
 */
async function buildApp(o) {
  const mode = o.mode === 'script' ? 'script' : 'applet';
  const name = safeName(o.label, o.pkg.split('.').pop());
  const executable = mode === 'applet' ? 'applet' : name.replace(/[^\w.-]+/g, '_');
  const bundleId = `com.apkstart.${o.pkg}`;
  const version = String(o.version || '1.0');

  if (fs.existsSync(o.appPath)) {
    try { fs.rmSync(o.appPath, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }

  if (mode === 'applet') {
    const r = await buildApplet({ ...o, name, bundleId, version, executable });
    if (r.ok) return r;
    // applet 失败就静默降级到 script，功能不受影响
    return buildScriptApp({ ...o, name, bundleId, version, executable });
  }
  return buildScriptApp({ ...o, name, bundleId, version, executable });
}

async function buildApplet(o) {
  // 一开始想用 `do shell script "<一大串转义后的命令>"`，但嵌套引号太多、
  // 错一个反斜杠就静默失败。改成：把启动逻辑写成 bundle 里的 launch.sh，
  // applet 只负责「找到自己在哪，然后执行自己的 launch.sh」。
  const appletScript = [
    'set p to POSIX path of (path to me)',
    'if p ends with "/" then set p to text 1 thru -2 of p',
    'do shell script (quoted form of (p & "/Contents/Resources/launch.sh"))',
  ].join('\n');

  const tmp = path.join(path.dirname(o.appPath), `.apkstart-${process.pid}.applescript`);
  try {
    fs.writeFileSync(tmp, appletScript, 'utf8');
    const r = await run('/usr/bin/osacompile', ['-o', o.appPath, tmp], { timeout: 30000 });
    if (r.code !== 0 || !fs.existsSync(path.join(o.appPath, 'Contents', 'Info.plist'))) {
      return { ok: false, error: `osacompile 失败：${(r.stderr || r.stdout || '').trim()}`, mode: 'applet' };
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
  }

  const resources = path.join(o.appPath, 'Contents', 'Resources');
  fs.mkdirSync(resources, { recursive: true });

  // 真正的启动逻辑放在这里，重装时刷新它即可，不用重新 osacompile
  const launchSh = path.join(resources, 'launch.sh');
  fs.writeFileSync(launchSh, launcherShell(o.nodePath, o.cliPath, o.pkg), 'utf8');
  try { fs.chmodSync(launchSh, 0o755); } catch (_) { /* ignore */ }

  // 换图标：applet 的图标文件固定叫 applet.icns
  if (o.icnsPath && fs.existsSync(o.icnsPath)) {
    try {
      fs.copyFileSync(o.icnsPath, path.join(resources, 'applet.icns'));
    } catch (_) { /* 图标失败不影响可用性 */ }
  }

  // 改写 Info.plist 里的名字与标识（plutil 会把二进制/XML 一起处理好）
  const plistOk = await patchPlist(path.join(o.appPath, 'Contents', 'Info.plist'), {
    CFBundleName: o.name,
    CFBundleDisplayName: o.label,
    CFBundleIdentifier: o.bundleId,
    CFBundleShortVersionString: o.version,
    CFBundleVersion: o.version,
    LSUIElement: false,
    ApkStartPackage: o.pkg,
  });

  touchBundle(o.appPath);
  return { ok: true, mode: 'applet', appPath: o.appPath, plistOk };
}

async function buildScriptApp(o) {
  const contents = path.join(o.appPath, 'Contents');
  const macos = path.join(contents, 'MacOS');
  const resources = path.join(contents, 'Resources');
  fs.mkdirSync(macos, { recursive: true });
  fs.mkdirSync(resources, { recursive: true });

  const exe = path.join(macos, o.executable);
  fs.writeFileSync(exe, launcherShell(o.nodePath, o.cliPath, o.pkg), { mode: 0o755 });
  try { fs.chmodSync(exe, 0o755); } catch (_) { /* ignore */ }

  let iconName = '';
  if (o.icnsPath && fs.existsSync(o.icnsPath)) {
    iconName = o.name;
    try {
      fs.copyFileSync(o.icnsPath, path.join(resources, `${iconName}.icns`));
    } catch (_) {
      iconName = '';
    }
  }

  fs.writeFileSync(path.join(contents, 'Info.plist'), infoPlist({
    name: o.name,
    label: o.label,
    executable: o.executable,
    bundleId: o.bundleId,
    version: o.version,
    buildVersion: o.version,
    iconName,
    pkg: o.pkg,
    activity: o.activity,
  }), 'utf8');

  fs.writeFileSync(path.join(contents, 'PkgInfo'), 'APPL????', 'utf8');
  touchBundle(o.appPath);
  return { ok: true, mode: 'script', appPath: o.appPath };
}

/** 让 Launch Services 重新读图标，不必等她自己发现 */
function touchBundle(appPath) {
  const now = new Date();
  try { fs.utimesSync(appPath, now, now); } catch (_) { /* ignore */ }
  // 有 lsregister 就顺手登记一下，Finder 立刻能显示图标
  const lsr = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
  if (fs.existsSync(lsr)) {
    run(lsr, ['-f', appPath], { timeout: 20000 }).catch(() => { /* ignore */ });
  }
}

/**
 * 改 plist 里的几个 key。
 *
 * 不能用「字符串替换」：osacompile 产出的 plist 里 key 顺序和嵌套结构都可能变，
 * 而 `</dict>` 的第一个匹配往往是**嵌套字典**的结束标签（实测把 CFBundleIdentifier
 * 之类塞进了 LSMinimumSystemVersionByArchitecture 里面，plutil 校验能过但 Launch
 * Services 读不到）。所以统一走 plutil：它能处理 XML / 二进制两种格式，
 * 也能正确处理 key 路径。
 */
async function patchPlist(plistPath, values) {
  if (!fs.existsSync(plistPath)) return false;
  let ok = true;
  for (const [k, v] of Object.entries(values)) {
    const isBool = typeof v === 'boolean';
    const typeFlag = isBool ? '-bool' : '-string';
    const text = isBool ? (v ? 'YES' : 'NO') : String(v);
    // 已存在就 -replace，不存在就 -insert
    let r = await run('/usr/bin/plutil', ['-replace', k, typeFlag, text, plistPath], { timeout: 10000 });
    if (r.code !== 0) {
      r = await run('/usr/bin/plutil', ['-insert', k, typeFlag, text, plistPath], { timeout: 10000 });
    }
    if (r.code !== 0) ok = false;
  }
  return ok;
}

/** 删除 .app（含 Finder 缓存刷新） */
function removeApp(appPath) {
  try {
    if (fs.existsSync(appPath)) {
      fs.rmSync(appPath, { recursive: true, force: true });
      return true;
    }
  } catch (_) { /* ignore */ }
  return false;
}

module.exports = { buildApp, removeApp, safeName, patchPlist, launcherShell, infoPlist };
