'use strict';
/**
 * .apk 文件关联（让 Finder 里双击 APK 就开始装）。
 *
 * Windows 上这件事是一条注册表命令，macOS 要绕三层：
 *
 *   1. 得有一个**真正的 .app** 在 Info.plist 里声明 CFBundleDocumentTypes；
 *   2. 那个类型得作为 UTI 导出（UTExportedTypeDeclarations），否则系统只把它
 *      当成无主二进制文件，「打开方式」里根本不会出现我们；
 *   3. 登记到 Launch Services（lsregister），Finder 才看得见。
 *
 * 还有第 4 个坑，是实测才发现的：**Finder 传文档走的是 Apple Event（odoc），
 * 不是命令行参数**。用 shell 脚本做可执行文件的 bundle 收不到 `$1` ——
 * 第一次实现就是拿 `__install-file "$1"` 去接，结果日志里永远是空路径。
 * 只有 AppleScript applet 才有 `on open (theFiles)` 处理器。
 * 所以安装器必须用 osacompile 生成，不能图省事写 shell 脚本。
 *
 * 设成**默认**打开方式需要 LSSetDefaultRoleHandlerForContentType，
 * 系统没暴露命令行版本；duti 是最轻的替代：
 *   - 装了 duti：自动设为默认；
 *   - 没装：只做到「打开方式里能选到」，然后给出手动步骤。
 * 这里不偷偷装 brew 包，也不碰私有 API。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const store = require('./store');
const appbundle = require('./appbundle');
const { run } = require('./ui');

const UTI = 'com.apkstart.android-package';
const BUNDLE_ID = 'com.apkstart.installer';
const APP_NAME = 'ApkStart Installer';

const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const OSACOMPILE = '/usr/bin/osacompile';
const PLUTIL = '/usr/bin/plutil';

function installerPath() {
  const settings = store.load().settings;
  return path.join(settings.appsDir, `${APP_NAME}.app`);
}

/**
 * applet 脚本：收到文件就把路径交给 install-file.sh。
 *
 * `path to me` 拿到的是自己的 bundle 路径，这样即使用户把 app 拖到别处也能跑。
 * 不用 `do shell script "…长命令…"` 是为了避免层层转义。
 */
const APPLET_SCRIPT = [
  'on open (theFiles)',
  '  set bundlePath to POSIX path of (path to me)',
  '  if bundlePath ends with "/" then set bundlePath to text 1 thru -2 of bundlePath',
  '  set runner to bundlePath & "/Contents/Resources/install-file.sh"',
  '  repeat with aFile in theFiles',
  '    set filePath to POSIX path of aFile',
  '    try',
  '      do shell script (quoted form of runner) & " " & (quoted form of filePath)',
  '    on error errMsg',
  '      display notification errMsg with title "ApkStart 安装失败"',
  '    end try',
  '  end repeat',
  'end open',
  '',
  'on run',
  '  display notification "把 .apk 拖到这里，或直接双击一个 .apk" with title "ApkStart"',
  'end run',
  '',
].join('\n');

/** 文件类型声明：既声明 UTI，也声明「我处理 .apk」 */
const DOC_TYPES = {
  CFBundleDocumentTypes: [
    {
      CFBundleTypeName: 'Android Package',
      CFBundleTypeRole: 'Editor',
      LSHandlerRank: 'Owner',
      LSItemContentTypes: [UTI],
      CFBundleTypeExtensions: ['apk'],
    },
  ],
  UTExportedTypeDeclarations: [
    {
      UTTypeIdentifier: UTI,
      UTTypeDescription: 'Android Package',
      UTTypeConformsTo: ['public.data', 'public.archive'],
      UTTypeTagSpecification: {
        'public.filename-extension': ['apk'],
        'public.mime-type': ['application/vnd.android.package-archive'],
      },
    },
  ],
};

/**
 * 往 plist 里塞文档类型声明。
 *
 * 不用 plutil -insert 逐条插：CFBundleDocumentTypes 是「数组套字典」，
 * 命令行拼这种嵌套结构非常容易错。改成 JSON 往返：
 *   plist → json → JS 里改 → json → plist，
 * 二进制/XML 两种源格式都吃得下，也不用担心破坏原有键。
 */
async function addDocumentTypes(plistPath) {
  const toJson = await run(PLUTIL, ['-convert', 'json', '-o', '-', plistPath], { timeout: 10000 });
  if (toJson.code !== 0) return { ok: false, error: toJson.stderr.trim() };

  let obj;
  try {
    obj = JSON.parse(toJson.stdout);
  } catch (e) {
    return { ok: false, error: `plist 转 JSON 失败：${e.message}` };
  }

  Object.assign(obj, {
    CFBundleDisplayName: 'ApkStart',
    CFBundleIdentifier: BUNDLE_ID,
    CFBundleShortVersionString: '1.0',
    CFBundleVersion: '1',
    LSUIElement: false,
    ...DOC_TYPES,
  });

  const tmp = plistPath + '.json';
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    const back = await run(PLUTIL, ['-convert', 'xml1', '-o', plistPath, tmp], { timeout: 10000 });
    if (back.code !== 0) return { ok: false, error: back.stderr.trim() };
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
  }
  return { ok: true };
}

