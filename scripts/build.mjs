#!/usr/bin/env node
/**
 * 落脚上海 · 租房通勤地图 — 构建脚本
 *
 * 把 src/（页面骨架、样式、应用脚本、Leaflet）和 data/（JSON 数据 + 房源照片）
 * 拼回一个自包含的单文件 index.html（双击即可打开，不依赖服务器）。
 *
 * 用法：
 *   node scripts/build.mjs                 # 生成 <仓库根目录>/index.html
 *   node scripts/build.mjs --out _site/index.html
 *
 * 零第三方依赖，Node 18+。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ---------- 参数 ----------
const argv = process.argv.slice(2);
let outArg = 'index.html';
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--out') outArg = argv[++i];
  else if (argv[i].startsWith('--out=')) outArg = argv[i].slice('--out='.length);
  else if (argv[i] === '-h' || argv[i] === '--help') {
    console.log('用法: node scripts/build.mjs [--out <输出路径>]');
    process.exit(0);
  } else {
    console.error(`未知参数: ${argv[i]}`);
    process.exit(1);
  }
}
if (!outArg) {
  console.error('--out 需要一个输出路径');
  process.exit(1);
}
const outPath = path.resolve(ROOT, outArg);

// ---------- 1. 房源照片 → BUNDLED_PHOTOS ----------
// 照片以 data/photos/<id>.jpg 存放，构建时按 bundled_records.json 里的顺序与 MIME 转成 base64。
const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const records = JSON.parse(read('data/bundled_records.json'));
const photoEntries = [];
const photoIds = new Set();
for (const rec of records) {
  for (const photo of rec.photos || []) {
    if (photoIds.has(photo.id)) throw new Error(`照片 id 重复: ${photo.id}`);
    photoIds.add(photo.id);
    const ext = MIME_EXT[photo.type] || 'jpg';
    const rel = `data/photos/${photo.id}.${ext}`;
    const file = path.join(ROOT, rel);
    if (!fs.existsSync(file)) throw new Error(`缺少照片文件: ${rel}`);
    const b64 = fs.readFileSync(file).toString('base64');
    photoEntries.push(`${JSON.stringify(photo.id)}:{"mime":${JSON.stringify(photo.type || 'image/jpeg')},"b64":"${b64}"}`);
  }
}
const photoDir = path.join(ROOT, 'data', 'photos');
const stray = fs.readdirSync(photoDir).filter((f) => !/^\.|^README/i.test(f) && !photoIds.has(path.parse(f).name));
if (stray.length) console.warn(`提示: data/photos 下有 ${stray.length} 个未被 bundled_records.json 引用的文件（不会打包）: ${stray.slice(0, 5).join(', ')}${stray.length > 5 ? ' …' : ''}`);

// ---------- 2. 组装 window.SH_MAP_DATA ----------
const part = (key, rel) => `${JSON.stringify(key)}:${read(rel).trim()}`;
const dataText =
  '{' +
  [
    part('META', 'data/meta.json'),
    part('RENTALS', 'data/rentals.json'),
    part('ROUTE_TABLE', 'data/route_table.json'),
    part('NETWORK', 'data/network.json'),
    part('SUBWAYS', 'data/subways.json'),
    part('SEED_SPECS', 'data/seed_specs.json'),
    part('BUNDLED_RECORD', 'data/bundled_record.json'),
    `"BUNDLED_PHOTOS":{${photoEntries.join(',')}}`,
    part('ISOCHRONES', 'data/isochrones.json'),
    part('LINE_COLORS', 'data/line_colors.json'),
    part('BUNDLED_RECORDS', 'data/bundled_records.json'),
  ].join(',') +
  '}';

// 构建期校验：数据必须是合法 JSON，且不能提前闭合 <script>
JSON.parse(dataText);
if (/<\/script/i.test(dataText)) throw new Error('数据里出现了 </script，会破坏内联脚本');

// ---------- 3. 注入模板 ----------
const replacements = {
  '{{LEAFLET_CSS}}': read('src/vendor/leaflet/leaflet.css').trim(),
  '{{STYLE_CSS}}': read('src/style.css').trim(),
  '{{LEAFLET_JS}}': read('src/vendor/leaflet/leaflet.js').trim(),
  '{{DATA_JS}}': `window.SH_MAP_DATA = ${dataText};`,
  '{{APP_JS}}': read('src/app.js').trim(),
};

let html = read('src/template.html');
for (const [token, value] of Object.entries(replacements)) {
  const count = html.split(token).length - 1;
  if (count !== 1) throw new Error(`src/template.html 中占位符 ${token} 应出现 1 次，实际 ${count} 次`);
  html = html.split(token).join(value);
}
if (/\{\{[A-Z_]+\}\}/.test(html)) throw new Error('src/template.html 里还有未识别的占位符');

// ---------- 4. 写出 ----------
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, html, 'utf8');
const size = fs.statSync(outPath).size;
const relOut = path.relative(ROOT, outPath) || outPath;
console.log(
  `已生成 ${relOut}：${(size / 1048576).toFixed(1)} MB（${records.reduce((n, r) => n + (r.photos || []).length, 0)} 张照片内嵌为 base64）`
);