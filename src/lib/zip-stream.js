'use strict';
// zip-stream.js — 流式 ZIP 写入器（2026-12-16）。
// 背景：旧 zip.js 把所有文件 Buffer 全部读进内存再 Buffer.concat；导出 150MB+ 文档时
// 峰值 RSS 是输入体积 ×3~4（两次 OOM 的直接原因）。这里逐文件流式 deflate，
// 用 ZIP data descriptor（general purpose bit 3）把 CRC/大小放到压缩数据后面，
// 中央目录最后写；条目数 ≥65535 时写 Zip64 EOCD。
//
// Entry: { name, data?: Buffer|string, file?: string, date?: Date }
// createZipReadable(entries, {level}) -> Readable（产生 zip 字节流）
const fs = require('fs');
const zlib = require('zlib');
const { Readable, Transform } = require('stream');
const { crc32, crc32Update, crc32Final, dosDateTime } = require('./zip');

const U32_MAX = 0xFFFFFFFF;

function u16(n) { const b = Buffer.alloc(2); b.writeUInt16LE(n & 0xFFFF); return b; }
function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; }
function u64(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }

function localHeader(nameBuf, time, date) {
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);   // local file header signature
  h.writeUInt16LE(20, 4);            // version needed to extract
  h.writeUInt16LE(0x0008, 6);        // general purpose bit 3: data descriptor follows
  h.writeUInt16LE(8, 8);             // method = deflate
  h.writeUInt16LE(time, 10);
  h.writeUInt16LE(date, 12);
  h.writeUInt32LE(0, 14);            // crc32 (in descriptor)
  h.writeUInt32LE(0, 18);            // compressed size (in descriptor)
  h.writeUInt32LE(0, 22);            // uncompressed size (in descriptor)
  h.writeUInt16LE(nameBuf.length, 26);
  h.writeUInt16LE(0, 28);            // extra length
  return Buffer.concat([h, nameBuf]);
}

function dataDescriptor(crc, csize, usize) {
  const b = Buffer.alloc(16);
  b.writeUInt32LE(0x08074b50, 0);    // optional signature (well supported)
  b.writeUInt32LE(crc >>> 0, 4);
  b.writeUInt32LE(csize >>> 0, 8);
  b.writeUInt32LE(usize >>> 0, 12);
  return b;
}

function centralHeader(nameBuf, { crc, csize, usize, time, date, offset }) {
  const b = Buffer.alloc(46);
  b.writeUInt32LE(0x02014b50, 0);    // central directory signature
  b.writeUInt16LE(20, 4);            // version made by
  b.writeUInt16LE(20, 6);            // version needed
  b.writeUInt16LE(0x0008, 8);        // data descriptor flag
  b.writeUInt16LE(8, 10);            // method deflate
  b.writeUInt16LE(time, 12);
  b.writeUInt16LE(date, 14);
  b.writeUInt32LE(crc >>> 0, 16);
  b.writeUInt32LE(csize >>> 0, 20);
  b.writeUInt32LE(usize >>> 0, 24);
  b.writeUInt16LE(nameBuf.length, 28);
  b.writeUInt16LE(0, 30);            // extra length
  b.writeUInt16LE(0, 32);            // comment length
  b.writeUInt16LE(0, 34);            // disk number start
  b.writeUInt16LE(0, 36);            // internal attrs
  b.writeUInt32LE(0, 38);            // external attrs
  b.writeUInt32LE(offset >>> 0, 42); // relative offset of local header
  return Buffer.concat([b, nameBuf]);
}

function zip64Records(count, cdSize, cdOffset) {
  // ZIP64 EOCD record: 56 bytes total (4 sig + 8 size(44) + 44 body)
  const z = Buffer.alloc(56);
  z.writeUInt32LE(0x06064b50, 0);
  z.writeBigUInt64LE(44n, 4);
  z.writeUInt16LE(45, 12);           // version made by
  z.writeUInt16LE(45, 14);           // version needed
  z.writeUInt32LE(0, 16);            // number of this disk
  z.writeUInt32LE(0, 20);            // disk with start of central dir
  z.writeBigUInt64LE(BigInt(count), 24);
  z.writeBigUInt64LE(BigInt(count), 32);
  z.writeBigUInt64LE(BigInt(cdSize), 40);
  z.writeBigUInt64LE(BigInt(cdOffset), 48);
  const loc = Buffer.alloc(20);
  loc.writeUInt32LE(0x07064b50, 0);
  loc.writeUInt32LE(0, 4);           // number of disk with zip64 EOCD
  loc.writeBigUInt64LE(BigInt(cdOffset + cdSize), 8);
  loc.writeUInt32LE(1, 16);          // total number disks
  return { z, loc };
}

