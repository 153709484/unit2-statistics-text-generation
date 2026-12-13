#!/usr/bin/env node
/**
 * tools/build-corpus.js
 * 从教材 PDF 的文本提取结果中切出「第二单元 文本的智能生成」正文，
 * 清洗成纯中文语料，写入 data/corpus-unit2.txt。
 *
 * 用法： node tools/build-corpus.js <extracted.md> [out.txt]
 * 说明： 只做一次性的语料构建，运行期不依赖。
 */
const fs = require('fs');
const path = require('path');

const src = process.argv[2];
if (!src) {
  console.error('用法: node tools/build-corpus.js <extracted.md> [out.txt]');
  process.exit(2);
}
const out = process.argv[3] || path.join(__dirname, '..', 'data', 'corpus-unit2.txt');

const lines = fs.readFileSync(src, 'utf8').split(/\r?\n/);

// 第二单元正文区间：从「第二单元　文本的智能生成 34」到「第三单元」开始之前
let start = lines.findIndex((l) => /第二单元.*文本的智能生成\s*34/.test(l));
if (start < 0) start = lines.findIndex((l) => l.includes('文本的智能生成') && l.includes('单元'));
let end = lines.findIndex((l, i) => i > start && /第三单元.*图像、声音与视频/.test(l));
if (end < 0) end = lines.length;

const keep = [];
for (let i = start; i < end; i++) {
  let l = lines[i];
  if (!l) continue;
  if (/^<!--\s*Page/.test(l)) continue;         // 分页标记
  if (/<!--\s*Image omitted/.test(l)) continue; // 图片占位
  l = l.replace(/^#+\s*/, '');                  // markdown 标题
  l = l.replace(/^[-*]\s*/, '');                // 列表符号
  l = l.replace(/第二单元\s*文本的智能生成\s*\d+/g, ''); // 页眉 + 页码
  l = l.replace(/第\s*\d+\s*课/g, ' ');
  l = l.replace(/学习活动\s*\d+/g, ' ');
  l = l.replace(/_+/g, ' ');
  l = l.replace(/[图表]\s*\d+\.\d+/g, ' ');
  if (!l.trim()) continue;
  keep.push(l.trim());
}

// 只保留汉字与断句标点，其余清掉；标点保留用于断句
let text = keep.join('\n');
text = text.replace(/[^\u4E00-\u9FFF\u3002\uFF0C\uFF1F\uFF01\uFF1B\uFF1A\u201C\u201D\u3001\n]/g, ' ');
text = text.replace(/[ \t]+/g, ' ');
text = text
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l.length > 0)
  .join('\n');

// 把连续的短行（教材排版断行）拼回句子：行尾不是句末标点的，与下一行合并
const rows = text.split('\n');
const merged = [];
for (const r of rows) {
  if (merged.length && !/[。？！；]$/.test(merged[merged.length - 1])) {
    merged[merged.length - 1] += r;
  } else {
    merged.push(r);
  }
}

const finalText =
  merged
    .map((l) => l.replace(/^[，。？！；、：]+/, '').replace(/[，、：]+$/, ''))
    .filter((l) => l.replace(/[^\u4E00-\u9FFF]/g, '').length >= 4)
    .join('\n') + '\n';

const hanzi = (finalText.match(/[\u4E00-\u9FFF]/g) || []).length;
fs.writeFileSync(out, finalText, 'utf8');
console.log('已写入', out);
console.log('行数', finalText.trim().split('\n').length, '汉字数', hanzi);
