/**
 * Pure TypeScript ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level M, Versions 1-10).
 * Zero runtime dependencies; supports up to 213 UTF-8 bytes (Bilibili QR login URLs are ~120 bytes).
 */

interface QrVersionSpec {
  version: number;
  size: number;
  dataCodewords: number;
  ecPerBlock: number;
  groups: ReadonlyArray<readonly [count: number, dataLen: number]>;
  align: readonly number[];
}

const ECC_M_SPECS: readonly QrVersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 16, ecPerBlock: 10, groups: [[1, 16]], align: [] },
  { version: 2, size: 25, dataCodewords: 28, ecPerBlock: 16, groups: [[1, 28]], align: [6, 18] },
  { version: 3, size: 29, dataCodewords: 44, ecPerBlock: 26, groups: [[1, 44]], align: [6, 22] },
  { version: 4, size: 33, dataCodewords: 64, ecPerBlock: 18, groups: [[2, 32]], align: [6, 26] },
  { version: 5, size: 37, dataCodewords: 86, ecPerBlock: 24, groups: [[2, 43]], align: [6, 30] },
  { version: 6, size: 41, dataCodewords: 108, ecPerBlock: 16, groups: [[4, 27]], align: [6, 34] },
  { version: 7, size: 45, dataCodewords: 124, ecPerBlock: 18, groups: [[4, 31]], align: [6, 22, 38] },
  { version: 8, size: 49, dataCodewords: 154, ecPerBlock: 22, groups: [[2, 38], [2, 39]], align: [6, 24, 42] },
  { version: 9, size: 53, dataCodewords: 182, ecPerBlock: 22, groups: [[3, 36], [2, 37]], align: [6, 26, 46] },
  { version: 10, size: 57, dataCodewords: 216, ecPerBlock: 26, groups: [[4, 43], [1, 44]], align: [6, 28, 50] },
];

// GF(256) exp/log tables with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function chooseVersion(byteLen: number): QrVersionSpec {
  for (const spec of ECC_M_SPECS) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const totalBits = 4 + countBits + byteLen * 8;
    if (totalBits <= spec.dataCodewords * 8) {
      return spec;
    }
  }
  throw new Error(`QR payload too long (${byteLen} bytes, max 213 bytes for v10-M)`);
}

function encodeDataCodewords(bytes: Buffer, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const maxBits = spec.dataCodewords * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(spec.dataCodewords);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i++) {
    let v = 0;
    for (let j = 0; j < 8; j++) {
      v = (v << 1) | bits[i * 8 + j];
    }
    out[i] = v;
  }

  let padIdx = 0;
  for (let i = byteCount; i < spec.dataCodewords; i++) {
    out[i] = padIdx % 2 === 0 ? 0xec : 0x11;
    padIdx++;
  }
  return out;
}

function interleaveCodewords(data: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (const [count, dataLen] of spec.groups) {
    for (let i = 0; i < count; i++) {
      const blk = data.subarray(offset, offset + dataLen);
      offset += dataLen;
      dataBlocks.push(blk);
      ecBlocks.push(rsComputeEc(blk, spec.ecPerBlock));
    }
  }

  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  const result: number[] = [];
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) result.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const blk of ecBlocks) {
      result.push(blk[i]);
    }
  }
  return Uint8Array.from(result);
}

function bchRemainder(val: number, dataBits: number, totalBits: number, poly: number): number {
  const ecBits = totalBits - dataBits;
  let rem = val << ecBits;
  for (let i = dataBits - 1; i >= 0; i--) {
    if ((rem >>> (i + ecBits)) & 1) {
      rem ^= poly << i;
    }
  }
  return rem;
}

