# ApkStart for macOS

**把 Android APK 变成能双击启动的 .app —— 复用你机器上已有的 Android SDK，而不是再下载一份 830MB 的运行时。**

这是 [`RoutineMiku/apkstart`](https://github.com/RoutineMiku/apkstart) 的 macOS 版本，但**不是移植**：原项目那个「每个应用一个原生窗口」的核心魔法依赖 Windows 的 `SetParent` 跨进程窗口重父化，macOS 没有对应 API，那 1471 行 PowerShell 无从复用。这里换了一条路。

---

## 和上游的关键区别

| | 上游 apkstart (Windows) | 本项目 (macOS) |
|---|---|---|
| 运行时来源 | **自带** emulator + 系统镜像（分发 830MB ~ 1.3GB） | **复用** 本机 Android SDK（程序本体 < 300KB） |
| 「应用即窗口」 | `SetParent` 把模拟器窗口嵌进自己的 Electron 窗口 | 用模拟器自己的原生窗口（上游称「独立窗口模式」） |
| 快捷方式 | `.lnk` + 注册表 | 生成真正的 `.app` bundle（AppleScript applet） |
| 双击 APK | 注册表文件关联 | UTI 声明 + Launch Services |
| 窗口图标/标题 | Win32 `user32.dll` 改 | applet 的 `applet.icns` |
| 硬件加速 | WHPX / AEHD | Hypervisor.Framework (HVF) |
| 面板方向技巧 | ✅ 相同 | ✅ 相同（这是唯一值得照搬的技术点） |

**代价说清楚**：模拟器窗口是它自己的窗口，所以 Dock 里会多一个图标，标题栏是模拟器自己的（写的是 AVD 名字），而不是应用名。换来的是方向、缩放、输入、键盘全由模拟器自己处理，不会出现信箱黑边、坐标错位、Z 序打架那一整类问题。

---

## 环境要求

- macOS 11+（Intel 或 Apple Silicon）
- **Android SDK**：装了 Android Studio 就有，或手动装齐这四件
  - `platform-tools`（adb）
  - `emulator`
  - `cmdline-tools`（avdmanager）
  - 一个系统镜像，**ABI 要和本机架构一致**
- Node.js ≥ 18（**零第三方依赖**，不需要 `npm install`）

Apple Silicon 注意：HVF 不能跑 x86_64 镜像（那是纯软件翻译，慢到不可用），必须用 `arm64-v8a` 镜像。`apkstart doctor` 会按本机架构自动挑。

```
apkstart doctor
```

会逐项检查 SDK / adb / emulator / avdmanager / aapt2 / 系统镜像 / HVF 加速 / AVD / sips+iconutil，有缺的直接告诉你去 SDK Manager 里勾哪一项。

---

## 快速开始

```bash
# 0. 自检（先跑这个）
node bin/apkstart.js doctor

# 1. 建一个 apkstart 专用的 AVD（竖屏 720x1280 @320dpi）
node bin/apkstart.js init

# 2. 装一个 APK —— 会解析清单、对齐面板方向、adb install、
#    把 APK 里的图标转成 .icns、生成 .app 到 ~/Applications/ApkStart/
node bin/apkstart.js install ~/Downloads/某应用.apk

# 3. 之后就可以在 Finder / Launchpad 里双击那个 .app 了
```

想要「双击 .apk 就开始装」：

```bash
node bin/apkstart.js assoc on
```

装了 [`duti`](https://github.com/agrmohit/duti) 的话会自动设成默认打开方式；没装就手动：
右键任意 `.apk` → 显示简介 → 打开方式 → 选「ApkStart Installer」→ **全部更改**。

---

## 命令

```
doctor                        环境自检（先跑这个）
init [--force] [--image X]    创建专用 AVD
tune [--restart]              把性能调优写进 AVD 配置
up [--cold]                   启动模拟器
down [--force]                关闭模拟器（默认等快照存完；--force 不存）
status                        运行时状态

install <a.apk> [更多.apk]    安装并生成 .app
    --no-launch               装完不自动打开
    --cold                    这次冷启动（不用快照）
    --script-mode             用纯 shell 启动器（Dock 图标是通用的）
    --no-aapt2                不给 aapt2 参与解析（纯 JS 路径）

open <包名|应用名>            打开已装应用
list                          列出已装应用
info <包名|应用名>            详细信息
uninstall <包名|应用名>       卸载（删 .app + 模拟器里的包）
log [--n 200]                 模拟器日志
settings [键 [值]]            看/改设置
assoc [on|off]                .apk 文件关联
```

---

## 它是怎么工作的

```
双击 .apk（或 apkstart install）
   │
   ├─ 离线解析 AndroidManifest.xml（手写二进制 AXML 解析，零依赖）
   │    → 包名、launcher Activity、screenOrientation、图标资源
   │    → 有 aapt2 时再用 aapt2 dump badging 补上「资源引用型的 label/icon」
   │
   ├─ 面板方向对齐
   │    竖屏应用 → hw.lcd 720x1280；横屏应用 → 1280x720
   │    （方向不同才需要重启模拟器，约 40 秒；同方向是秒开）
   │
   ├─ adb install -r -g
   │
   ├─ 图标：APK 内 PNG/WebP → sips 缩放 → iconutil 打 .icns
   │    包里没图标 → qlmanage 渲染一个「首字母渐变磁贴」当占位
   │
   └─ 生成 .app（osacompile applet，Dock 里才有自己的图标）
         Contents/Resources/launch.sh  →  exec node cli __open <包名>

双击那个 .app
   │
   └─ applet → launch.sh → __open → adb shell am start -n <pkg>/<Activity>
         → 模拟器窗口提到前台
```

### 面板方向为什么必须改 AVD 配置

安卓画面的**形状**由 AVD 的 `hw.lcd.width/height`（物理面板）决定，不是窗口大小。
`wm size` 只能覆盖逻辑分辨率，改不了面板形状；竖屏应用跑在横屏面板上，系统会
给它一个信箱式的中间窄条，两侧补黑，换窗口大小 / 改 letterbox 样式都填不满。

所以只能改 `config.ini` 再重启。这和上游的处理方式一致 —— 这是唯一值得照搬的技术点。

`screenOrientation` 的枚举值是 `-1 unspecified, 0 landscape, 1 portrait, ...`。
**注意 `landscape = 0`**：按「0 = undefined」来排表的话，横屏应用会被完全识别不出来，
而竖屏因为恰好是 `1` 会蒙对 —— 这种 bug 在界面上只表现为「有些应用窗口形状不对」，
非常难查。`test/run.js` 里专门锁了这张表。

---

## 设计取舍（都是踩出来的）

**为什么不用 Electron？** 上游需要 Electron 是因为要托管那个被 `SetParent` 嵌入的
窗口。macOS 上不需要嵌入，就没有任何 GUI 需求 —— 双击 `.app` 时连终端都不出现。
纯 Node + 一个 applet 就够了，启动更快、依赖更少。

**为什么安装器必须是 AppleScript applet？** Finder 打开文档走的是 **Apple Event
（`odoc`）**，不是命令行参数。用 shell 脚本做可执行文件的 bundle 收不到 `$1` ——
第一次实现就是这么做的，日志里永远是空路径。只有 applet 有 `on open (theFiles)`。

**为什么 .app 里的启动器用 applet 而不是 shell 脚本？** 只有 applet 会在 Dock 里
显示自己的图标。shell 脚本 bundle 跑起来 Dock 是通用「exec」图标，观感差很多。

**为什么占位图标走 qlmanage 渲染 SVG？** 想在图标上画应用名首字母，直接写 PNG 就得
自带点阵字体。改成 SVG `<text>` + `qlmanage -t` 渲染，排版用系统字体，中英文都对，
复杂度差一个量级。

**为什么零依赖？** 上游的卖点之一是「壳层零第三方依赖、ZIP/PNG/ICO/AXML 都手写」。
这条值得保留：`npm install` 都不需要，clone 下来就能跑，也不怕依赖腐烂。

---

## 已知限制

这些是**目前没做**的，不是 bug：

- **Dock 里多一个图标**：模拟器窗口是独立进程。上游用 SetParent 才能避免。
- **窗口标题是模拟器自己的**（`Android Emulator - apkstart:5554`），不是应用名。
  macOS 没有公开 API 改别人的 Qt 窗口标题。
- **切方向要 40 秒**：改面板必须重启模拟器。上游同样有这个代价。
- **不分卷安装**：XAPK / `.apks` 需要先解包，再分别 `adb install-multiple`。
- **没有共享目录同步**：上游有 `%USERPROFILE%\ApkStartShared` ↔ `/sdcard/ApkStartShared`。
- **没有多窗口 / 容器会话**（上游的 freeform 墓碑机制）。
- **没有开机自启、自动更新**。
- **没装 duti 时** `.apk` 默认打开方式要手动设一次。

---

## 性能

模拟器慢的成因有三种，修法完全不同，所以第一步永远是**量**，不是调：

```bash
node test/bench.js                 # 量一次，看 p50/p95/Janky 和停顿来源
node test/ab.js                    # A/B 对照（两组配置各测 3 轮取中位数）
node test/sweep.js                 # 一次扫一组配置
```

指标取自 Android 自己的 `gfxinfo`（应用真实渲染耗时）。三种成因怎么区分：

| 现象 | 说明 | 查法 |
|---|---|---|
| 一直卡、帧率低 | GPU 走了软件渲染 | `adb shell dumpsys SurfaceFlinger \| grep GLES` → 出现 `SwiftShader` 就是软件渲染 |
| 完全没有加速 | 加速器没生效 | `emulator -accel-check`（退出码 0 = 可用） |
| 周期性长停顿 | 资源不足：核不够 / 宿主换页 | 看 `SlowDraw` / `MissedVsync` 计数 + 宿主 `vm_stat` |

本机实测（Intel i9-9880H / AMD 5500M / macOS 14，3 轮取中位数）：

| 配置 | Janky | p50 | p95 | SlowDraw |
|---|---|---|---|---|
| avdmanager 默认（4 核 / 16bit / heap 32M） | 17.3% | 22ms | 53ms | 26 |
| **调优后（8 核 / 32bit / heap 256M）** | **1.7%** | **18ms** | **28ms** | **3** |

两条实测结论：

1. **核数是最大的单点。** `avdmanager` 默认只给 4 核，而 Android 自己就要
   吃掉 SurfaceFlinger + system_server + App UI + RenderThread 好几个线程，
   4 核编不动就排队。给到物理核数后卡顿帧掉了一个数量级。
   （`apkstart tune` 按宿主物理核数自动选，上限 8。）
2. **加内存反而更卡。** 4G 比 2G 的卡顿率更高 —— 不是 guest 不需要内存，
   而是宿主空闲内存不够时会把 qemu 的 guest RAM 换出去，一次换页就是几百毫秒的
   停顿。所以默认保持 2G，宿主内存充裕再自己加。
3. **`hw.lcd.depth=16` → `32`** 也贡献了一部分（16bit 面板要额外做抖动/转换）。

### 开机从 40 秒降到 4.5 秒

这件事比帧率更容易被误判成「性能差」：模拟器退出时会写一份快照（含整份 guest RAM），
存在 `snapshots/default_boot`。从快照恢复只要 **4.5s**，冷启动要 **40s**。

早期版本的 `shutdown()` 只等 5 秒就 `SIGKILL`，快照经常写不完 → 每次开机都退回冷启动。
现在默认耐心等到进程真正退出（上限 90s），只有超时才强杀，并且会明确告诉你快照有没有存上。

想跳过快照换一次干净的冷启动：`apkstart up --cold`；
想不存快照立刻关掉：`apkstart down --force`。

> 面板方向切换必须重启模拟器（约 40s 冷启动），这是上游同样付出的代价。
> 同方向的应用之间切换是秒开（走快照恢复）。

## 目录结构

```
bin/apkstart.js       CLI 入口与路由
lib/
  sdk.js              Android SDK 定位（按本机架构挑镜像）
  adb.js              adb 薄封装（所有安卓操作都走这里）
  runtime.js          AVD 建/开机/切面板/关机、窗口提前台
  axml.js             二进制 AndroidManifest.xml 解析（手写）
  zip.js              最小 ZIP 读取（按偏移随机读，不整包载入）
  apk.js              APK 元信息：包名/入口/方向/图标（aapt2 + 纯 JS 双路径）
  icon.js             PNG/WebP → .icns（sips + iconutil）
  placeholder.js      无图标时画首字母磁贴（SVG + qlmanage）
  appbundle.js        生成 .app（applet / script 两种形态）
  assoc.js            .apk 文件关联（UTI + Launch Services）
  store.js            ~/.apkstart/apps.json
  doctor.js           环境自检
  ops.js              装 / 开 / 卸 / 列（主流程，CLI 和 .app 共用）
  ui.js               终端输出、进度、通知、跑命令
test/
  run.js              单元测试（不需要模拟器）
  bench.js            性能基准（gfxinfo 帧统计）
  ab.js / sweep.js    性能 A/B 对照与配置扫描
  fixtures/           从源码重建测试 APK 的脚本（aapt2+javac+d8+apksigner）
```

数据都放在 `~/.apkstart`（`apps.json` / `icons/` / `logs/`），
`.app` 放在 `~/Applications/ApkStart/`（可被 Launchpad 索引）。
程序目录删了也不会丢已装应用。

---

## 测试

```bash
node test/run.js                                  # 单元测试（29 项）
node test/bench.js                                # 性能基准
node test/ab.js                                   # 性能 A/B 对照
./test/fixtures/build-demo-apk.sh                 # 造一个真能跑起来的测试 APK
./test/fixtures/build-demo-apk.sh --landscape     # 横屏版（测面板切换）
```

夹具是从源码重建的（`aapt2` → `javac` → `d8` → `zipalign` → `apksigner`），
不放现成的二进制 apk：每次都能验证本机工具链是齐的，也看得清里面有什么。

---

## 许可

MIT。上游 [apkstart](https://github.com/RoutineMiku/apkstart) 同样是 MIT，
它的设计思路（尤其是面板方向那套分析）是本项目的基础。
