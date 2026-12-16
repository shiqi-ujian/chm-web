'use strict';
// test-zip-stream.js — 流式 ZIP（data descriptor + Zip64 EOCD）与导出流自测（2026-12-16）
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const cp = require('child_process');
const { createZipReadable } = require('./src/lib/zip-stream');
const { crc32 } = require('./src/lib/zip');
const { exportDocsStream, exportDocs, exportSiteStream } = require('./src/lib/site-export');

let pass = true;
const ok = (n, c, x) => { console.log((c ? 'OK  ' : 'FAIL') + ' ' + n + (x ? '  [' + x + ']' : '')); if (!c) pass = false; };

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function parseZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (eocd < 0) throw new Error('no EOCD');
  let count = buf.readUInt16LE(eocd + 10);
  let cdOff = buf.readUInt32LE(eocd + 16);
  let zip64 = false;
  if (count === 0xFFFF) {
    const loc = buf.lastIndexOf(Buffer.from('PK\x06\x07', 'latin1'), eocd);
    if (loc < 0) throw new Error('zip64 locator missing');
    const z64 = Number(buf.readBigUInt64LE(loc + 8));
    if (buf.readUInt32LE(z64) !== 0x06064b50) throw new Error('zip64 EOCD bad sig');
    count = Number(buf.readBigUInt64LE(z64 + 32));
    cdOff = Number(buf.readBigUInt64LE(z64 + 48));
    zip64 = true;
  }
  const entries = {};
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (buf.toString('latin1', p, p + 4) !== 'PK\x01\x02') throw new Error('bad central @' + i);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const dataStart = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const raw = buf.slice(dataStart, dataStart + csize);
    let data = raw;
    if (method === 8) data = zlib.inflateRawSync(raw);
    if (data.length !== usize) throw new Error('size mismatch for ' + name);
    if (crc32(data) !== (crc >>> 0)) throw new Error('CRC mismatch for ' + name);
    entries[name] = data;
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, count, zip64 };
}

function find7z() {
  const cands = [process.env.SEVENZIP_PATH, '7z', '7za', 'C:/Program Files/7-Zip/7z.exe', 'C:/Program Files (x86)/7-Zip/7z.exe'];
  for (const c of cands) {
    if (!c) continue;
    const r = cp.spawnSync(c, ['i'], { encoding: 'utf8' });
    if (r.error === undefined && r.status === 0) return c;
  }
  return null;
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chmweb-zipstream-test-'));
  try {
    // 1) data + file entries -> stream -> parse -> content/CRC
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'hello world');
    fs.writeFileSync(path.join(tmp, 'b.bin'), Buffer.alloc(200000, 7));
    fs.writeFileSync(path.join(tmp, 'empty.txt'), '');
    const zipBuf = await readAll(createZipReadable([
      { name: 'a.txt', file: path.join(tmp, 'a.txt') },
      { name: 'dir/b.bin', file: path.join(tmp, 'b.bin') },
      { name: 'small.txt', data: 'small-data' },
      { name: 'empty.txt', file: path.join(tmp, 'empty.txt') },
    ]));
    const z = parseZip(zipBuf);
    ok('stream zip parses', z.count === 4);
    ok('stream zip a.txt content', z.entries['a.txt'].toString() === 'hello world');
    ok('stream zip b.bin length', z.entries['dir/b.bin'].length === 200000);
    ok('stream zip small.txt', z.entries['small.txt'].toString() === 'small-data');
    ok('stream zip empty file', z.entries['empty.txt'].length === 0);

    // 2) exportDocsStream content + manifest
    const r = exportDocsStream({ siteRoot: path.join(__dirname, 'docs'), ids: ['7-zip'] });
    const docZip = await readAll(r.stream);
    const dz = parseZip(docZip);
    ok('exportDocsStream manifest has 7-zip only', r.manifest.docs.length === 1 && r.manifest.docs[0] === '7-zip');
    ok('exportDocsStream zip has shell + index + site-index',
      !!dz.entries['d/7-zip/index.html'] && !!dz.entries['index.html'] && !!dz.entries['site-index.json']);
    const dm = JSON.parse(dz.entries['manifest.json'].toString());
    ok('exportDocsStream manifest in zip', dm.docs.length === 1 && dm.docs[0] === '7-zip');

    // 3) ids provided but none valid -> empty selection (不再误退化成全选)
    const none = exportDocs({ siteRoot: path.join(__dirname, 'docs'), ids: ['no-such-doc-xyz'] });
    ok('invalid-only ids no longer exports all', Array.isArray(none.manifest.docs) && none.manifest.docs.length === 0);
    const noneS = exportDocsStream({ siteRoot: path.join(__dirname, 'docs'), ids: ['no-such-doc-xyz'] });
    ok('exportDocsStream invalid-only manifest empty', noneS.manifest.docs.length === 0);
    noneS.stream.destroy();

    // 3b) exportSiteStream（整站流式）能出 zip 且含 manifest / 文档
    const ss = exportSiteStream({ siteRoot: path.join(__dirname, 'docs') });
    const siteZip = await readAll(ss.stream);
    const sz = parseZip(siteZip);
    ok('exportSiteStream has manifest', !!sz.entries['manifest.json']);
    ok('exportSiteStream includes 7-zip doc', !!sz.entries['d/7-zip/index.html']);
    ok('exportSiteStream manifest parses', JSON.parse(sz.entries['manifest.json'].toString()).docs.includes('7-zip'));

    // 4) Zip64: 65,536 entries (> 16-bit EOCD count limit)
    const bigEntries = new Array(65536);
    for (let i = 0; i < bigEntries.length; i++) bigEntries[i] = { name: 'f' + i + '.txt', data: 'a' };
    const bigBuf = await readAll(createZipReadable(bigEntries));
    const bz = parseZip(bigBuf);
    ok('zip64 stream count=65536', bz.count === 65536 && bz.zip64 === true);
    ok('zip64 first/last entries readable', bz.entries['f0.txt'].toString() === 'a' && bz.entries['f65535.txt'].toString() === 'a');

    // 5) 7-Zip independent integrity check (if available; CI installs 7zip)
    const seven = find7z();
    if (seven) {
      const f = path.join(tmp, 'z64.zip');
      fs.writeFileSync(f, bigBuf);
      const t = cp.spawnSync(seven, ['t', f], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
      ok('7z t validates zip64 archive', t.status === 0, 'status=' + t.status);
      const f2 = path.join(tmp, 'docs.zip');
      fs.writeFileSync(f2, docZip);
      const t2 = cp.spawnSync(seven, ['t', f2], { encoding: 'utf8' });
      ok('7z t validates exportDocsStream archive', t2.status === 0, 'status=' + t2.status);
    } else {
      ok('7z available for integrity check', false, '7z not found');
    }
  } catch (e) {
    ok('test-zip-stream crashed', false, e.stack || e.message);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
  console.log(pass ? 'ZIP_STREAM_TEST_PASS' : 'ZIP_STREAM_TEST_FAIL');
  process.exit(pass ? 0 : 1);
})();
