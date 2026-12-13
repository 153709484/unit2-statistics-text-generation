/**
 * server/qrcode.js — 极简 QR 编码器（byte 模式 / 纠错等级 M / 版本 1~6）
 * 只服务于一件事：把局域网地址渲染成离线可扫的二维码 SVG。
 * 足够覆盖 http://192.168.x.x:8080/s 这类短文本；超长文本抛错，由调用方降级为纯文字网址。
 */

const TOTAL_CW = [0, 26, 44, 70, 100, 134, 172];
const DATA_CW = [0, 16, 28, 44, 64, 86, 108];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4];
const EC_PER = [0, 10, 16, 26, 18, 24, 16];
const ALIGN = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34]];
const ECC_M = 0; // 格式信息里 M 等级为 00（L=01, M=00, Q=11, H=10）

// ---------- GF(256) ----------
const EXP = new Array(512);
const LOG = new Array(256);
(function initGF() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

function generatorPoly(degree) {
  let g = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      next[j] ^= g[j];
      next[j + 1] ^= gfMul(g[j], EXP[i]);
    }
    g = next;
  }
  return g; // 最高次在前，g[0] === 1
}

function rsEncode(data, ecLen) {
  const gen = generatorPoly(ecLen);
  const rem = new Array(ecLen).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.shift();
    rem.push(0);
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) rem[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return rem;
}

// ---------- 数据编码 ----------
function pickVersion(byteLen) {
  for (let v = 1; v <= 6; v++) {
    const capBits = DATA_CW[v] * 8;
    if (4 + 8 + byteLen * 8 <= capBits) return v;
  }
  return null;
}

function buildCodewords(text, version) {
  const bytes = Buffer.from(text, 'utf8');
  const capBits = DATA_CW[version] * 8;
  const bits = [];
  const push = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  push(0b0100, 4); // byte 模式
  push(bytes.length, 8);
  for (const b of bytes) push(b, 8);

  // 终止符
  for (let i = 0; i < 4 && bits.length < capBits; i++) bits.push(0);
  // 补齐到字节
  while (bits.length % 8 !== 0) bits.push(0);
  // 补位字节
  const padBytes = [0xec, 0x11];
  let k = 0;
  while (bits.length < capBits) {
    push(padBytes[k++ % 2], 8);
  }

  const cw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    cw.push(b);
  }

  // 分块 + RS + 交织
  const nb = BLOCKS[version];
  const ec = EC_PER[version];
  const per = DATA_CW[version] / nb;
  const dataBlocks = [];
  const ecBlocks = [];
  for (let i = 0; i < nb; i++) {
    const d = cw.slice(i * per, (i + 1) * per);
    dataBlocks.push(d);
    ecBlocks.push(rsEncode(d, ec));
  }
  const out = [];
  for (let i = 0; i < per; i++) for (const b of dataBlocks) out.push(b[i]);
  for (let i = 0; i < ec; i++) for (const b of ecBlocks) out.push(b[i]);
  return out;
}

// ---------- 矩阵 ----------
function formatBits(mask) {
  const data = (ECC_M << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

const BIT = (val, i) => ((val >> i) & 1) !== 0;

function buildMatrix(codewords, version, mask) {
  const size = 17 + 4 * version;
  const mod = Array.from({ length: size }, () => new Array(size).fill(false));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));

  const setFn = (x, y, dark) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    mod[y][x] = !!dark;
    fn[y][x] = true;
  };

  // 定位图案（含分隔符）
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFn(cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
  };
  finder(3, 3);
  finder(size - 4, 3);
  finder(3, size - 4);

  // 定时图案
  for (let i = 0; i < size; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // 校正图案
  const al = ALIGN[version] || [];
  for (const cy of al) {
    for (const cx of al) {
      if (
        (cx === 6 && cy === 6) ||
        (cx === 6 && cy === size - 7) ||
        (cx === size - 7 && cy === 6)
      )
        continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFn(cx + dx, cy + dy, dist !== 1);
        }
      }
    }
  }

  const drawFormat = (msk) => {
    const bits = formatBits(msk);
    for (let i = 0; i <= 5; i++) setFn(8, i, BIT(bits, i));
    setFn(8, 7, BIT(bits, 6));
    setFn(8, 8, BIT(bits, 7));
    setFn(7, 8, BIT(bits, 8));
    for (let i = 9; i < 15; i++) setFn(14 - i, 8, BIT(bits, i));

    for (let i = 0; i < 8; i++) setFn(size - 1 - i, 8, BIT(bits, i));
    for (let i = 8; i < 15; i++) setFn(8, size - 15 + i, BIT(bits, i));
    setFn(8, size - 8, true); // 固定暗模块
  };
  drawFormat(mask); // 先占位，标记为功能模块

  // 数据填充（蛇形）
  let i = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!fn[y][x] && i < totalBits) {
          mod[y][x] = BIT(codewords[i >>> 3], 7 - (i & 7));
          i++;
        }
      }
    }
  }

  // 掩码
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (fn[y][x]) continue;
      let inv = false;
      switch (mask) {
        case 0: inv = (x + y) % 2 === 0; break;
        case 1: inv = y % 2 === 0; break;
        case 2: inv = x % 3 === 0; break;
        case 3: inv = (x + y) % 3 === 0; break;
        case 4: inv = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
        case 5: inv = ((x * y) % 2) + ((x * y) % 3) === 0; break;
        case 6: inv = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        case 7: inv = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
      }
      if (inv) mod[y][x] = !mod[y][x];
    }
  }

  return { size, mod };
}

