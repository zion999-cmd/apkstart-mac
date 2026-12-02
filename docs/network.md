# 抓包：把 APK 的网络请求完整打出来

目标：看到 URL、方法、请求头（含 `Cookie` / `Authorization`）、请求体、响应体。

难点不在抓包，在 **HTTPS 解密**。Android 自己的信任规则决定了「装了代理却什么都看不到」，先把规则说清楚，否则会白折腾一小时。

---

## 先搞清楚你的目标能不能抓

```bash
apkstart capture check 你的.apk
```

决定因素是 `targetSdk`：

| 情况 | 用户 CA 是否生效 | 说明 |
|---|---|---|
| `targetSdk <= 23` | ✅ 生效 | 默认信任用户安装的 CA |
| `targetSdk >= 24` + 无 `networkSecurityConfig` | ❌ **不生效** | 只信 `/system` 里的 CA |
| `targetSdk >= 24` + 有 `networkSecurityConfig` | 看配置 | 要看它有没有 `trust-anchors` 指向用户证书 |

`free-sms-api` 那个包（`targetSdk 34`、无 `networkSecurityConfig`）属于**不生效**这一类。

> 很多教程会说「把证书装到用户凭据里就行了」—— 那是 2016 年以前的做法，现在对绝大多数应用无效。系统的「设置 → 安全 → 加密与凭据 → 安装证书」显示安装成功，抓包还是全是 TLS 错误，原因就在这里。

---

## 三条路

### 路线 A：emulator 自带 tcpdump（零安装，但看不到明文）

```bash
apkstart capture pcap /tmp/net.pcap     # 会重启模拟器
# ...操作应用...
apkstart capture hosts /tmp/net.pcap    # 提取域名
```

看包：`open -a Wireshark /tmp/net.pcap`，或用自带的 `tcpdump -nr`。

**能看到**：连了哪些 IP/端口、DNS 查询、明文 HTTP（连 Host 头都能看到）、时序、流量大小、TLS 版本和 SNI。
**看不到**：HTTPS 的请求体/响应体（密文）。

实测这台机器抓到过 `HTTP/1.1 204 No Content` 这样的明文响应（captive portal 探测），也抓到了 DNS 查询。注意安卓默认会走 **DoT(853)/DoH**，那种情况下连明文域名都没有，只能靠 TLS SNI。

### 路线 B：mitmproxy 代理 + 让应用信任这张 CA（推荐，能看到全部细节）

```bash
brew install mitmproxy

apkstart capture on          # 让模拟器（10.0.2.2:8080）走代理
mitmdump -p 8080 -w /tmp/flows.mitm   # 另开一个终端
```

`10.0.2.2` 是模拟器里访问「宿主机」的固定地址，不用查 IP。

然后解决证书。**两条子路，按你的情况选：**

**B1. 如果你有源码（最干净）**

给 debug 包加一个 `network_security_config.xml`，让它信任用户 CA：

```xml
<!-- app/src/debug/res/xml/network_security_config.xml -->
<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="true">
    <trust-anchors>
      <certificates src="system"/>
      <certificates src="user"/>   <!-- 关键：也信任用户 CA -->
    </trust-anchors>
  </base-config>
</network-security-config>
```

```xml
<!-- app/src/debug/AndroidManifest.xml -->
<application android:networkSecurityConfig="@xml/network_security_config"/>
```

只影响 debug 构建，release 不受影响。**推荐这条路**，因为它不需要动系统分区、不需要插桩，重启应用就生效。

然后：

```bash
apkstart capture ca          # 装 mitmproxy 的 CA 到用户凭据
```

**B2. 装成系统 CA（需要可写 /system）**

```bash
apkstart capture ca system
```

这条路在本机 emulator **32.1.15.0** 上实测**不可靠**：
- `-writable-system` 启动后 `adb remount` 报 `could not map scratch image`
- 解掉 verity 重启后 adb 会一直停在 `offline`

命令本身能跑，但会明确告诉你失败原因和替代方案，不会假装成功。

### 路线 C：Frida 动态插桩（不依赖证书，也能绕过证书固定）

原理：不去解密 TLS，而是 hook 应用里**加密之前**的那一层。你的 APK 是原生 Android + **OkHttp3**，所以 hook 点很明确：

```bash
pip install frida-tools
# 1) 下载对应架构的 frida-server（x86_64）推到设备
adb push frida-server /data/local/tmp/ && adb shell "chmod 755 /data/local/tmp/frida-server"
adb root && adb shell "/data/local/tmp/frida-server &"

# 2) hook OkHttp3
frida -U -f com.freesmsapi.device -l okhttp-log.js
```

`okhttp-log.js` 核心就几行 —— hook `Interceptor`，直接拿到 `Request`：

```js
Java.perform(function () {
  const Chain = Java.use('okhttp3.Interceptor$Chain');
  Chain.proceed.overload('okhttp3.Request').implementation = function (req) {
    console.log('=== ' + req.method() + ' ' + req.url().toString());
    const h = req.headers();
    for (let i = 0; i < h.size(); i++) console.log('  ' + h.name(i) + ': ' + h.value(i));
    const body = req.body();
    if (body) {
      const Buf = Java.use('okio.Buffer');
      const buf = Buf.$new();
      body.writeTo(buf);
      console.log('  BODY: ' + buf.readUtf8());
    }
    const res = this.proceed(req);
    return res;
  };
});
```

**优点**：明文直接出、Cookie/Authorization/body 都有、证书固定也不怕。
**缺点**：需要装 frida-server；只能拿到应用层看得到的（HTTPS 已经是明文），看不到底层 TCP 细节。

---

## 怎么选

| 你的需求 | 选 |
|---|---|
| 只想看「连了哪些域名/接口」 | **A**（零安装） |
| 有源码，想看完整请求体 | **B1** |
| 没有源码，或被证书固定挡了 | **C** |
| 想看完整 TLS 握手细节 | A + Wireshark |

---

## 常见坑

**代理设了但抓不到任何流量。** 先确认应用是否真的走系统代理 —— OkHttp 默认读系统代理，但很多应用会自己配 `Proxy.NO_PROXY` 或直接用 socket。用路线 A 对比一下就知道。

**mitmproxy 里全是 `CONNECT` 然后断掉。** 典型的「应用不信任你的 CA」，回到上面的 `targetSdk` 表。

**只在浏览器里能抓、应用里抓不到。** 证书固（certificate pinning）。只能走路线 C。

**`adb root` 报 `adbd cannot run as root in production builds`。** 这说明镜像是 `google_apis_playstore` 而不是 `google_apis`。Play Store 镜像禁止 root。换镜像：`apkstart init --image android-34;google_apis;x86_64`。

**DoT 导致域名看不到。** 关掉加密 DNS：
```bash
adb shell settings put global private_dns_mode off
```
然后重新抓，就能看到明文 DNS 查询了。

---

## 相关命令

```
apkstart capture status            当前状态（代理 / CA / 工具可用性）
apkstart capture check <apk>       这个包能不能靠用户 CA 抓到
apkstart capture pcap [file]       用 emulator 自带 tcpdump 抓包
apkstart capture hosts <pcap>      从 pcap 提取域名
apkstart capture on [--port 8080]  让模拟器走代理
apkstart capture ca [system]       装 mitmproxy CA
apkstart capture root              adb root
apkstart capture off               关掉代理
```