/**
 * 生成（覆盖）安装器 .app。
 * @returns {Promise<{ok: boolean, appPath: string, error?: string}>}
 */
async function buildInstaller() {
  const appPath = installerPath();
  fs.mkdirSync(path.dirname(appPath), { recursive: true });
  if (fs.existsSync(appPath)) {
    try { fs.rmSync(appPath, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }

  const tmpScript = path.join(path.dirname(appPath), `.apkstart-installer-${crypto.randomBytes(3).toString('hex')}.applescript`);
  try {
    fs.writeFileSync(tmpScript, APPLET_SCRIPT, 'utf8');
    const r = await run(OSACOMPILE, ['-o', appPath, tmpScript], { timeout: 30000 });
    if (r.code !== 0 || !fs.existsSync(path.join(appPath, 'Contents', 'Info.plist'))) {
      return { ok: false, appPath, error: `osacompile 失败：${(r.stderr || r.stdout || '').trim()}` };
    }
  } finally {
    try { fs.unlinkSync(tmpScript); } catch (_) { /* ignore */ }
  }

  const resources = path.join(appPath, 'Contents', 'Resources');
  fs.mkdirSync(resources, { recursive: true });

  // 真正干活的脚本：Finder 传进来的文件路径作为 $1
  const runner = path.join(resources, 'install-file.sh');
  fs.writeFileSync(runner, appbundle.launcherShell(
    process.execPath,
    path.resolve(__dirname, '..', 'bin', 'apkstart.js'),
    '',
    { command: '__install-file "$1"' },
  ), 'utf8');
  try { fs.chmodSync(runner, 0o755); } catch (_) { /* ignore */ }

  // 门面图标：拿一个已装应用的 icns 复用，没有就算了
  const anyIcon = store.listApps().map((a) => a.iconPath).find((p) => p && fs.existsSync(p));
  if (anyIcon) {
    try { fs.copyFileSync(anyIcon, path.join(resources, 'applet.icns')); } catch (_) { /* ignore */ }
  }

  const plist = await addDocumentTypes(path.join(appPath, 'Contents', 'Info.plist'));
  if (!plist.ok) return { ok: false, appPath, error: plist.error };

  return { ok: true, appPath };
}

/** 登记到 Launch Services（Finder 靠这个才知道我们有 apk 类型） */
function register(appPath) {
  if (!fs.existsSync(LSREGISTER)) return false;
  const r = require('child_process').spawnSync(LSREGISTER, ['-f', appPath], { timeout: 30000 });
  return r.status === 0;
}

function unregister(appPath) {
  if (!fs.existsSync(LSREGISTER)) return false;
  const r = require('child_process').spawnSync(LSREGISTER, ['-u', appPath], { timeout: 30000 });
  return r.status === 0;
}

function dutiAvailable() {
  const r = require('child_process').spawnSync('duti', ['-h'], { stdio: 'ignore' });
  // duti -h 也会返回非 0，用「能不能找到可执行文件」判断
  return !r.error;
}

/**
 * 打开文件关联。
 * @returns {Promise<{ok: boolean, appPath: string, defaultSet: boolean, registered: boolean, error?: string}>}
 */
async function enable() {
  const built = await buildInstaller();
  if (!built.ok) {
    return { ok: false, appPath: built.appPath, defaultSet: false, registered: false, error: built.error };
  }

  const registered = register(built.appPath);
  let defaultSet = false;
  if (dutiAvailable()) {
    // duti -s <bundle id> <extension> <role>，all = 所有角色
    const r = await run('duti', ['-s', BUNDLE_ID, '.apk', 'all'], { timeout: 20000 });
    defaultSet = r.code === 0;
  }
  return { ok: true, appPath: built.appPath, defaultSet, registered };
}

/** 关掉文件关联：先从 Launch Services 注销，再删目录 */
async function disable() {
  const appPath = installerPath();
  if (fs.existsSync(appPath)) {
    unregister(appPath);
    try { fs.rmSync(appPath, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  if (dutiAvailable()) {
    // 交还给系统（-d 是「取消默认」）
    await run('duti', ['-d', '.apk', 'all'], { timeout: 20000 }).catch(() => {});
  }
  return { ok: true };
}

function status() {
  const appPath = installerPath();
  return { installed: fs.existsSync(appPath), appPath, duti: dutiAvailable(), uti: UTI };
}

module.exports = {
  enable, disable, status, buildInstaller, register, unregister,
  installerPath, UTI, BUNDLE_ID, APP_NAME, dutiAvailable, DOC_TYPES,
};
