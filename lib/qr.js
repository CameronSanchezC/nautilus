// Minimal QR code encoder for the 2FA setup screen.
//
// Byte mode, error correction level M, versions 1 to 8 (up to 152
// bytes, enough for an otpauth URI). Written locally so the setup
// secret never goes to a third-party QR image service. Output is an
// SVG string the dashboard can inline, plus the raw module matrix for
// tests.
const ECC_PER_BLOCK_M = [10, 16, 26, 18, 24, 16, 18, 22];
const NUM_BLOCKS_M = [1, 1, 1, 2, 2, 4, 4, 4];
const TOTAL_CODEWORDS = [26, 44, 70, 100, 134, 172, 196, 242];
const REMAINDER_BITS = [0, 7, 7, 7, 7, 7, 0, 0];
const ALIGNMENT_POSITIONS = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42]];

function dataCapacityCodewords(version) {
  const i = version - 1;
  return TOTAL_CODEWORDS[i] - ECC_PER_BLOCK_M[i] * NUM_BLOCKS_M[i];
}

function pickVersion(byteLength) {
  for (let v = 1; v <= 8; v++) {
    // 4 mode bits + 8 length bits + data must fit.
    if (byteLength <= dataCapacityCodewords(v) - 2) return v;
  }
  throw new Error('Text is too long for a version 8 QR code.');
}

// Reed-Solomon over GF(256) with primitive polynomial 0x11D.
const GF_EXP = new Array(512);
const GF_LOG = new Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}
function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}
function reedSolomonDivisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return result;
}
function reedSolomonRemainder(data, divisor) {
  const result = new Array(divisor.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ result.shift();
    result.push(0);
    divisor.forEach((coef, i) => { result[i] ^= gfMul(coef, factor); });
  }
  return result;
}

function encodeDataCodewords(bytes, version) {
  const capacityBits = dataCapacityCodewords(version) * 8;
  const bits = [];
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4); // byte mode
  push(bytes.length, 8);
  for (const byte of bytes) push(byte, 8);
  push(0, Math.min(4, capacityBits - bits.length)); // terminator
  while (bits.length % 8 !== 0) bits.push(0);
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    codewords.push(bits.slice(i, i + 8).reduce((acc, bit) => (acc << 1) | bit, 0));
  }
  for (let pad = 0xec; codewords.length < dataCapacityCodewords(version); pad ^= 0xec ^ 0x11) {
    codewords.push(pad);
  }
  return codewords;
}

function addEccAndInterleave(data, version) {
  const i = version - 1;
  const numBlocks = NUM_BLOCKS_M[i];
  const eccLen = ECC_PER_BLOCK_M[i];
  const total = TOTAL_CODEWORDS[i];
  const shortBlockLen = Math.floor(total / numBlocks);
  const longBlocks = total % numBlocks;
  const divisor = reedSolomonDivisor(eccLen);
  const blocks = [];
  let offset = 0;
  for (let b = 0; b < numBlocks; b++) {
    const dataLen = shortBlockLen - eccLen + (b >= numBlocks - longBlocks ? 1 : 0);
    const block = data.slice(offset, offset + dataLen);
    offset += dataLen;
    blocks.push({ data: block, ecc: reedSolomonRemainder(block, divisor) });
  }
  const out = [];
  const maxData = Math.max(...blocks.map((b) => b.data.length));
  for (let j = 0; j < maxData; j++) {
    for (const block of blocks) if (j < block.data.length) out.push(block.data[j]);
  }
  for (let j = 0; j < eccLen; j++) {
    for (const block of blocks) out.push(block.ecc[j]);
  }
  return out;
}

function makeMatrix(version) {
  const size = version * 4 + 17;
  return {
    size,
    modules: Array.from({ length: size }, () => new Array(size).fill(false)),
    isFunction: Array.from({ length: size }, () => new Array(size).fill(false)),
  };
}

function setFunction(m, x, y, dark) {
  if (x >= 0 && x < m.size && y >= 0 && y < m.size) {
    m.modules[y][x] = dark;
    m.isFunction[y][x] = true;
  }
}

function drawFunctionPatterns(m, version) {
  const size = m.size;
  // Timing patterns.
  for (let i = 0; i < size; i++) {
    setFunction(m, i, 6, i % 2 === 0);
    setFunction(m, 6, i, i % 2 === 0);
  }
  // Finder patterns with separators.
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunction(m, cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
  };
  finder(3, 3);
  finder(size - 4, 3);
  finder(3, size - 4);
  // Alignment patterns.
  const positions = ALIGNMENT_POSITIONS[version - 1];
  for (const cy of positions) {
    for (const cx of positions) {
      const nearFinder = (cx === positions[0] && cy === positions[0]) ||
        (cx === positions[0] && cy === positions[positions.length - 1]) ||
        (cx === positions[positions.length - 1] && cy === positions[0]);
      if (nearFinder) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunction(m, cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0;
      setFunction(m, size - 11 + (i % 3), Math.floor(i / 3), dark);
      setFunction(m, Math.floor(i / 3), size - 11 + (i % 3), dark);
    }
  }
  // Reserve format information areas (drawn for real once mask known).
  drawFormatBits(m, 0);
}

function drawFormatBits(m, mask) {
  const size = m.size;
  // Error correction level M has format indicator bits 00.
  const data = mask; // (00 << 3) | mask
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i) => ((bits >>> i) & 1) !== 0;
  for (let i = 0; i <= 5; i++) setFunction(m, 8, i, bit(i));
  setFunction(m, 8, 7, bit(6));
  setFunction(m, 8, 8, bit(7));
  setFunction(m, 7, 8, bit(8));
  for (let i = 9; i < 15; i++) setFunction(m, 14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) setFunction(m, size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) setFunction(m, 8, size - 15 + i, bit(i));
  setFunction(m, 8, size - 8, true); // dark module
}

