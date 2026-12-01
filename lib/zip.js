'use strict';
/**
 * 最小 ZIP 读取器（只做「读出某个条目的字节」这件事）。
 *
 * 为什么不用 unzip 命令 / 第三方的 yauzl：
 *   - 项目零依赖；
 *   - APK 动辄几十上百 MB，我们只需要读 AndroidManifest.xml 和一张图标 PNG，
 *     所以按偏移随机读，绝不把整包读进内存。
 *
 * 读的是 central directory（中央目录）里的尺寸，而不是 local header ——
 * local header 的 size 字段在「带 data descriptor」的包（aapt2 产出的 APK 常见）
 * 里是 0，用它会读出空内容。
 */

const fs = require('fs');
const zlib = require('zlib');

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_EOCD64_LOC = 0x07064b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

const MAX_EOCD_SCAN = 1024 * 1024;

class Zip {
  constructor(filePath) {
    this.path = filePath;
    this.fd = fs.openSync(filePath, 'r');
    try {
      this.fileSize = fs.fstatSync(this.fd).size;
      this.entries = this._readCentralDirectory();
    } catch (e) {
      fs.closeSync(this.fd);
      throw e;
    }
  }

  _readAt(offset, length) {
    const buf = Buffer.alloc(length);
    const got = fs.readSync(this.fd, buf, 0, length, offset);
    return buf.subarray(0, got);
  }

  _findEocd() {
    const scan = Math.min(this.fileSize, MAX_EOCD_SCAN);
    const tail = this._readAt(this.fileSize - scan, scan);
    // 从尾部往前找签名；EOCD 后面最多跟 64KB 注释
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === SIG_EOCD) return this.fileSize - scan + i;
    }
    return -1;
  }

  _readCentralDirectory() {
    const eocdOffset = this._findEocd();
    if (eocdOffset < 0) throw new Error(`不是合法的 ZIP/APK：${this.path}`);

    let count = this._readAt(eocdOffset + 10, 2).readUInt16LE(0);
    let cdOffset = this._readAt(eocdOffset + 16, 4).readUInt32LE(0);

    // ZIP64：目录偏移被写成 0xFFFFFFFF 时，真实值在 EOCD64 里
    if (cdOffset === 0xffffffff) {
      const locatorOffset = eocdOffset - 20;
      if (this._readAt(locatorOffset, 4).readUInt32LE(0) === SIG_EOCD64_LOC) {
        const eocd64Offset = Number(this._readAt(locatorOffset + 8, 8).readBigUInt64LE(0));
        if (this._readAt(eocd64Offset, 4).readUInt32LE(0) === SIG_EOCD64) {
          count = Number(this._readAt(eocd64Offset + 32, 8).readBigUInt64LE(0));
          cdOffset = Number(this._readAt(eocd64Offset + 48, 8).readBigUInt64LE(0));
        }
      }
    }

    // 只读目录头，再按需跳到每个条目去取 46 字节的头
    const entries = new Map();
    let p = cdOffset;
    const header = Buffer.alloc(46);
    for (let i = 0; i < count; i += 1) {
      const n = Math.min(46, this.fileSize - p);
      const buf = this._readAt(p, n);
      if (buf.length < 46 || buf.readUInt32LE(0) !== SIG_CEN) break;
      buf.copy(header);
      const method = header.readUInt16LE(10);
      let compressedSize = header.readUInt32LE(20);
      let size = header.readUInt32LE(24);
      const nameLen = header.readUInt16LE(28);
      const extraLen = header.readUInt16LE(30);
      const commentLen = header.readUInt16LE(32);
      let localOffset = header.readUInt32LE(42);
      const name = this._readAt(p + 46, nameLen).toString('utf8');

      // ZIP64 扩展字段：0x0001，字段长度不固定，按顺序补齐
      if (size === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) {
        const extra = this._readAt(p + 46 + nameLen, extraLen);
        let ep = 0;
        while (ep + 4 <= extra.length) {
          const id = extra.readUInt16LE(ep);
          const len = extra.readUInt16LE(ep + 2);
          let q = ep + 4;
          if (id === 0x0001) {
            if (size === 0xffffffff && q + 8 <= ep + 4 + len) { size = Number(extra.readBigUInt64LE(q)); q += 8; }
            if (compressedSize === 0xffffffff && q + 8 <= ep + 4 + len) { compressedSize = Number(extra.readBigUInt64LE(q)); q += 8; }
            if (localOffset === 0xffffffff && q + 8 <= ep + 4 + len) { localOffset = Number(extra.readBigUInt64LE(q)); q += 8; }
          }
          ep += 4 + len;
        }
      }

      entries.set(name, { name, method, size, compressedSize, localOffset });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  list() {
    return Array.from(this.entries.values());
  }

  has(name) {
    return this.entries.has(name);
  }

  /** 读某个条目的原始字节；不存在返回 null */
  read(name) {
    const e = this.entries.get(name);
    if (!e) return null;
    if (e.method !== 0 && e.method !== 8) {
      throw new Error(`不支持的压缩方式 ${e.method}（${name}）`);
    }
    const local = this._readAt(e.localOffset, 30);
    if (local.length < 30 || local.readUInt32LE(0) !== SIG_LOC) return null;
    const nameLen = local.readUInt16LE(26);
    const extraLen = local.readUInt16LE(28);
    const dataStart = e.localOffset + 30 + nameLen + extraLen;
    const raw = this._readAt(dataStart, e.compressedSize);
    if (e.method === 0) return raw;
    try {
      return zlib.inflateRawSync(raw);
    } catch (el) {
      throw new Error(`解压失败 ${name}：${el.message}`);
    }
  }

  close() {
    if (this.fd !== null && this.fd !== undefined) {
      try { fs.closeSync(this.fd); } catch (_) { /* ignore */ }
      this.fd = null;
    }
  }
}

module.exports = { Zip };
