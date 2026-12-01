'use strict';
/**
 * 业务动作：装 APK、开应用、列应用、卸应用。
 *
 * 这是整个项目的主流程，CLI 和 .app 启动器都调这里，保证「命令行」和
 * 「双击图标」走的是同一份逻辑。
 */

const fs = require('fs');
const path = require('path');

const adb = require('./adb');
const apk = require('./apk');
const runtime = require('./runtime');
const store = require('./store');
const icon = require('./icon');
const placeholder = require('./placeholder');
const appbundle = require('./appbundle');
const ui = require('./ui');

/** `am start -n` 要的 component 形式：pkg/Activity */
function componentOf(pkg, activity) {
  if (!activity) return '';
  if (activity.startsWith(`${pkg}/`)) return activity;
  if (activity.startsWith('.')) return `${pkg}/${pkg}${activity}`;
  if (!activity.includes('.')) return `${pkg}/${pkg}.${activity}`;
  return `${pkg}/${activity}`;
}

/** 应用自己的 Activity 已经在跑吗（避免重复 am start 把界面重置回首页） */
async function currentTopComponent(serial) {
  const r = await adb.shell(serial, ['dumpsys', 'activity', 'activities'], { ignoreError: true, timeout: 30000 });
  const m = /mResumedActivity.*?([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/.exec(r);
  return m ? `${m[1]}/${m[2]}` : '';
}

/**
 * 装一个 APK。
 * @param {string} apkPath
 * @param {object} [opts] { launch, cold, quiet, onProgress }
 * @returns {Promise<object>}
 */
async function install(apkPath, opts = {}) {
   const resolved = path.resolve(apkPath);
  if (!fs.existsSync(resolved)) throw new Error(`找不到文件：${apkPath}`);
  const settings = store.load().settings;
  const progress = opts.onProgress || (() => {});

  // 1) 先离线解析：包名/入口/方向/图标，全都在装之前就能拿到
  progress('解析 APK');
  let meta;
  try {
    meta = await apk.analyze(resolved, { aapt2: opts.aapt2 });
  } catch (e) {
    throw new Error(`解析 APK 失败：${e.message}`);
  }
  if (!meta.pkg) throw new Error('这个 APK 解析不出包名，可能不是标准 APK（XAPK/APKS 需要先解包）');
  if (!meta.activity) {
    throw new Error(`${meta.pkg} 没有 LAUNCHER 入口（不是可启动的应用，比如是主题包或插件）`);
  }

  // 2) 运行时：没建 AVD 就建，方向不对就切面板（切完要冷启动）
  const avdName = settings.avdName;
  let restarted = false;
  if (!runtime.exists(avdName)) {
    progress('创建模拟器');
    const r = await runtime.createAvd({ name: avdName });
    if (!r.ok) throw new Error(r.error);
  }

  progress(`对齐面板方向（${meta.orientationKind}）`);
  const panel = await runtime.ensurePanel(meta.orientationKind, {
    onTick: (m) => progress(m),
  });
  if (!panel.ok) throw new Error(panel.error || '面板方向切换失败');
  restarted = Boolean(panel.restarted);

  progress('启动模拟器');
  const booted = await runtime.boot({
    cold: opts.cold || restarted,
    onTick: (m) => progress(m),
  });
  if (!booted.ok) throw new Error(booted.error || '模拟器启动失败');
  const serial = booted.serial;

  // 3) 安装
  progress(`安装 ${meta.pkg}`);
  const inst = await adb.install(serial, resolved, { replace: true, grant: true });
  if (!inst.ok) {
    const hint = /INSTALL_FAILED_OLDER_SDK/.test(inst.message)
      ? '\n这个 APK 要求的 Android 版本比模拟器高，换一台更高 API 的镜像。'
      : /INSTALL_FAILED_INVALID_APK|INSTALL_PARSE_FAILED/.test(inst.message)
        ? '\nAPK 本身损坏或签名不完整（分卷 APK 需要 base + split 一起装）。'
        : /INSTALL_FAILED_TEST_ONLY/.test(inst.message)
          ? '\n这是测试包，先跑 apkstart install --test-only。'
          : '';
    throw new Error(`安装失败：${inst.message || `退出码 ${inst.code}`}${hint}`);
  }

  // 4) 图标 → .icns。APK 里没图（不少包真的没有）就画一个首字母占位图，
  //    否则十几个 .app 在 Finder 里全长得一模一样，等于没有图标。
  progress('生成图标');
  const iconDir = path.join(store.DATA_DIR, 'icons');
  fs.mkdirSync(iconDir, { recursive: true });
  const iconPath = path.join(iconDir, `${meta.pkg}.icns`);
  let iconOk = false;
  let iconSource = 'none';

  if (meta.iconBuffer) {
    const extMatch = /\.(png|webp|jpe?g)$/i.exec(meta.iconFile || '');
    const conv = await icon.imageToIcns(meta.iconBuffer, extMatch ? extMatch[1] : 'png', iconPath);
    if (conv.ok) {
      iconOk = true;
      iconSource = 'apk';
    }
  }

  if (!iconOk && placeholder.available()) {
    const pngPath = path.join(iconDir, `${meta.pkg}.placeholder.png`);
    const ph = await placeholder.render({ label: meta.label, pkg: meta.pkg, outPath: pngPath });
    if (ph.ok) {
      const conv = await icon.imageToIcns(fs.readFileSync(pngPath), 'png', iconPath);
      if (conv.ok) {
        iconOk = true;
        iconSource = 'placeholder';
      }
    }
  }

  // 5) 生成 .app
  progress('生成启动器');
  const appsDir = settings.appsDir;
  fs.mkdirSync(appsDir, { recursive: true });
  const appName = appbundle.safeName(meta.label, meta.pkg.split('.').pop());
  let appPath = path.join(appsDir, `${appName}.app`);
  // 名字撞车（两个应用同名）时用包名区分，不能互相覆盖
  if (fs.existsSync(appPath)) {
    const prev = store.getApp(meta.pkg);
    const sameOwner = prev && prev.appPath === appPath;
    if (!sameOwner) appPath = path.join(appsDir, `${appName} (${meta.pkg}).app`);
  }

  const built = await appbundle.buildApp({
    appPath,
    label: meta.label,
    name: appName,
    pkg: meta.pkg,
    activity: componentOf(meta.pkg, meta.activity),
    version: meta.versionName || '1.0',
    icnsPath: iconOk ? iconPath : '',
    nodePath: process.execPath,
    cliPath: path.resolve(__dirname, '..', 'bin', 'apkstart.js'),
    mode: opts.mode,
  });

  const record = {
    pkg: meta.pkg,
    label: meta.label,
    realActivity: meta.activity,
    component: componentOf(meta.pkg, meta.activity),
    orientation: meta.orientation,
    orientationKind: meta.orientationKind,
    versionCode: meta.versionCode,
    versionName: meta.versionName,
    minSdk: meta.minSdk,
    targetSdk: meta.targetSdk,
    apkPath: resolved,
    appPath,
    iconPath: iconOk ? iconPath : '',
    iconSource,
    launchMode: built.mode,
    installedAt: new Date().toISOString(),
  };
  store.putApp(record);

  // 6) 要不要顺手打开
  if (opts.launch !== false && settings.autoLaunch) {
    progress('启动应用');
    await launch(meta.pkg, { serial, onProgress: progress });
  }

  return { ok: true, app: record, panel: panel.panel, iconOk, iconSource, serial };
}

/**
 * 打开已装应用。已装应用未注册时（比如手装的 APK）退化成直接 am start。
 * @param {string} query 包名或应用名的一部分
 */
async function launch(query, opts = {}) {
  const settings = store.load().settings;
  const progress = opts.onProgress || (() => {});
  const hits = store.findApps(query);
  let app = null;
  if (hits.length === 1) app = hits[0];
  else if (hits.length > 1) {
    throw new Error(`「${query}」匹配到多个应用：${hits.map((a) => `${a.label}(${a.pkg})`).join('、')}`);
  } else if (/^[a-zA-Z0-9_.]+$/.test(query)) {
    app = { pkg: query, realActivity: '', component: '', orientationKind: 'auto', appPath: '' };
  } else {
    throw new Error(`没有找到应用「${query}」，先用 apkstart list 看看装了什么`);
  }

  // 面板方向：已知就对齐，未知就保持现状
  if (app.orientationKind && app.orientationKind !== 'auto') {
    const panel = await runtime.ensurePanel(app.orientationKind, { onTick: (m) => progress(m) });
    if (!panel.ok) throw new Error(panel.error || '面板方向切换失败');
    if (opts.onProgress && panel.panel) opts.onProgress('');
  }

  progress('确保模拟器已启动');
  const booted = await runtime.boot({ onTick: (m) => progress(m) });
  if (!booted.ok) throw new Error(booted.error || '模拟器启动失败');
  const serial = opts.serial || booted.serial;

  progress(`启动 ${app.label || app.pkg}`);
  const component = app.component || (app.realActivity ? componentOf(app.pkg, app.realActivity) : '');
  const already = await adb.hasPackage(serial, app.pkg);

  if (!already) throw new Error(`${app.pkg} 不在模拟器里，可能被清掉了，重新跑 apkstart install`);

  if (component && !opts.force) {
    const top = await currentTopComponent(serial);
    if (top && top.toLowerCase().startsWith(component.toLowerCase().split('/')[0])) {
      // 已经在最前面了：不重新 am start，否则界面会被重置回首页
      await runtime.focusWindow(booted.pid);
      return { ok: true, serial, component, reused: true };
    }
  }

  if (component) {
    const r = await adb.amStart(serial, component);
    if (r.code !== 0) throw new Error(`启动失败：${(r.stderr || r.stdout || '').trim()}`);
  } else {
    // 不知道入口时用 monkey 让系统自己挑 LAUNCHER activity
    const r = await adb.dev(serial, ['shell', 'monkey', '-p', app.pkg, '-c', 'android.intent.category.LAUNCHER', '1']);
    if (r.code !== 0) throw new Error(`启动失败：${(r.stderr || r.stdout || '').trim()}`);
  }

  if (settings.focusWindow) {
    // 窗口刚创建时可能还没映射，等一下再提前台
    await new Promise((r) => setTimeout(r, 600));
    await runtime.focusWindow(booted.pid);
  }
  return { ok: true, serial, component };
}

/** 卸载：模拟器里删包 + 删 .app + 删记录 */
async function uninstall(query) {
  const hits = store.findApps(query);
  if (!hits.length) throw new Error(`没有找到应用「${query}」`);
  if (hits.length > 1) throw new Error(`「${query}」匹配到多个应用，请用包名`);
  const app = hits[0];

  const state = store.load();
  if (runtime.exists(state.settings.avdName)) {
    const running = await runtime.isRunning();
    if (running.running) {
      const serial = `emulator-${state.settings.port}`;
      const r = await adb.dev(serial, ['uninstall', app.pkg], { timeout: 60000 });
      if (r.code !== 0 && /Failure/.test(r.stderr)) {
        // 删不掉不阻止本地清理，只提示
      }
    }
  }

  appbundle.removeApp(app.appPath);
  store.removeApp(app.pkg);
  return { ok: true, app };
}

/** 应用列表（带 .app 是否存在、模拟器里是否还在的标记） */
async function list(opts = {}) {
  const apps = store.listApps();
  let serial = '';
  const state = store.load();
  const running = await runtime.isRunning().catch(() => ({ running: false }));
  if (running.running) serial = `emulator-${state.settings.port}`;

  const out = [];
  for (const a of apps) {
    let onDevice = null;
    if (serial) {
      onDevice = await adb.hasPackage(serial, a.pkg).catch(() => null);
    }
    out.push({
      ...a,
      appExists: Boolean(a.appPath && fs.existsSync(a.appPath)),
      iconExists: Boolean(a.iconPath && fs.existsSync(a.iconPath)),
      onDevice,
    });
  }
  return out;
}

module.exports = { install, launch, uninstall, list, componentOf, currentTopComponent };
