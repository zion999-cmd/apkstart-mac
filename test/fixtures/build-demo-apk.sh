#!/usr/bin/env bash
#
# 造一个「真能跑起来」的测试 APK。
#
# 为什么不在仓库里放一个现成的 apk：
#   - 二进制夹具会漂移、也说不清里面到底有什么；
#   - 这份脚本每次都能从源码重建，而且顺带验证了本机 SDK 的工具链是齐的
#     （aapt2 / javac / d8 / zipalign / apksigner）。
#
# 产出：test/fixtures/demo.apk（包名 com.apkstart.demo，竖屏，带资源引用型
#      的 label 和 icon —— 专门用来验证「资源引用能不能被正确解出名字和图标」）
#
# 用法：./test/fixtures/build-demo-apk.sh [--landscape]

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
PROJECT="$(cd "$HERE/../.." && pwd)"

# ---- 方向参数：横屏版本用来测「面板方向切换」 ----
# 包名刻意保持不变：真实的「同一个应用后来改成横屏」就是这个样子，
# 而且能顺便验证「重装会覆盖旧记录 / 旧 .app」。
ORIENT="portrait"
OUT_NAME="demo.apk"
if [[ "${1:-}" == "--landscape" ]]; then
  ORIENT="landscape"
  OUT_NAME="demo-landscape.apk"
fi

# ---- 定位 SDK ----
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
[[ -d "$SDK" ]] || { echo "找不到 SDK：$SDK" >&2; exit 1; }

BT="$(ls -d "$SDK"/build-tools/* 2>/dev/null | sort -V | tail -1)"
[[ -n "$BT" ]] || { echo "找不到 build-tools" >&2; exit 1; }

AAPT2="$BT/aapt2"
ZIPALIGN="$BT/zipalign"
APKSIGNER="$BT/apksigner"
ANDROID_JAR="$(ls -d "$SDK"/platforms/android-*/android.jar 2>/dev/null | sort -V | tail -1)"
[[ -f "$ANDROID_JAR" ]] || { echo "找不到 android.jar" >&2; exit 1; }

# ---- 挑 JDK ----
# 顺序：环境变量 JAVAC > Android Studio 自带的 JBR > PATH 里的 javac。
# 允许覆盖是为了 CI：GitHub 的 macOS runner 没有 Android Studio，
# 只能靠系统预装的 JDK；出了问题也能手动钉一个特定版本。
JAVAC="${JAVAC:-}"
D8="$BT/d8"
JBR="/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/javac"
if [[ -z "$JAVAC" ]]; then
  if [[ -x "$JBR" ]]; then
    JAVAC="$JBR"
  elif command -v javac >/dev/null 2>&1; then
    JAVAC="$(command -v javac)"
  fi
fi
if [[ -z "$JAVAC" ]]; then
  echo "找不到 javac（设 JAVAC=/path/to/javac，或装一个 JDK）" >&2; exit 1
fi

KEYSTORE="$HOME/.android/debug.keystore"
if [[ ! -f "$KEYSTORE" ]]; then
  echo "没有 debug.keystore，用 keytool 生成一份…"
  keytool -genkeypair -v -keystore "$KEYSTORE" -storepass android -keypass android \
    -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Android Debug,O=Android,C=US" >/dev/null
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/res/values" "$WORK/res/mipmap-xxxhdpi" "$WORK/gen" "$WORK/classes"

# ---- 图标：零依赖 PNG ----
node "$HERE/make-icon.js" 512 "$WORK/res/mipmap-xxxhdpi/ic_launcher.png"

# ---- 字符串：故意让 label 走「资源引用」，测解资源能力 ----
cat > "$WORK/res/values/strings.xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<resources>
  <string name="app_name">ApkStart Demo</string>
</resources>
XML

# ---- 清单 ----
cat > "$WORK/AndroidManifest.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="com.apkstart.demo"
    android:versionCode="1"
    android:versionName="1.0">

    <uses-sdk android:minSdkVersion="21" android:targetSdkVersion="34"/>

    <application
        android:label="@string/app_name"
        android:icon="@mipmap/ic_launcher"
        android:theme="@android:style/Theme.Material.Light">

        <activity
            android:name=".MainActivity"
            android:exported="true"
            android:screenOrientation="${ORIENT}"
            android:label="@string/app_name">
            <intent-filter>
                <action android:name="android.intent.action.MAIN"/>
                <category android:name="android.intent.category.LAUNCHER"/>
            </intent-filter>
        </activity>
    </application>
</manifest>
XML

echo "→ 编译资源（aapt2 compile）"
"$AAPT2" compile --dir "$WORK/res" -o "$WORK/res.zip"

echo "→ 链接（aapt2 link）"
# 注意：编译后的资源要作为「位置参数」传，用 -R 会被当成 overlay（会报
# "does not override an existing resource"）。
"$AAPT2" link \
  -o "$WORK/base.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$WORK/AndroidManifest.xml" \
  --java "$WORK/gen" \
  "$WORK/res.zip"

echo "→ 编译 Java（${JAVAC}）"
"$JAVAC" --release 8 -classpath "$ANDROID_JAR" -d "$WORK/classes" \
  "$HERE/src/com/apkstart/demo/MainActivity.java" \
  "$WORK/gen/com/apkstart/demo/R.java"

echo "→ dex（d8）"
# d8 的 --output 指向目录时必须先存在
mkdir -p "$WORK/dex"
"$D8" --lib "$ANDROID_JAR" --min-api 21 --output "$WORK/dex" \
  $(find "$WORK/classes" -name '*.class')

echo "→ 把 classes.dex 塞进 APK"
python3 - "$WORK/base.apk" "$WORK/dex/classes.dex" <<'PY'
import sys, zipfile, shutil, os
apk, dex = sys.argv[1], sys.argv[2]
tmp = apk + '.tmp'
shutil.move(apk, tmp)
with zipfile.ZipFile(tmp) as zin, zipfile.ZipFile(apk, 'w', zipfile.ZIP_DEFLATED) as zout:
    for item in zin.infolist():
        zout.writestr(item, zin.read(item.filename))
    zout.write(dex, 'classes.dex')
os.remove(tmp)
PY

echo "→ 对齐（zipalign）"
"$ZIPALIGN" -f -p 4 "$WORK/base.apk" "$WORK/aligned.apk"

echo "→ 签名（apksigner）"
"$APKSIGNER" sign \
  --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android \
  --out "$HERE/$OUT_NAME" "$WORK/aligned.apk"

echo ""
echo "✔ 产出：$HERE/$OUT_NAME"
ls -lh "$HERE/$OUT_NAME" | awk '{print "  " $5}'