function penalty(mod, size) {
  let score = 0;

  // 规则 1：连续同色 ≥5
  for (let y = 0; y < size; y++) {
    let run = 1;
    for (let x = 1; x <= size; x++) {
      if (x < size && mod[y][x] === mod[y][x - 1]) run++;
      else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
  }
  for (let x = 0; x < size; x++) {
    let run = 1;
    for (let y = 1; y <= size; y++) {
      if (y < size && mod[y][x] === mod[y - 1][x]) run++;
      else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
  }

  // 规则 2：2×2 同色块
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = mod[y][x];
      if (c === mod[y][x + 1] && c === mod[y + 1][x] && c === mod[y + 1][x + 1]) score += 3;
    }
  }

  // 规则 3：类定位图案
  const pat1 = [true, false, true, true, true, false, true, false, false, false, false];
  const pat2 = pat1.slice().reverse();
  const hit = (arr) => {
    for (let s = 0; s + 11 <= arr.length; s++) {
      let m1 = true;
      let m2 = true;
      for (let k = 0; k < 11; k++) {
        if (arr[s + k] !== pat1[k]) m1 = false;
        if (arr[s + k] !== pat2[k]) m2 = false;
      }
      if (m1 || m2) score += 40;
    }
  };
  for (let y = 0; y < size; y++) hit(mod[y]);
  for (let x = 0; x < size; x++) hit(mod.map((r) => r[x]));

  // 规则 4：暗色比例
  let dark = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (mod[y][x]) dark++;
  const total = size * size;
  const pct = (dark * 100) / total;
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;

  return score;
}

/** 生成 QR 矩阵 */
function makeQr(text) {
  const bytes = Buffer.from(text, 'utf8');
  const version = pickVersion(bytes.length);
  if (!version) throw new Error('QR_TEXT_TOO_LONG');
  const cw = buildCodewords(text, version);

  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    const m = buildMatrix(cw, version, mask);
    const p = penalty(m.mod, m.size);
    if (!best || p < best.penalty) best = { version, mask, mod: m.mod, size: m.size, penalty: p };
  }
  return best;
}

/** 输出 SVG；quiet zone 默认 4 模块 */
function toSvg(qr, opts) {
  const moduleSize = (opts && opts.moduleSize) || 8;
  const margin = opts && opts.margin !== undefined ? opts.margin : 4;
  const size = qr.size;
  const full = size + margin * 2;
  const parts = [];
  for (let y = 0; y < size; y++) {
    let x = 0;
    while (x < size) {
      if (!qr.mod[y][x]) {
        x++;
        continue;
      }
      let w = 1;
      while (x + w < size && qr.mod[y][x + w]) w++;
      parts.push(`M${(x + margin) * moduleSize} ${(y + margin) * moduleSize}h${w * moduleSize}v${moduleSize}h-${w * moduleSize}z`);
      x += w;
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${full * moduleSize}" height="${full * moduleSize}" viewBox="0 0 ${full * moduleSize} ${full * moduleSize}" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="#fff"/>` +
    `<path d="${parts.join('')}" fill="#000"/></svg>`
  );
}

module.exports = { makeQr, toSvg };
