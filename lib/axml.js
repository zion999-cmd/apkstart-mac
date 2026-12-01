'use strict';
/**
 * Android 二进制 XML（AXML）解析器 —— 用来离线读 AndroidManifest.xml。
 *
 * 为什么必须离线解析：装 APK 之前就要知道
 *   - 包名（决定快捷方式标识、去重）
 *   - launcher Activity（决定 `am start -n` 的 component）
 *   - 屏幕方向（决定模拟器面板是竖还是横，见 README 的「面板方向」一节）
 * 而 aapt2 在用户机器上不一定有（有些人只装了 platform-tools），
 * 所以这里自己实现一份，作为兜底且始终可用的路径。
 *
 * 只保留读清单需要的那部分：string pool + start/end element + resource map。
 * 不做 namespace 前缀还原，属性按「本地名」匹配（label / name / screenOrientation…），
 * 这对 AndroidManifest 足够，因为 android: 前缀的属性是唯一重合来源。
 */

const CHUNK = {
  STRING_POOL: 0x0001,
  XML: 0x0003,
  START_NS: 0x0100,
  END_NS: 0x0101,
  START_ELEMENT: 0x0102,
  END_ELEMENT: 0x0103,
  CDATA: 0x0104,
  RESOURCE_MAP: 0x0180,
};

// Res_value 的 dataType
const TYPE = {
  NULL: 0x00,
  REFERENCE: 0x01,
  ATTRIBUTE: 0x02,
  STRING: 0x03,
  FLOAT: 0x04,
  DIMENSION: 0x05,
  FRACTION: 0x06,
  INT_DEC: 0x10,
  INT_HEX: 0x11,
  INT_BOOLEAN: 0x12,
};

// android:screenOrientation 的取值。
 //
 // 这里必须照 aapt2 / attrs.xml 里的**枚举值**排，不是自己猜的顺序：
 //   -1 unspecified, 0 landscape, 1 portrait, 2 user, 3 behind, 4 sensor,
 //   5 nosensor, 6 sensorLandscape, 7 sensorPortrait, 8 reverseLandscape,
 //   9 reversePortrait, 10 fullSensor, 11 userLandscape, 12 userPortrait,
 //   13 fullUser, 14 locked
 // （曾经按「0=undefined」排了一版，结果 landscape 被读成 undefined、
 //   portrait 只是因为恰好是 1 才蒙对，横屏应用完全识别不出来。）
const ORIENTATION = {
  '-1': 'unspecified',
  '0': 'landscape',
  '1': 'portrait',
  '2': 'user',
  '3': 'behind',
  '4': 'sensor',
  '5': 'nosensor',
  '6': 'sensorLandscape',
  '7': 'sensorPortrait',
  '8': 'reverseLandscape',
  '9': 'reversePortrait',
  '10': 'fullSensor',
  '11': 'userLandscape',
  '12': 'userPortrait',
  '13': 'fullUser',
  '14': 'locked',
};

const NO_STRING = 0xffffffff;

/** 读取 AXML 里的「变长长度」编码（UTF-8 池用 1~2 字节） */
function readUtf8Len(buf, off) {
  const b = buf[off];
  if (b & 0x80) return { value: ((b & 0x7f) << 8) | buf[off + 1], next: off + 2 };
  return { value: b, next: off + 1 };
}

/** UTF-16 池：长度是 1~2 个 u16，最高位是「第二字节存在」标志 */
function readUtf16Len(buf, off) {
  const v = buf.readUInt16LE(off);
  if (v & 0x8000) {
    return { value: ((v & 0x7fff) << 16) | buf.readUInt16LE(off + 2), next: off + 4 };
  }
  return { value: v, next: off + 2 };
}

/** 解析 string pool，返回字符串数组 */
function parseStringPool(buf, start) {
  const type = buf.readUInt16LE(start);
  const headerSize = buf.readUInt16LE(start + 2);
  const size = buf.readUInt32LE(start + 4);
  if (type !== CHUNK.STRING_POOL) throw new Error('AxmlManifest: 第一个 chunk 不是 string pool');

  const count = buf.readUInt32LE(start + 8);
  const flags = buf.readUInt32LE(start + 16);
  const stringsStart = buf.readUInt32LE(start + 20);
  const isUtf8 = (flags & 0x100) !== 0;

  const strings = new Array(count);
  const base = start + stringsStart;
  for (let i = 0; i < count; i += 1) {
    const off = buf.readUInt32LE(start + headerSize + i * 4);
    let p = base + off;
    if (isUtf8) {
      const charLen = readUtf8Len(buf, p);
      const byteLen = readUtf8Len(buf, charLen.next);
      p = byteLen.next;
      strings[i] = buf.toString('utf8', p, p + byteLen.value);
    } else {
      const len = readUtf16Len(buf, p);
      p = len.next;
      strings[i] = buf.toString('utf16le', p, p + len.value * 2);
    }
  }
  return { strings, size, isUtf8 };
}