function drawCodewords(m, codewords, version) {
  const size = m.size;
  let bitIndex = 0;
  const totalBits = codewords.length * 8 + REMAINDER_BITS[version - 1];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!m.isFunction[y][x] && bitIndex < totalBits) {
          const byte = codewords[bitIndex >>> 3] || 0;
          m.modules[y][x] = ((byte >>> (7 - (bitIndex & 7))) & 1) !== 0;
          bitIndex++;
        }
      }
    }
  }
}

function applyMask(m, mask) {
  for (let y = 0; y < m.size; y++) {
    for (let x = 0; x < m.size; x++) {
      if (m.isFunction[y][x]) continue;
      let invert = false;
      switch (mask) {
        case 0: invert = (x + y) % 2 === 0; break;
        case 1: invert = y % 2 === 0; break;
        case 2: invert = x % 3 === 0; break;
        case 3: invert = (x + y) % 3 === 0; break;
        case 4: invert = (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0; break;
        case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break;
        case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        case 7: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        default: break;
      }
      if (invert) m.modules[y][x] = !m.modules[y][x];
    }
  }
}

// Mask penalty scoring, the four standard rules.
function penaltyScore(m) {
  const size = m.size;
  const mod = m.modules;
  let score = 0;
  const runHistory = new Array(7).fill(0);
  const scoreRuns = (get) => {
    let s = 0;
    let runColor = false;
    let runLength = 0;
    runHistory.fill(0);
    for (let i = 0; i < size; i++) {
      if (get(i) === runColor) {
        runLength++;
        if (runLength === 5) s += 3;
        else if (runLength > 5) s += 1;
      } else {
        runHistory.shift();
        runHistory.push(runLength);
        if (!runColor) s += finderPenalty(runHistory) * 40;
        runColor = get(i);
        runLength = 1;
      }
    }
    if (runColor) {
      runHistory.shift();
      runHistory.push(runLength);
      runLength = 0;
    }
    runHistory.shift();
    runHistory.push(runLength + size);
    s += finderPenalty(runHistory) * 40;
    return s;
  };
  for (let y = 0; y < size; y++) score += scoreRuns((x) => mod[y][x]);
  for (let x = 0; x < size; x++) score += scoreRuns((y) => mod[y][x]);
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = mod[y][x];
      if (c === mod[y][x + 1] && c === mod[y + 1][x] && c === mod[y + 1][x + 1]) {
        score += 3;
      }
    }
  }
  let dark = 0;
  for (const row of mod) for (const cell of row) if (cell) dark++;
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  score += k * 10;
  return score;
}

function finderPenalty(history) {
  const n = history[1];
  const core = n > 0 && history[2] === n && history[3] === n * 3 &&
    history[4] === n && history[5] === n;
  return (core && history[0] >= n * 4 && history[6] >= n ? 1 : 0) +
    (core && history[6] >= n * 4 && history[0] >= n ? 1 : 0);
}

function encodeQr(text) {
  const bytes = [...Buffer.from(String(text), 'utf8')];
  const version = pickVersion(bytes.length);
  const data = encodeDataCodewords(bytes, version);
  const codewords = addEccAndInterleave(data, version);
  let best = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const m = makeMatrix(version);
    drawFunctionPatterns(m, version);
    drawCodewords(m, codewords, version);
    applyMask(m, mask);
    drawFormatBits(m, mask);
    const score = penaltyScore(m);
    if (score < bestScore) {
      bestScore = score;
      best = m;
    }
  }
  return { version, size: best.size, modules: best.modules };
}

function qrSvg(text, options = {}) {
  const { size, modules } = encodeQr(text);
  const border = 2;
  const dim = size + border * 2;
  let path = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (modules[y][x]) path += 'M' + (x + border) + ' ' + (y + border) + 'h1v1h-1z';
    }
  }
  const label = options.label || 'QR code';
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + dim + ' ' + dim +
    '" role="img" aria-label="' + label.replace(/"/g, '') + '">' +
    '<rect width="' + dim + '" height="' + dim + '" fill="#ffffff"/>' +
    '<path d="' + path + '" fill="#08131a"/></svg>';
}

module.exports = { encodeQr, qrSvg, pickVersion };
