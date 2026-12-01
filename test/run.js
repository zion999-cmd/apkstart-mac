'use strict';
/**
 * 单元测试：只覆盖「不需要模拟器、不需要真机」的纯逻辑。
 *
 * 为什么这几块优先测：
 *   - axml 的方向枚举表曾经真错过（把 landscape=0 读成 undefined，portrait 因为
 *     恰好是 1 才蒙对，横屏应用完全识别不出来）—— 这种错误在界面上看不出来，
 *     只会表现成「有点应用窗口形状不对」，靠肉眼调试非常费劲；
 *   - zip / apk 解析是纯手写的二进制解析，改一行就可能越界；
 *   - 文件名 / 首字母 / plist 这些都直接影响产物能不能被 Finder 认出来。
 *
 * 跑法：node test/run.js（或 npm test）
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const axml = require('../lib/axml');
const apk = require('../lib/apk');
const appbundle = require('../lib/appbundle');
const placeholder = require('../lib/placeholder');
const icon = require('../lib/icon');
const ops = require('../lib/ops');
const { Zip } = require('../lib/zip');

const FIXTURE = path.join(__dirname, 'fixtures', 'demo.apk');
const FIXTURE_LAND = path.join(__dirname, 'fixtures', 'demo-landscape.apk');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  return (async () => {
    try {
      await fn();
      passed += 1;
      process.stdout.write(`\x1b[32m✔\x1b[0m ${name}\n`);
    } catch (e) {
      failed += 1;
      failures.push({ name, error: e });
      process.stdout.write(`\x1b[31m✘\x1b[0m ${name}\n`);
      process.stdout.write(`   ${String(e.message).split('\n')[0]}\n`);
    }
  })();
}

async function main() {
  process.stdout.write('\nscreenOrientation 枚举（曾经错过的那个表）\n');
  await test('landscape = 0', () => {
    assert.strictEqual(axml.orientationName(0), 'landscape');
  });
  await test('portrait = 1', () => {
    assert.strictEqual(axml.orientationName(1), 'portrait');
  });
  await test('-1 / 0xffffffff 都是 unspecified', () => {
    assert.strictEqual(axml.orientationName(-1), 'unspecified');
    assert.strictEqual(axml.orientationName(0xffffffff), 'unspecified');
  });
  await test('其余枚举值', () => {
    const cases = {
      2: 'user', 3: 'behind', 4: 'sensor', 5: 'nosensor',
      6: 'sensorLandscape', 7: 'sensorPortrait',
      8: 'reverseLandscape', 9: 'reversePortrait',
      10: 'fullSensor', 11: 'userLandscape', 12: 'userPortrait',
      13: 'fullUser', 14: 'locked',
      99: 'unspecified',
    };
    for (const [v, want] of Object.entries(cases)) {
      assert.strictEqual(axml.orientationName(Number(v)), want, `值 ${v}`);
    }
  });

  process.stdout.write('\n方向归类（决定面板用竖还是横）\n');
  await test('portrait 家族', () => {
    for (const o of ['portrait', 'sensorPortrait', 'userPortrait', 'reversePortrait']) {
      assert.strictEqual(apk.orientationKind(o), 'portrait', o);
    }
  });
  await test('landscape 家族', () => {
    for (const o of ['landscape', 'sensorLandscape', 'userLandscape', 'reverseLandscape']) {
      assert.strictEqual(apk.orientationKind(o), 'landscape', o);
    }
  });
  await test('sensor / unspecified 不强行指定方向', () => {
    assert.strictEqual(apk.orientationKind('sensor'), 'sensor');
    assert.strictEqual(apk.orientationKind('unspecified'), 'auto');
  });

  process.stdout.write('\nZIP 读取（手写的中央目录解析）\n');
  if (fs.existsSync(FIXTURE)) {
    await test('能读出 AndroidManifest.xml', () => {
      const z = new Zip(FIXTURE);
      try {
        assert.ok(z.has('AndroidManifest.xml'));
        const buf = z.read('AndroidManifest.xml');
        assert.ok(buf && buf.length > 0);
      } finally {
        z.close();
      }
    });
    await test('不存在的条目返回 null', () => {
      const z = new Zip(FIXTURE);
      try {
        assert.strictEqual(z.read('nope/nothing'), null);
      } finally {
        z.close();
      }
    });
    await test('读出的清单是二进制 XML（0x0003 开头）', () => {
      const z = new Zip(FIXTURE);
      try {
        const buf = z.read('AndroidManifest.xml');
        assert.strictEqual(buf.readUInt16LE(0), 0x0003);
      } finally {
        z.close();
      }
    });
    await test('非 ZIP 文件会明确报错', () => {
      assert.throws(() => new Zip(__filename), /不是合法的 ZIP/);
    });

    process.stdout.write('\nAPK 元信息（纯 JS 路径，不依赖 aapt2）\n');
    await test('包名 / 入口 / 方向都对', async () => {
      const m = await apk.analyze(FIXTURE, { aapt2: false });
      assert.strictEqual(m.pkg, 'com.apkstart.demo');
      assert.strictEqual(m.activity, 'com.apkstart.demo.MainActivity');
      assert.strictEqual(m.orientation, 'portrait');
      assert.strictEqual(m.orientationKind, 'portrait');
    });
    if (fs.existsSync(FIXTURE_LAND)) {
      await test('横屏夹具识别为 landscape', async () => {
        const m = await apk.analyze(FIXTURE_LAND, { aapt2: false });
        assert.strictEqual(m.orientation, 'landscape');
        assert.strictEqual(m.orientationKind, 'landscape');
      });
    }
    await test('能从包里找出图标（PNG 字节）', async () => {
      const m = await apk.analyze(FIXTURE, { aapt2: false });
      assert.ok(m.iconBuffer, '应该提取到图标');
      // PNG magic
      assert.deepStrictEqual(Array.from(m.iconBuffer.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
    });
  } else {
    process.stdout.write('\n! 跳过 APK 相关测试：test/fixtures/demo.apk 不存在\n');
    process.stdout.write('  先跑 ./test/fixtures/build-demo-apk.sh\n');
  }

  process.stdout.write('\nam start 的 component 拼装\n');
  await test('完整类名', () => {
    assert.strictEqual(ops.componentOf('com.a', 'com.a.Main'), 'com.a/com.a.Main');
  });
  await test('.Main 简写', () => {
    assert.strictEqual(ops.componentOf('com.a', '.Main'), 'com.a/com.a.Main');
  });
  await test('无点号简写', () => {
    assert.strictEqual(ops.componentOf('com.a', 'Main'), 'com.a/com.a.Main');
  });
  await test('已经是 pkg/Activity 形式就原样返回', () => {
    assert.strictEqual(ops.componentOf('com.a', 'com.a/Main'), 'com.a/Main');
  });
  await test('空 activity 返回空串（上层会退回 monkey）', () => {
    assert.strictEqual(ops.componentOf('com.a', ''), '');
  });

  process.stdout.write('\n文件名安全化（直接影响 .app 能不能建出来）\n');
  await test('去掉 / 和 :', () => {
    assert.ok(!appbundle.safeName('a/b:c').includes('/'));
    assert.ok(!appbundle.safeName('a/b:c').includes(':'));
  });
  await test('去掉结尾的点（Finder 里会变成隐藏文件）', () => {
    assert.strictEqual(appbundle.safeName('name...'), 'name');
  });
  await test('空名字有兜底', () => {
    assert.ok(appbundle.safeName('', 'pkgname').length > 0);
    assert.ok(appbundle.safeName('   ').length > 0);
  });
  await test('超长名字被截断', () => {
    assert.ok(appbundle.safeName('x'.repeat(200)).length <= 80);
  });

  process.stdout.write('\n占位图标的首字母\n');
  await test('英文取首字母并大写', () => {
    assert.strictEqual(placeholder.firstGlyph('sms gateway', 'com.x.y'), 'S');
  });
  await test('中文取首字', () => {
    assert.strictEqual(placeholder.firstGlyph('微店', 'com.x.y'), '微');
  });
  await test('纯符号 label 退回包名', () => {
    assert.strictEqual(placeholder.firstGlyph('---', 'com.example.zzz'), 'Z');
  });
  await test('同一个包名颜色稳定', () => {
    const a = placeholder.palette('com.example.app');
    const b = placeholder.palette('com.example.app');
    assert.deepStrictEqual(a, b);
    assert.notDeepStrictEqual(placeholder.palette('com.other.app'), a);
  });

  process.stdout.write('\n图标转换（sips + iconutil）\n');
  if (icon.available()) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apkstart-test-'));
    await test('PNG → icns 全链路', async () => {
      const pngPath = path.join(tmp, 'src.png');
      const ph = await placeholder.render({ label: '测试', pkg: 'com.test.app', outPath: pngPath });
      assert.ok(ph.ok, ph.error);
      const icns = path.join(tmp, 'out.icns');
      const r = await icon.imageToIcns(fs.readFileSync(pngPath), 'png', icns);
      assert.ok(r.ok, r.error);
      assert.ok(fs.statSync(icns).size > 10000);
    });
    await test('空数据被拒绝而不是崩掉', async () => {
      const r = await icon.imageToIcns(Buffer.alloc(0), 'png', path.join(tmp, 'x.icns'));
      assert.strictEqual(r.ok, false);
      assert.ok(r.error);
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  } else {
    process.stdout.write('! 跳过：没有 sips/iconutil\n');
  }

  process.stdout.write(`\n结果：\x1b[32m${passed} 通过\x1b[0m${failed ? `，\x1b[31m${failed} 失败\x1b[0m` : ''}\n`);
  if (failed) {
    process.stdout.write('\n失败详情：\n');
    for (const f of failures) process.stdout.write(`  ${f.name}\n    ${f.error.stack.split('\n').slice(0, 3).join('\n    ')}\n`);
    process.exitCode = 1;
  }
}

main();
