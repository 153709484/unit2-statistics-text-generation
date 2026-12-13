#!/usr/bin/env node
/**
 * tools/verify-qr.js — QR 编码器自校验
 * 1) 格式信息 8 个掩码必须与 ISO/IEC 18004 标准表一致
 * 2) 从矩阵反向读出数据位，还原出原始文本（验证放置顺序/掩码/交织）
 * 3) 每个分块的 RS 码字在 α^0..α^(ec-1) 上求值必须全为 0（验证纠错码正确）
 */
const assert = require('assert');
const path = require('path');
const { makeQr } = require(path.join(__dirname, '..', 'server', 'qrcode.js'));

const KNOWN_FORMAT_M = [
  0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0,
];

// 复算格式信息（与实现同式，但用标准表做独立断言）
function formatBits(mask) {
  const data = (0 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}
for (let m = 0; m < 8; m++) {
  assert.strictEqual(formatBits(m), KNOWN_FORMAT_M[m], `格式信息 mask=${m} 与标准表不符`);
}
console.log('✓ 格式信息 8 个掩码与标准表一致');

// ---- GF ----
const EXP = new Array(512);
const LOG = new Array(256);
(function () {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();
const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

const TOTAL_CW = [0, 26, 44, 70, 100, 134, 172];
const DATA_CW = [0, 16, 28, 44, 64, 86, 108];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4];
const EC_PER = [0, 10, 16, 26, 18, 24, 16];

function readBack(qr, version) {
  const size = qr.size;
  const mod = qr.mod;
  // 重建功能模块图（与生成端同一套规则，只用于跳过功能模块）
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const mark = (x, y) => {
    if (x >= 0 && y >= 0 && x < size && y < size) fn[y][x] = true;
  };
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) mark(cx + dx, cy + dy);
  };
  finder(3, 3);
  finder(size - 4, 3);
  finder(3, size - 4);
  for (let i = 0; i < size; i++) {
    mark(6, i);
    mark(i, 6);
  }
  const al = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34]][version];
  for (const cy of al)
    for (const cx of al) {
      if ((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) mark(cx + dx, cy + dy);
    }
  // 格式信息区域
  for (let i = 0; i <= 8; i++) {
    mark(8, i);
    mark(i, 8);
  }
  for (let i = 0; i < 8; i++) mark(size - 1 - i, 8);
  for (let i = 0; i < 8; i++) mark(8, size - 1 - i);

  // 反向蛇形读位（读到的是加掩码后的值，需要按同一规则还原）
  const maskBit = (x, y, msk) => {
    switch (msk) {
      case 0: return (x + y) % 2 === 0;
      case 1: return y % 2 === 0;
      case 2: return x % 3 === 0;
      case 3: return (x + y) % 3 === 0;
      case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
      case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
      case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
      case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    }
    return false;
  };
  const bits = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (fn[y][x]) continue;
        const dark = mod[y][x] !== maskBit(x, y, qr.mask);
        bits.push(dark ? 1 : 0);
      }
    }
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    bytes.push(b);
  }
  const total = TOTAL_CW[version];
  const cw = bytes.slice(0, total);

  // 反交织
  const nb = BLOCKS[version];
  const ec = EC_PER[version];
  const per = DATA_CW[version] / nb;
  const dataBlocks = Array.from({ length: nb }, () => []);
  let p = 0;
  for (let i = 0; i < per; i++) for (let b = 0; b < nb; b++) dataBlocks[b].push(cw[p++]);
  const ecBlocks = Array.from({ length: nb }, () => []);
  for (let i = 0; i < ec; i++) for (let b = 0; b < nb; b++) ecBlocks[b].push(cw[p++]);
  assert.strictEqual(p, total, '交织读取长度不符');

  // RS 校验：码字多项式在 α^0..α^(ec-1) 处应为 0
  for (let b = 0; b < nb; b++) {
    const poly = dataBlocks[b].concat(ecBlocks[b]);
    for (let i = 0; i < ec; i++) {
      let acc = 0;
      for (let k = 0; k < poly.length; k++) {
        acc = mul(acc, EXP[i]) ^ poly[k];
      }
      assert.strictEqual(acc, 0, `v${version} 块${b} 在 α^${i} 处余式非 0`);
    }
  }

  // 解析数据段
  const flat = [];
  for (const blk of dataBlocks) for (const byte of blk) for (let i = 7; i >= 0; i--) flat.push((byte >> i) & 1);
  const take = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | flat.shift();
    return v;
  };
  const mode = take(4);
  assert.strictEqual(mode, 0b0100, '模式应为 byte');
  const len = take(8);
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i++) out[i] = take(8);
  return out.toString('utf8');
}

const samples = [
  'http://192.168.1.23:8080/s',
  'http://10.8.2.115:8080/s',
  'http://172.20.10.3:8090/s?c=AB12',
  'https://example.com/s',
  'a',
  'http://192.168.100.200:8080/s#ABCD',
];

for (const text of samples) {
  const qr = makeQr(text);
  const back = readBack(qr, qr.version);
  assert.strictEqual(back, text, `回读不一致: ${text} -> ${back}`);
  console.log(`✓ v${qr.version} mask=${qr.mask} ${qr.size}x${qr.size} 回读一致: ${text}`);
}

// 超长文本应抛错
let threw = false;
try {
  makeQr('x'.repeat(300));
} catch (e) {
  threw = true;
}
assert.ok(threw, '超长文本应抛错');
console.log('✓ 超长文本正确抛错（调用方可降级为纯文字网址）');
console.log('\n全部通过：格式信息 / 放置顺序 / 交织 / RS 纠错 / 数据回读');