/**
 * @param {Array<{name:string,data?:Buffer|string,file?:string,date?:Date}>} entries
 * @param {{level?:number}} [opts]
 * @returns {import('stream').Readable} zip byte stream
 */
function createZipReadable(entries, opts = {}) {
  const level = opts.level == null ? 6 : opts.level;

  async function* gen() {
    const central = [];
    let offset = 0;

    for (const e of entries) {
      const name = String(e.name || '').replace(/\\/g, '/');
      const nameBuf = Buffer.from(name, 'utf8');
      if (!nameBuf.length || nameBuf.length > 0xFFFF) throw new Error('zip: invalid name length: ' + name);
      const { time, date } = dosDateTime(e.date ? new Date(e.date) : new Date());
      const localOffset = offset;
      const lh = localHeader(nameBuf, time, date);
      offset += lh.length;
      if (offset > U32_MAX) throw new Error('zip: archive exceeds 4GB (per-entry zip64 not supported)');
      yield lh;

      let crc = 0xFFFFFFFF;
      let csize = 0;
      let usize = 0;

      if (e.data != null) {
        const buf = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
        usize = buf.length;
        crc = crc32Update(crc, buf);
        const comp = zlib.deflateRawSync(buf, { level });
        csize = comp.length;
        yield comp;
      } else if (e.file) {
        const src = fs.createReadStream(e.file);
        const meter = new Transform({
          transform(chunk, _enc, cb) { crc = crc32Update(crc, chunk); usize += chunk.length; cb(null, chunk); },
        });
        const def = zlib.createDeflateRaw({ level });
        src.on('error', (err) => def.destroy(err));
        meter.on('error', (err) => def.destroy(err));
        src.pipe(meter).pipe(def);
        try {
          for await (const chunk of def) { csize += chunk.length; yield chunk; }
        } finally {
          src.destroy(); meter.destroy(); def.destroy();
        }
      } else {
        throw new Error('zip: entry has neither data nor file: ' + name);
      }

      if (csize > U32_MAX || usize > U32_MAX) throw new Error('zip: entry exceeds 4GB (per-entry zip64 not supported): ' + name);
      crc = crc32Final(crc);
      yield dataDescriptor(crc, csize, usize);
      offset += csize + 16;
      if (offset > U32_MAX) throw new Error('zip: archive exceeds 4GB (per-entry zip64 not supported)');
      central.push(centralHeader(nameBuf, { crc, csize, usize, time, date, offset: localOffset }));
    }

    const cd = Buffer.concat(central);
    const cdOffset = offset;
    yield cd;
    const count = entries.length;
    if (count >= 0xFFFF || cdOffset > U32_MAX || cd.length > U32_MAX) {
      const { z, loc } = zip64Records(count, cd.length, cdOffset);
      yield z;
      yield loc;
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(0, 4);
      eocd.writeUInt16LE(0, 6);
      eocd.writeUInt16LE(0xFFFF, 8);
      eocd.writeUInt16LE(0xFFFF, 10);
      eocd.writeUInt32LE(cd.length >>> 0, 12);
      eocd.writeUInt32LE(cdOffset >>> 0, 16);
      eocd.writeUInt16LE(0, 20);
      yield eocd;
    } else {
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(0, 4);
      eocd.writeUInt16LE(0, 6);
      eocd.writeUInt16LE(count, 8);
      eocd.writeUInt16LE(count, 10);
      eocd.writeUInt32LE(cd.length, 12);
      eocd.writeUInt32LE(cdOffset, 16);
      eocd.writeUInt16LE(0, 20);
      yield eocd;
    }
  }

  return Readable.from(gen(), { objectMode: false });
}

module.exports = { createZipReadable };
