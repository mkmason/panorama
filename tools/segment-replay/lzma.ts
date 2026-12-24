/**
 * An LZMA decoder (the LZMA1 stream, after the reference decoder LzmaSpec.cpp), for Valve's compressed BSP lumps
 * (bspzip -repack -compress): "LZMA", the size unpacked, the size packed, the 5 property bytes, then the stream.
 */

const PROB_INIT = 1024;

class Range {
	private range = 0xffffffff;
	private code = 0;
	constructor(
		private readonly buf: Uint8Array,
		private pos: number
	) {
		if (buf[pos++] !== 0) throw new Error('LZMA: bad stream start');
		for (let i = 0; i < 4; i++) this.code = ((this.code << 8) | buf[pos++]!) >>> 0;
		this.pos = pos;
		if (this.code === this.range) throw new Error('LZMA: bad stream start');
	}
	private norm(): void {
		if (this.range < 0x1000000) {
			this.range = (this.range << 8) >>> 0;
			this.code = ((this.code << 8) | (this.buf[this.pos++] ?? 0)) >>> 0;
		}
	}
	direct(n: number): number {
		let res = 0;
		while (n-- > 0) {
			this.range >>>= 1;
			let t = 0;
			if (this.code >= this.range) {
				this.code = (this.code - this.range) >>> 0;
				t = 1;
			}
			this.norm();
			res = ((res << 1) | t) >>> 0;
		}
		return res;
	}
	bit(p: Uint16Array, i: number): number {
		const v = p[i]!;
		const bound = (this.range >>> 11) * v;
		let b: number;
		if (this.code < bound) {
			p[i] = v + ((2048 - v) >>> 5);
			this.range = bound >>> 0;
			b = 0;
		} else {
			p[i] = v - (v >>> 5);
			this.code = (this.code - bound) >>> 0;
			this.range = (this.range - bound) >>> 0;
			b = 1;
		}
		this.norm();
		return b;
	}
	tree(p: Uint16Array, base: number, bits: number): number {
		let m = 1;
		for (let i = 0; i < bits; i++) m = (m << 1) + this.bit(p, base + m);
		return m - (1 << bits);
	}
	reverse(p: Uint16Array, base: number, bits: number): number {
		let m = 1,
			sym = 0;
		for (let i = 0; i < bits; i++) {
			const b = this.bit(p, base + m);
			m = (m << 1) + b;
			sym |= b << i;
		}
		return sym;
	}
}

/** A length decoder's probabilities: choice, choice 2, low (16 × 8), mid (16 × 8), high (256). */
const lenProbs = () => new Uint16Array(2 + 16 * 8 * 2 + 256).fill(PROB_INIT);
function decodeLen(rc: Range, p: Uint16Array, posState: number): number {
	if (rc.bit(p, 0) === 0) return rc.tree(p, 2 + posState * 8, 3);
	if (rc.bit(p, 1) === 0) return 8 + rc.tree(p, 2 + 128 + posState * 8, 3);
	return 16 + rc.tree(p, 2 + 256, 8);
}

