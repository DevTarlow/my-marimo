// Minimal zero-dependency QR code encoder (ISO/IEC 18004, Versions 1-4, Byte mode, ECC Level L).
// Used solely for rendering local LAN pairing URLs as crisp inline SVGs.

interface VersionSpec {
  version: number;
  size: number;
  dataCodewords: number;
  ecCodewords: number;
  maxBytes: number;
  align: number[];
}

const VERSIONS: VersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 19, ecCodewords: 7, maxBytes: 17, align: [] },
  { version: 2, size: 25, dataCodewords: 34, ecCodewords: 10, maxBytes: 32, align: [6, 18] },
  { version: 3, size: 29, dataCodewords: 55, ecCodewords: 15, maxBytes: 53, align: [6, 22] },
  { version: 4, size: 33, dataCodewords: 80, ecCodewords: 20, maxBytes: 78, align: [6, 26] }
];

// GF(256) exp/log tables with primitive polynomial 0x11d.
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const coef = data[i]! ^ res[0]!;
    res.copyWithin(0, 1);
    res[ecCount - 1] = 0;
    if (coef !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        res[j] = res[j]! ^ gfMul(gen[j + 1]!, coef);
      }
    }
  }
  return res;
}

function buildCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator (0100) + 8-bit length
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = spec.dataCodewords * 8;
  const terminator = Math.min(4, maxBits - bits.length);
  pushBits(0, terminator);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.dataCodewords);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let b = 0; b < 8; b += 1) val = (val << 1) | bits[i + b]!;
    data[byteIdx++] = val;
  }
  let padToggle = 0;
  while (byteIdx < spec.dataCodewords) {
    data[byteIdx++] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }

  const ec = rsComputeEc(data, spec.ecCodewords);
  const full = new Uint8Array(data.length + ec.length);
  full.set(data, 0);
  full.set(ec, data.length);
  return full;
}

function computeFormatBits(mask: number): number {
  // ECC Level L = 0b01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function maskFn(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function createBaseMatrix(spec: VersionSpec): { modules: Uint8Array[]; isFunc: Uint8Array[] } {
  const n = spec.size;
  const modules = Array.from({ length: n }, () => new Uint8Array(n));
  const isFunc = Array.from({ length: n }, () => new Uint8Array(n));

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return;
    modules[r]![c] = dark ? 1 : 0;
    isFunc[r]![c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (tr: number, tc: number) => {
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) {
        const rr = tr + r;
        const cc = tc + c;
        if (rr < 0 || cc < 0 || rr >= n || cc >= n) continue;
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const dark =
          inOuter &&
          (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setFunc(rr, cc, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i += 1) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment pattern (skip overlaps with finders)
  for (const ar of spec.align) {
    for (const ac of spec.align) {
      if ((ar === 6 && ac === 6) || (ar === 6 && ac === n - 7) || (ar === n - 7 && ac === 6)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(ar + dr, ac + dc, dist === 0 || dist === 2);
        }
      }
    }
  }

  // Dark module
  setFunc(n - 8, 8, true);

  // Reserve format info strips
  for (let i = 0; i < 9; i += 1) {
    if (!isFunc[8]![i]) setFunc(8, i, false);
    if (!isFunc[i]![8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i += 1) {
    setFunc(8, n - 1 - i, false);
  }
  for (let i = 0; i < 7; i += 1) {
    setFunc(n - 1 - i, 8, false);
  }

  return { modules, isFunc };
}

function applyFormatBits(modules: Uint8Array[], mask: number): void {
  const n = modules.length;
  const bits = computeFormatBits(mask);
  const bit = (i: number) => (bits >>> i) & 1;

  // Around top-left finder
  for (let i = 0; i <= 5; i += 1) modules[8]![i] = bit(14 - i);
  modules[8]![7] = bit(8);
  modules[8]![8] = bit(7);
  modules[7]![8] = bit(6);
  for (let i = 0; i <= 5; i += 1) modules[5 - i]![8] = bit(5 - i);

  // Top-right and bottom-left copies
  for (let i = 0; i <= 7; i += 1) modules[8]![n - 1 - i] = bit(i);
  for (let i = 0; i <= 6; i += 1) modules[n - 1 - i]![8] = bit(14 - i);
}

function placeData(modules: Uint8Array[], isFunc: Uint8Array[], codewords: Uint8Array): void {
  const n = modules.length;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let col = n - 1; col >= 1; col -= 2) {
    if (col === 6) col -= 1; // skip vertical timing column
    for (let step = 0; step < n; step += 1) {
      const r = upward ? n - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = col - dc;
        if (isFunc[r]![c]) continue;
        let dark = 0;
        if (bitIdx < totalBits) {
          dark = (codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        modules[r]![c] = dark;
      }
    }
    upward = !upward;
  }
}

function penaltyScore(modules: Uint8Array[]): number {
  const n = modules.length;
  let score = 0;

  // Rule 1: runs of 5+ same color
  const scoreLine = (get: (i: number) => number) => {
    let run = 1;
    let prev = get(0);
    for (let i = 1; i < n; i += 1) {
      const cur = get(i);
      if (cur === prev) {
        run += 1;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        prev = cur;
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  };
  for (let i = 0; i < n; i += 1) {
    scoreLine((c) => modules[i]![c]!);
    scoreLine((r) => modules[r]![i]!);
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < n - 1; r += 1) {
    for (let c = 0; c < n - 1; c += 1) {
      const v = modules[r]![c]!;
      if (v === modules[r]![c + 1] && v === modules[r + 1]![c] && v === modules[r + 1]![c + 1]) {
        score += 3;
      }
    }
  }
  return score;
}

export interface QrMatrix {
  size: number;
  modules: boolean[][];
}

export function encodeQr(text: string): QrMatrix | null {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSIONS.find((v) => bytes.length <= v.maxBytes);
  if (!spec) return null;

  const codewords = buildCodewords(bytes, spec);
  const { modules: base, isFunc } = createBaseMatrix(spec);
  placeData(base, isFunc, codewords);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules: Uint8Array[] = base;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = base.map((row) => new Uint8Array(row));
    for (let r = 0; r < spec.size; r += 1) {
      for (let c = 0; c < spec.size; c += 1) {
        if (!isFunc[r]![c] && maskFn(mask, r, c)) {
          candidate[r]![c] = candidate[r]![c]! ^ 1;
        }
      }
    }
    applyFormatBits(candidate, mask);
    const sc = penaltyScore(candidate);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = mask;
      bestModules = candidate;
    }
  }
  void bestMask;

  return {
    size: spec.size,
    modules: bestModules.map((row) => Array.from(row, (v) => v === 1))
  };
}

export function qrToSvgPath(qr: QrMatrix, quietZone = 4): { viewBox: string; d: string } {
  const total = qr.size + quietZone * 2;
  const parts: string[] = [];
  for (let r = 0; r < qr.size; r += 1) {
    const row = qr.modules[r]!;
    for (let c = 0; c < qr.size; c += 1) {
      if (row[c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }
  return { viewBox: `0 0 ${total} ${total}`, d: parts.join('') };
}
