'use strict';
// test-pages.js — 生成页静态自测（2026-12-16 UI 改进补充）
//   1) landing.build 生成的每个页面内联 <script> 必须能通过 JS 语法解析
//   2) 上传页必须含大小上限提示 / 前端预检 / 导出预检调用
//   3) 我的文档页必须真的定义 batchExport 函数（2026-08-20 曾把 function 头弄丢）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { build } = require('./src/lib/landing');

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'chmweb-pages-test-'));
let pass = true;
const ok = (n, c, x) => { console.log((c ? 'OK  ' : 'FAIL') + ' ' + n + (x ? '  [' + x + ']' : '')); if (!c) pass = false; };

try {
  build({ outDir: out, docs: [{ id: 'x', name: 'X', href: 'd/x/' }] });
  const pages = ['index.html', 'browse.html', 'upload.html', 'mine.html', 'terms.html', 'privacy.html', 'disclaimer.html', 'report.html', 'admin.html'];
  for (const f of pages) {
    const html = fs.readFileSync(path.join(out, f), 'utf8');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    let syntax = true, msg = '';
    for (const m of scripts) {
      try { new Function(m[1]); } catch (e) { syntax = false; msg = e.message; }
    }
    ok('inline script syntax: ' + f, syntax && scripts.length > 0, msg);
    if (f === 'upload.html') {
      ok('upload page mentions limit hint', html.includes('upLimitHint') && html.includes('单个 .chm 最大'));
      ok('upload page loads /api/config', html.includes('/api/config'));
      ok('upload page links to export preflight', html.includes('/api/export-preflight'));
      ok('upload page has client-side size guard', html.includes('tooBig') && html.includes('f.size>limitCfg.maxUploadBytes'));
      ok('upload page has 413 fallback text', html.includes('xhr.status===413') && html.includes('文件过大：超过单个 .chm 上限'));
    }
    if (f === 'mine.html') {
      ok('mine page defines function batchExport()', /function batchExport\(\)\{/.test(html));
      ok('mine page uses export preflight', html.includes('/api/export-preflight'));
      ok('mine page has GET fallback', html.includes('downloadExportGet'));
      ok('mine page shows export limit hint', html.includes('exportLimitHint'));
    }
  }
} catch (e) {
  ok('test-pages crashed', false, e.message);
} finally {
  try { fs.rmSync(out, { recursive: true, force: true }); } catch (_) {}
}
console.log(pass ? 'PAGES_TEST_PASS' : 'PAGES_TEST_FAIL');
process.exit(pass ? 0 : 1);