/**
 * 解析一份 AXML，返回根元素。
 * @param {Buffer} buf
 * @returns {object} 元素树，每个节点 { name, attrs, children }
 */
function parse(buf) {
  if (!buf || buf.length < 8) throw new Error('AxmlManifest: 数据太短');
  if (buf.readUInt16LE(0) !== CHUNK.XML) throw new Error('AxmlManifest: 不是二进制 XML（可能是文本清单）');

  let strings = [];
  let resMap = [];
  let p = buf.readUInt16LE(2);      // 顶层 headerSize（通常 8）
  const total = buf.readUInt32LE(4);

  const root = { name: '#document', attrs: [], children: [], parent: null };
  let cur = root;

  while (p + 8 <= total && p + 8 <= buf.length) {
    const type = buf.readUInt16LE(p);
    const headerSize = buf.readUInt16LE(p + 2);
    const size = buf.readUInt32LE(p + 4);
    if (size <= 0 || p + size > buf.length) break;

    if (type === CHUNK.STRING_POOL) {
      strings = parseStringPool(buf, p).strings;
    } else if (type === CHUNK.RESOURCE_MAP) {
      const n = (size - headerSize) / 4;
      resMap = new Array(n);
      for (let i = 0; i < n; i += 1) resMap[i] = buf.readUInt32LE(p + headerSize + i * 4);
    } else if (type === CHUNK.START_ELEMENT) {
      // ResXMLTree_node 头之后是 ResXMLTree_attrExt
      const ext = p + headerSize;
      const nameIdx = buf.readUInt32LE(ext + 4);
      const attrStart = buf.readUInt16LE(ext + 8);
      const attrSize = buf.readUInt16LE(ext + 10);
      const attrCount = buf.readUInt16LE(ext + 12);

      const attrs = [];
      let a = ext + attrStart;
      for (let i = 0; i < attrCount; i += 1) {
        const nsIdx = buf.readUInt32LE(a);
        const nmIdx = buf.readUInt32LE(a + 4);
        const rawIdx = buf.readUInt32LE(a + 8);
        const dataType = buf[a + 15];
        const data = buf.readUInt32LE(a + 16);

        const name = nmIdx === NO_STRING ? '' : (strings[nmIdx] || '');
        const ns = nsIdx === NO_STRING ? '' : (strings[nsIdx] || '');
        let raw = rawIdx === NO_STRING ? '' : (strings[rawIdx] || '');

        let value;
        if (dataType === TYPE.STRING) {
          value = data === NO_STRING ? '' : (strings[data] || '');
        } else if (dataType === TYPE.INT_BOOLEAN) {
          value = data !== 0;
        } else if (dataType === TYPE.INT_DEC || dataType === TYPE.INT_HEX) {
          value = data;
        } else if (dataType === TYPE.REFERENCE) {
          // 资源引用：label/icon 常见。raw 通常为空，这里把资源 id 记下来，
          // 让 apk.js 决定是去 resources.arsc 里查还是退回兜底策略。
          value = raw || { ref: data };
        } else {
          value = raw || data;
        }
        if (!raw && typeof value === 'string') raw = value;

        attrs.push({ ns, name, raw, value, type: dataType, data, resId: nmIdx < resMap.length ? resMap[nmIdx] : 0 });
        a += attrSize;
      }

      const node = {
        name: strings[nameIdx] || '',
        attrs,
        children: [],
        parent: cur,
      };
      cur.children.push(node);
      cur = node;
    } else if (type === CHUNK.END_ELEMENT) {
      if (cur.parent) cur = cur.parent;
    }
    p += size;
  }

  const first = root.children.find((n) => n.name);
  if (!first) throw new Error('AxmlManifest: 没有找到任何元素');
  return first;
}

/** 按本地名取属性值 */
function attr(node, name) {
  if (!node || !node.attrs) return undefined;
  const hit = node.attrs.find((a) => a.name === name);
  return hit ? hit.value : undefined;
}

function attrNode(node, name) {
  if (!node || !node.attrs) return undefined;
  return node.attrs.find((a) => a.name === name);
}

/** 广度优先找第一个指定名字的元素 */
function find(node, name) {
  if (!node) return null;
  if (node.name === name) return node;
  for (const ch of node.children || []) {
    const hit = find(ch, name);
    if (hit) return hit;
  }
  return null;
}

/** 找所有指定名字的元素 */
function findAll(node, name, acc = []) {
  if (!node) return acc;
  if (node.name === name) acc.push(node);
  for (const ch of node.children || []) findAll(ch, name, acc);
  return acc;
}

module.exports = {
  parse, attr, attrNode, find, findAll, ORIENTATION, TYPE, CHUNK,
  orientationName,
};

/** 枚举值 → 名字；未雨得 4294967295（-1 的无符号形式）也当成 unspecified */
function orientationName(v) {
  const n = Number(v);
  if (n === 0xffffffff || n === -1) return 'unspecified';
  return ORIENTATION[String(n)] || 'unspecified';
}