function computeFormatBits(mask: number): number {
  // ECC Level M = 0b00
  const data = (0b00 << 3) | (mask & 7);
  const rem = bchRemainder(data, 5, 15, 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  const rem = bchRemainder(version, 6, 18, 0x1f25);
  return (version << 12) | rem;
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function writeFormatInfo(modules: boolean[][], mask: number): void {
  const n = modules.length;
  const bits = computeFormatBits(mask);
  const getBit = (idx: number) => Boolean((bits >>> idx) & 1);

  // Top-left copy (bit 14 -> 0)
  for (let i = 0; i <= 5; i++) modules[8][i] = getBit(14 - i);
  modules[8][7] = getBit(8);
  modules[8][8] = getBit(7);
  modules[7][8] = getBit(6);
  for (let i = 0; i <= 5; i++) modules[5 - i][8] = getBit(5 - i);

  // Bottom-left & top-right copy
  for (let i = 0; i <= 6; i++) modules[n - 1 - i][8] = getBit(14 - i);
  for (let i = 0; i <= 7; i++) modules[8][n - 8 + i] = getBit(7 - i);
}

function writeVersionInfo(modules: boolean[][], version: number): void {
  if (version < 7) return;
  const n = modules.length;
  const bits = computeVersionBits(version);
  for (let i = 0; i < 18; i++) {
    const bit = Boolean((bits >>> i) & 1);
    const a = n - 11 + (i % 3);
    const b = Math.floor(i / 3);
    modules[a][b] = bit;
    modules[b][a] = bit;
  }
}

function buildBaseMatrix(spec: QrVersionSpec): { modules: boolean[][]; isFunc: boolean[][] } {
  const n = spec.size;
  const modules = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const isFunc = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= n || c < 0 || c >= n) return;
    modules[r][c] = dark;
    isFunc[r][c] = true;
  };

  const placeFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const inBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        const inSep = dr === -1 || dr === 7 || dc === -1 || dc === 7;
        setFunc(r, c, !inSep && (inBorder || inCenter));
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, n - 7);
  placeFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = spec.align;
  for (const cr of centers) {
    for (const cc of centers) {
      const overlapsTopLeft = cr <= 8 && cc <= 8;
      const overlapsTopRight = cr <= 8 && cc >= n - 9;
      const overlapsBottomLeft = cr >= n - 9 && cc <= 8;
      if (overlapsTopLeft || overlapsTopRight || overlapsBottomLeft) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(cr + dr, cc + dc, dark);
        }
      }
    }
  }

  // Dark module
  setFunc(4 * spec.version + 9, 8, true);

  // Reserve format info modules
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      isFunc[8][i] = true;
      isFunc[i][8] = true;
    }
  }
  for (let i = 0; i <= 7; i++) {
    isFunc[8][n - 8 + i] = true;
    if (i < 7) isFunc[n - 1 - i][8] = true;
  }

  // Reserve version info modules
  if (spec.version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        isFunc[n - 11 + j][i] = true;
        isFunc[i][n - 11 + j] = true;
      }
    }
  }

  return { modules, isFunc };
}

function penaltyScore(modules: boolean[][]): number {
  const n = modules.length;
  let score = 0;

  // Rule 1: runs of 5+ identical modules in rows and columns
  const checkRun = (len: number) => (len >= 5 ? 3 + (len - 5) : 0);
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (modules[r][c] === modules[r][c - 1]) run++;
      else { score += checkRun(run); run = 1; }
    }
    score += checkRun(run);
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (modules[r][c] === modules[r - 1][c]) run++;
      else { score += checkRun(run); run = 1; }
    }
    score += checkRun(run);
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = modules[r][c];
      if (modules[r][c + 1] === v && modules[r + 1][c] === v && modules[r + 1][c + 1] === v) {
        score += 3;
      }
    }
  }

  // Rule 4: dark module balance
  let darkCount = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (modules[r][c]) darkCount++;
    }
  }
  const pct = (darkCount * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;

  return score;
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = Buffer.from(text, 'utf8');
  const spec = chooseVersion(bytes.length);
  const data = encodeDataCodewords(bytes, spec);
  const stream = interleaveCodewords(data, spec);
  const { modules: base, isFunc } = buildBaseMatrix(spec);
  const n = spec.size;

  // Place data bits in zigzag order
  let bitIdx = 0;
  let upward = true;
  for (let col = n - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (isFunc[r][c]) continue;
        const bytePos = bitIdx >>> 3;
        const bitPos = 7 - (bitIdx & 7);
        base[r][c] = bytePos < stream.length ? Boolean((stream[bytePos] >>> bitPos) & 1) : false;
        bitIdx++;
      }
    }
    upward = !upward;
  }

  // Pick best mask pattern
  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestMatrix: boolean[][] = base;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row) => row.slice());
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!isFunc[r][c] && maskPredicate(mask, r, c)) {
          candidate[r][c] = !candidate[r][c];
        }
      }
    }
    writeFormatInfo(candidate, mask);
    writeVersionInfo(candidate, spec.version);
    const s = penaltyScore(candidate);
    if (s < bestScore) {
      bestScore = s;
      bestMask = mask;
      bestMatrix = candidate;
    }
  }
  void bestMask;
  return bestMatrix;
}

export function generateQrSvg(text: string, sizePx = 220): string {
  const matrix = encodeQrMatrix(text);
  const n = matrix.length;
  const quiet = 4;
  const total = n + quiet * 2;
  const paths: string[] = [];

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) {
        paths.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${sizePx}" height="${sizePx}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#fff"/><path d="${paths.join('')}" fill="#000"/></svg>`;
}