/** Decodes a raw LZMA stream (props: the 5 property bytes) to `size` bytes. */
export function lzmaDecode(props: Uint8Array, data: Uint8Array, size: number): Uint8Array {
	let d = props[0]!;
	if (d >= 9 * 5 * 5) throw new Error('LZMA: bad properties');
	const lc = d % 9;
	d = (d / 9) | 0;
	const lp = d % 5,
		pb = (d / 5) | 0;
	const out = new Uint8Array(size);
	const lit = new Uint16Array(0x300 << (lc + lp)).fill(PROB_INIT);
	const posSlot = new Uint16Array(4 << 6).fill(PROB_INIT);
	const posDec = new Uint16Array(1 + 128 - 14).fill(PROB_INIT);
	const align = new Uint16Array(1 << 4).fill(PROB_INIT);
	const isMatch = new Uint16Array(12 << 4).fill(PROB_INIT),
		isRep = new Uint16Array(12).fill(PROB_INIT);
	const isRepG0 = new Uint16Array(12).fill(PROB_INIT),
		isRepG1 = new Uint16Array(12).fill(PROB_INIT),
		isRepG2 = new Uint16Array(12).fill(PROB_INIT);
	const isRep0Long = new Uint16Array(12 << 4).fill(PROB_INIT);
	const len = lenProbs(),
		repLen = lenProbs();
	const rc = new Range(data, 0);
	let state = 0,
		rep0 = 0,
		rep1 = 0,
		rep2 = 0,
		rep3 = 0,
		n = 0;
	const pbMask = (1 << pb) - 1,
		lpMask = (1 << lp) - 1;
	while (n < size) {
		const posState = n & pbMask;
		if (rc.bit(isMatch, (state << 4) + posState) === 0) {
			const prev = n > 0 ? out[n - 1]! : 0;
			const base = 0x300 * (((n & lpMask) << lc) + (prev >>> (8 - lc)));
			let sym = 1;
			if (state >= 7) {
				let mb = out[n - rep0 - 1]!;
				do {
					const m = (mb >>> 7) & 1;
					mb <<= 1;
					const b = rc.bit(lit, base + ((1 + m) << 8) + sym);
					sym = (sym << 1) | b;
					if (m !== b) break;
				} while (sym < 0x100);
			}
			while (sym < 0x100) sym = (sym << 1) | rc.bit(lit, base + sym);
			out[n++] = sym - 0x100;
			state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
			continue;
		}
		let l: number;
		if (rc.bit(isRep, state) !== 0) {
			if (n === 0) throw new Error('LZMA: corrupt stream');
			if (rc.bit(isRepG0, state) === 0) {
				if (rc.bit(isRep0Long, (state << 4) + posState) === 0) {
					state = state < 7 ? 9 : 11;
					out[n] = out[n - rep0 - 1]!;
					n++;
					continue;
				}
			} else {
				let dist: number;
				if (rc.bit(isRepG1, state) === 0) dist = rep1;
				else {
					if (rc.bit(isRepG2, state) === 0) dist = rep2;
					else {
						dist = rep3;
						rep3 = rep2;
					}
					rep2 = rep1;
				}
				rep1 = rep0;
				rep0 = dist;
			}
			l = decodeLen(rc, repLen, posState);
			state = state < 7 ? 8 : 11;
		} else {
			rep3 = rep2;
			rep2 = rep1;
			rep1 = rep0;
			l = decodeLen(rc, len, posState);
			state = state < 7 ? 7 : 10;
			// the distance
			const slot = rc.tree(posSlot, (l < 3 ? l : 3) << 6, 6);
			if (slot < 4) rep0 = slot;
			else {
				const bits = (slot >>> 1) - 1;
				let dist = ((2 | (slot & 1)) << bits) >>> 0;
				if (slot < 14) dist += rc.reverse(posDec, dist - slot, bits);
				else {
					dist += rc.direct(bits - 4) * 16;
					dist += rc.reverse(align, 0, 4);
				}
				rep0 = dist >>> 0;
			}
			if (rep0 === 0xffffffff) break; // the end marker
		}
		l += 2;
		if (rep0 >= n) throw new Error('LZMA: distance past the start');
		for (; l > 0 && n < size; l--, n++) out[n] = out[n - rep0 - 1]!;
	}
	return out;
}

/** A BSP lump's bytes, unpacked when bspzip compressed it ("LZMA" first). */
export function bspLump(b: Uint8Array): Uint8Array {
	if (b.length < 17 || b[0] !== 0x4c || b[1] !== 0x5a || b[2] !== 0x4d || b[3] !== 0x41) return b;
	const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
	const size = dv.getUint32(4, true),
		packed = dv.getUint32(8, true);
	return lzmaDecode(b.subarray(12, 17), b.subarray(17, 17 + packed), size);
}

/**
 * Packs bytes as an LZMA stream any decoder reads, each byte on its own (no repeats looked for, so some larger than a real
 * packer's), in Valve's wrapper: what `bspLump` unpacks.
 */
export function lzmaWrap(b: Uint8Array): Uint8Array {
	const out: number[] = [];
	let low = 0,
		range = 0xffffffff,
		cache = 0,
		waiting = 1;
	const shift = () => {
		if (low < 0xff000000 || low > 0xffffffff) {
			const carry = low > 0xffffffff ? 1 : 0;
			for (; waiting > 0; waiting--) {
				out.push((cache + carry) & 0xff);
				cache = 0xff;
			}
			cache = Math.floor(low / 0x1000000) & 0xff;
		}
		waiting++;
		low = (low % 0x1000000) * 256;
	};
	const bit = (p: Uint16Array, i: number, v: number) => {
		const pr = p[i]!,
			bound = (range >>> 11) * pr;
		if (v === 0) {
			range = bound;
			p[i] = pr + ((2048 - pr) >>> 5);
		} else {
			low += bound;
			range -= bound;
			p[i] = pr - (pr >>> 5);
		}
		while (range < 0x1000000) {
			range = (range * 256) >>> 0;
			shift();
		}
	};
	// (lc 3, lp 0, pb 2: 0x5d)
	const isMatch = new Uint16Array(4).fill(PROB_INIT),
		lit = new Uint16Array(0x300 << 3).fill(PROB_INIT);
	for (let n = 0; n < b.length; n++) {
		bit(isMatch, n & 3, 0);
		const base = 0x300 * ((n ? b[n - 1]! : 0) >>> 5);
		for (let k = 7, sym = 1; k >= 0; k--) {
			const v = (b[n]! >>> k) & 1;
			bit(lit, base + sym, v);
			sym = (sym << 1) | v;
		}
	}
	for (let i = 0; i < 5; i++) shift();
	const r = new Uint8Array(17 + out.length),
		dv = new DataView(r.buffer);
	r.set([0x4c, 0x5a, 0x4d, 0x41]);
	dv.setUint32(4, b.length, true);
	dv.setUint32(8, out.length, true);
	r[12] = 0x5d;
	dv.setUint32(13, 1 << 17, true);
	r.set(out, 17);
	return r;
}
