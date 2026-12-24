import { bspLump, lzmaWrap } from './lzma';

/**
 * Momentum's replay file (.mtv), as far as writing one from another needs it (found out 2026-12-22 from bhop_aks' replays,
 * each part checked against the rest; the game's own source for it is not public).
 *
 * The file: a header (`HEAD`), the run's figures as JSON with a 0 at its end, then one block in Valve's LZMA wrapper:
 *   - the marks: a u16 count, each the tick (u32) and a kind: 3 the recording's start, 0 the timer's start, 2 a checkpoint
 *     (two bytes more: major, minor), 1 the finish
 *   - the classes: a number, a name, a count and the properties' names
 *   - every entity as it is by default (not read here; kept)
 *   - the index: for each snapshot its tick, and where it and that tick's frame begin (u32 each, counted from the next two)
 *   - the snapshots (their bytes' count first): everything there is at that tick, for going to a place in the replay
 *   - the frames (their bytes' count first): one a tick, each from a whole byte on, what has changed since
 *
 * A frame: 2 bits (the first: something more at its end, not read here; the second: a list of what comes into being comes first: how many, then right after it for each its slot,
 * class and serial number, 7 bits a byte); how many entities changed; for each its number, less the last one's and 1; for each
 * how many properties changed (6 bits), which (6 bits each) and their values, one after another; 5 bits for what follows (16:
 * sounds; others: 0 for nothing). Counts and numbers are the engine's short ones: 4 bits, 2 bits for how many more there are
 * (0, 4, 8 or 28), and those. The player is entity 0. A tick without a change is two bytes. What fills the last byte is
 * whatever was there. Other entities' values, sounds and the like have no length that is known here: such a frame ends where
 * the next one begins, and the count of ticks to the next index entry tells whether that was right.
 */
export interface MtvState {
	pos: readonly [number, number, number];
	vel: readonly [number, number, number];
	yaw: number;
	pitch: number;
	ground: boolean;
	ducked: boolean;
	buttons: number;
}

const HEAD = {
	stamp: 8,
	map: 16,
	sha: 80,
	mode: 121,
	dt: 123,
	steam: 127,
	name: 135,
	time: 169,
	ticks: 177,
	snaps: 181,
	classes: 189
};

/**
 * The player's properties that are read or written, in the order a frame has them, and how many bits each has. (wishVel:
 * since a version of the game late in 2026; older replays have none.)
 */
const PROPS: [string, number][] = [
	['m_vecOrigin', 64],
	['m_vecOrigin[2]', 32],
	['m_vecVelocity[0]', 32],
	['m_vecVelocity[2]', 32],
	['m_vecViewOffset[2]', 10],
	['m_vecVelocity[1]', 32],
	['m_fEffects', 15],
	['wishVel', 64],
	['m_angRotation', 39],
	['m_angEyeAngles[0]', 11],
	['m_angEyeAngles[1]', 11],
	['m_fFlags', 11],
	['m_ubEFNoInterpParity', 2],
	['m_vecMaxsPreScaled', 96],
	['m_iLandTick', 33],
	['m_iJumpTick', 33],
	['m_nPhysicalButtons', 32]
];
const WIDTH = new Map([
	...PROPS,
	...([
		['m_vecMinsPreScaled', 96],
		['m_flGroundPositionZ', 32],
		['m_afButtonDisabled', 32],
		['defragTimerEndTick', 33]
	] as [string, number][])
]);

const f32 = new DataView(new ArrayBuffer(8));
const floatBits = (x: number) => (f32.setFloat32(0, x), f32.getUint32(0));
const turn = (a: number, steps: number) => ((Math.round((a * steps) / 360) % steps) + steps) % steps;

export function getBits(b: Uint8Array, at: number, n: number): number {
	let v = 0;
	for (let got = 0; got < n; ) {
		const sh = (at + got) & 7,
			take = Math.min(8 - sh, n - got);
		v += (((b[(at + got) >> 3] ?? 0) >> sh) & ((1 << take) - 1)) * 2 ** got;
		got += take;
	}
	return v;
}
export function setBits(b: Uint8Array, at: number, n: number, v: number): void {
	for (let got = 0; got < n; ) {
		const sh = (at + got) & 7,
			take = Math.min(8 - sh, n - got),
			mask = ((1 << take) - 1) << sh;
		b[(at + got) >> 3] = (b[(at + got) >> 3]! & ~mask) | (Math.floor(v / 2 ** got) % (1 << take) << sh);
		got += take;
	}
}
class Bits {
	readonly b: number[] = [];
	private at = 0;
	put(v: number, n: number): void {
		while (this.b.length * 8 < this.at + n) this.b.push(0);
		setBits(this.b as unknown as Uint8Array, this.at, n, v);
		this.at += n;
	}
	whole(): void {
		this.at = this.b.length * 8;
	}
}

/** A property's value for a state, in parts of at most 32 bits: [value, bits]. */
function value(name: string, s: MtvState, jumps: number): [number, number][] {
	switch (name) {
		case 'm_vecOrigin':
			return [
				[floatBits(s.pos[0]), 32],
				[floatBits(s.pos[1]), 32]
			];
		case 'm_vecOrigin[2]':
			return [[floatBits(s.pos[2]), 32]];
		case 'm_vecVelocity[0]':
			return [[floatBits(s.vel[0]), 32]];
		case 'm_vecVelocity[1]':
			return [[floatBits(s.vel[1]), 32]];
		case 'm_vecVelocity[2]':
			return [[floatBits(s.vel[2]), 32]];
		case 'm_vecViewOffset[2]':
			return [[s.ducked ? 376 : 512, 10]];
		case 'm_fEffects':
			return [[8, 15]];
		// (which way the keys push: not known here)
		case 'wishVel':
			return [
				[0, 32],
				[0, 32]
			];
		case 'm_angRotation':
			return [
				[0, 13],
				[turn(s.yaw, 8192), 13],
				[0, 13]
			];
		case 'm_angEyeAngles[0]':
			return [[turn(s.pitch, 2048), 11]];
		case 'm_angEyeAngles[1]':
			return [[turn(s.yaw, 2048), 11]];
		case 'm_fFlags':
			return [[256 | (s.ground ? 1 : 0) | (s.ducked ? 6 : 0), 11]];
		case 'm_ubEFNoInterpParity':
			return [[jumps & 3, 2]];
		case 'm_vecMaxsPreScaled':
			return [
				[floatBits(16), 32],
				[floatBits(16), 32],
				[floatBits(s.ducked ? 45 : 62), 32]
			];
		case 'm_nPhysicalButtons':
			return [[s.buttons, 32]];
		default:
			throw new Error(name);
	}
}

export interface Mtv {
	file: Uint8Array;
	map: string;
	dt: number;
	time: number;
	json: Record<string, unknown>;
	jsonAt: number;
	raw: Uint8Array;
	marks: { tick: number; kind: number; more?: [number, number] }[];
	/** Where the classes, the index, the snapshots and the frames begin in `raw`. */
	classesAt: number;
	indexAt: number;
	snapsAt: number;
	framesAt: number;
	index: { tick: number; snap: number; frame: number }[];
	/** The player's properties' names. */
	names: string[];
}

export function readMtv(file: Uint8Array): Mtv {
	const text = (a: number, b: number) => String.fromCharCode(...file.subarray(a, b)).replace(/\0.*$/s, '');
	const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
	if (text(0, 4) !== 'MMTV') throw new Error('not a Momentum replay');
	let js = HEAD.classes;
	while (js < 400 && !(file[js] === 0x7b && file[js + 1] === 0x22)) js++;
	const lz = js + dv.getUint32(js - 4, true);
	if (file[lz] !== 0x4c || file[lz + 1] !== 0x5a) throw new Error('the frames are not where they should be');
	const raw = bspLump(file.subarray(lz)),
		r = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
	let p = 2;
	const marks = Array.from({ length: r.getUint16(0, true) }, () => {
		const m: Mtv['marks'][number] = { tick: r.getUint32(p, true), kind: raw[p + 4]! };
		p += 5;
		if (m.kind === 2) m.more = [raw[p++]!, raw[p++]!];
		return m;
	});
	const classesAt = p,
		names: string[] = [];
	const str = () => {
		const from = p;
		while (raw[p] && p - from < 80) p++;
		if (raw[p]) throw new Error('a class without a name');
		return String.fromCharCode(...raw.subarray(from, p++));
	};
	for (let i = 0; i < dv.getUint16(HEAD.classes, true); i++) {
		p++;
		const player = str() === 'CMomentumPlayer';
		for (let n = raw[p++]!; n > 0; n--) {
			const s = str();
			if (player) names.push(s);
		}
	}
	// the index: the place from which everything adds up to the block's end
	const n = dv.getUint32(HEAD.snaps, true);
	for (let o = p; o + 12 * n + 8 < raw.length; o++) {
		if (r.getUint32(o, true) || r.getUint32(o + 4, true) || r.getUint32(o + 8, true)) continue;
		const snaps = r.getUint32(o + 12 * n, true),
			f = o + 12 * n + 8 + snaps;
		if (f > raw.length || f + r.getUint32(f - 4, true) !== raw.length) continue;
		const index = Array.from({ length: n }, (_, i) => ({
			tick: r.getUint32(o + 12 * i, true),
			snap: r.getUint32(o + 12 * i + 4, true),
			frame: r.getUint32(o + 12 * i + 8, true)
		}));
		if (
			index.some(
				(e, i) =>
					i && !(e.tick > index[i - 1]!.tick && e.snap > index[i - 1]!.snap && e.frame > index[i - 1]!.frame)
			)
		)
			continue;
		return {
			file,
			map: text(HEAD.map, HEAD.sha),
			dt: dv.getFloat32(HEAD.dt, true),
			time: dv.getFloat64(HEAD.time, true),
			json: JSON.parse(text(js, lz)),
			jsonAt: js,
			raw,
			marks,
			classesAt,
			indexAt: o,
			snapsAt: o + 12 * n + 4,
			framesAt: f,
			index,
			names
		};
	}
	throw new Error('no index of snapshots found');
}

/** The file again with another block and, when given, other figures. */
export function packMtv(
	m: Mtv,
	raw: Uint8Array,
	to: {
		time?: number;
		ticks?: number;
		snaps?: number;
		json?: Record<string, unknown>;
		name?: string;
		stamp?: number;
		steam?: bigint;
	} = {}
): Uint8Array {
	const js = new TextEncoder().encode(`${JSON.stringify(to.json ?? m.json)}\0`);
	const oldJs = new DataView(m.file.buffer, m.file.byteOffset).getUint32(m.jsonAt - 4, true);
	const json = to.json ? js : m.file.subarray(m.jsonAt, m.jsonAt + oldJs),
		lz = lzmaWrap(raw);
	const out = new Uint8Array(m.jsonAt + json.length + lz.length),
		dv = new DataView(out.buffer);
	out.set(m.file.subarray(0, m.jsonAt));
	out.set(json, m.jsonAt);
	out.set(lz, m.jsonAt + json.length);
	dv.setUint32(m.jsonAt - 4, json.length, true);
	if (to.time !== undefined) dv.setFloat64(HEAD.time, to.time, true);
	if (to.ticks !== undefined) dv.setUint32(HEAD.ticks, to.ticks, true);
	if (to.snaps !== undefined) dv.setUint32(HEAD.snaps, to.snaps, true);
	if (to.stamp !== undefined) dv.setBigUint64(HEAD.stamp, BigInt(to.stamp), true);
	if (to.steam !== undefined) dv.setBigUint64(HEAD.steam, to.steam, true);
	if (to.name !== undefined)
		out.fill(0, HEAD.name, HEAD.name + 32).set(new TextEncoder().encode(to.name).subarray(0, 31), HEAD.name);
	return out;
}

/** One frame's player part: where each property's value is (bit), from the frame's first bit; undefined if it does not read. */
function playerPart(m: Mtv, raw: Uint8Array, at: number, per: number): Map<string, number> | undefined {
	const n = getBits(raw, at + 2, 12);
	if (getBits(raw, at, 2) || n < 1 || n > 12) return undefined;
	const k = getBits(raw, at + 14 + per * (n - 1), 6),
		ids = at + 20 + per * (n - 1);
	if (k < 1 || k > PROPS.length) return undefined;
	const out = new Map<string, number>();
	let v = ids + 6 * k,
		last = -1;
	for (let i = 0; i < k; i++) {
		const name = m.names[getBits(raw, ids + 6 * i, 6)] ?? '',
			rank = PROPS.findIndex(([x]) => x === name);
		if (rank <= last) return undefined;
		last = rank;
		out.set(name, v);
		v += WIDTH.get(name)!;
	}
	return out;
}
/** A short number as the engine writes it, and where it ends. */
function short(b: Uint8Array, at: number): [number, number] {
	const x = getBits(b, at, 6),
		more = [0, 4, 8, 28][x >> 4]!;
	return [(x & 15) + (more ? getBits(b, at + 6, more) * 16 : 0), at + 6 + more];
}
/**
 * How the frame at `q` (byte) begins: whether a list of what comes into being is there, its entities, the first one's properties
 * and where the values of those are whose widths are known; `least`: where it ends at the earliest; `tail`: what follows, where that is known; `end`: where the frame
 * ends, if nothing does. Undefined where no frame begins. `any`: also a frame with the first bit set (they are few, and to look for them
 * everywhere finds some that are none).
 */
function headAt(
	m: Mtv,
	q: number,
	any = false
):
	| {
			made: number;
			ids: number[];
			names: string[];
			has: Map<string, number>;
			least: number;
			tail?: number;
			end?: number;
	  }
	| undefined {
	const b = m.raw,
		kind = getBits(b, q * 8, 2);
	if (kind & 1 && !any) return undefined;
	let at = q * 8 + 2,
		made = 0,
		n: number;
	if (kind & 2) {
		[made, at] = short(b, at);
		if (!made || made > 250) return undefined;
		// (right after the count, which is at a whole byte only when it is under 16)
		for (let k = 0; k < 3 * made; k++) {
			let long = 0;
			while (getBits(b, at, 8) & 128) {
				if (++long > 3) return undefined;
				at += 8;
			}
			at += 8;
		}
	}
	[n, at] = short(b, at);
	if (n > 250) return undefined;
	const ids: number[] = [];
	for (let k = 0; k < n; k++) {
		let d: number;
		[d, at] = short(b, at);
		// (they stand for themselves, in no order. The same one twice: these are the last bytes of the frame before)
		if (d > 2047 || ids.includes(d)) return undefined;
		ids.push(d);
	}
	const has = new Map<string, number>(),
		names: string[] = [];
	let known = true;
	if (n) {
		// (a short number too: from 16 on it takes 10 bits)
		let k: number;
		[k, at] = short(b, at);
		if (!k || k > m.names.length) return undefined;
		for (let i = 0; i < k; i++) names.push(m.names[getBits(b, at + 6 * i, 6)] ?? '');
		if (ids[0] === 0 && (names.includes('') || new Set(names).size !== k)) return undefined;
		at += 6 * k;
		for (const x of names) {
			if (!(known = WIDTH.has(x))) break;
			has.set(x, at);
			at += WIDTH.get(x)!;
		}
	}
	const tail = known && n < 2 && !(kind & 1) ? getBits(b, at, 5) : undefined;
	// (the other entities can take next to nothing: two of them 8 bits, in a replay of bhop_kairos)
	return {
		made,
		ids,
		names,
		has,
		least: (at + 12) >> 3,
		tail,
		end: tail === 0 ? (at + 12) >> 3 : undefined
	};
}
/** A frame with more in it than the player and sounds: from `at` to `end` (bytes), leading up to `tick`. */
export interface MtvEvent {
	tick: number;
	at: number;
	end: number;
	has: Map<string, number>;
}
const real = (m: Mtv, q: number) => (f32.setUint32(0, getBits(m.raw, q, 32)), f32.getFloat32(0));
/**
 * All frames, read on from each index entry to the next: those with more in them than the player and sounds (the timer, zones that
 * come and go), and the player's values as they stand at each index entry: where in the block each was last given. What is before
 * the recording's start (`first`) is not told of. `right`: how many of the stretches between two entries come out at their ticks.
 * `lately`: at each entry where the last few places before it are. `each`: told of every frame, also of those before the
 * start: the values it gives, whether it gives others that are not known here (what comes after those is not read), and whether its
 * stretch came out right; with it a stretch that does not is no error.
 */
export function walkMtv(
	m: Mtv,
	each?: (has: ReadonlyMap<string, number>, cut: boolean, right: boolean) => void
): { events: MtvEvent[]; stand: Map<string, number>[]; lately: number[][]; right: number } {
	const events: MtvEvent[] = [],
		stand: Map<string, number>[] = [],
		lately: number[][] = [],
		first = m.marks.find((x) => x.kind === 3)?.tick ?? 0;
	let now = new Map<string, number>(),
		late: number[] = [],
		right = 0;
	/** From one entry to the next; undefined where the frames are not as many as the ticks. `strict`: how sure a frame's beginning must be. */
	const read = (i: number, strict: number, follow = false) => {
		const next = m.index[i + 1]!,
			to = m.framesAt + next.frame,
			has = new Map(now),
			found: MtvEvent[] = [],
			places = [...late],
			all: [Map<string, number>, boolean][] = [];
		let near: number[] | undefined,
			tick = m.index[i]!.tick,
			ok = true;
		const place = (h: ReadonlyMap<string, number>) => {
			const xy = h.get('m_vecOrigin');
			return xy === undefined ? undefined : [real(m, xy), real(m, xy + 32)];
		};
		near = place(has);
		// `follow`: a frame ends where one of the player's begins whose place goes on from the last by their speed, or by the
		// step before. (Else where two whole ones of the player's come one after the other: they were sent somewhere)
		let step = [0, 0];
		const whole = (r: number) => {
			const h = headAt(m, r);
			return h &&
				h.ids.length === 1 &&
				h.ids[0] === 0 &&
				h.names.length >= 6 &&
				h.has.has('m_vecOrigin') &&
				h.tail !== undefined
				? h
				: undefined;
		};
		const goesOn = (r: number): boolean => {
			const h = headAt(m, r, true),
				p = h && h.ids[0] === 0 && h.names.length >= 2 ? place(h.has) : undefined;
			if (!p || !p.every((v) => Number.isFinite(v)) || h!.least > to) return false;
			if (near) {
				const go = p.map((v, j) => v - near![j]!),
					vel = ['m_vecVelocity[0]', 'm_vecVelocity[1]'].map((x) =>
						has.has(x) ? real(m, has.get(x)!) * m.dt : 0
					);
				for (const by of [vel, step]) {
					if (Math.hypot(go[0]! - by[0]!, go[1]! - by[1]!) < 0.6 + 0.15 * Math.hypot(...by)) return true;
				}
			}
			const a = whole(r);
			return !!a && (a.end === undefined || a.end === to || !!whole(a.end));
		};
		const begins = (r: number, k = 0): boolean => {
			const h = headAt(m, r);
			if (!h || h.ids[0] !== 0 || h.names.length < 2 || (h.end !== undefined && h.end > to)) return false;
			const p = place(h.has);
			if (
				p &&
				!p.every((v, j) => Number.isFinite(v) && Math.abs(v) < 32768 && (!near || Math.abs(v - near[j]!) < 250))
			)
				return false;
			if (h.end === undefined)
				return !!p && h.names.length >= 3 && (!strict || (h.made === 0 && h.names.length >= 5));
			if (h.end === to) return true;
			// (without its place: more of them after it)
			if (!p || strict) return k > 2 || begins(h.end, k + 1) || (!!p && !!headAt(m, h.end));
			return !!headAt(m, h.end);
		};
		for (let q = m.framesAt + m.index[i]!.frame; q < to; ) {
			const h = headAt(m, q, follow);
			tick++;
			let end = h?.end;
			const here = h && place(h.has);
			if (here && near) step = here.map((v, j) => v - near![j]!);
			near = here ?? near;
			for (const [x, v] of h?.has ?? []) has.set(x, v);
			if (end === undefined || end > to)
				for (end = h ? h.least : q + 2; end < to && !(follow ? goesOn(end) : begins(end)); ) end++;
			if (!h) ok = false;
			if (h?.has.has('m_vecOrigin')) places.push(h.has.get('m_vecOrigin')!);
			if (each)
				all.push([
					h?.has ?? new Map(),
					!h || (h.ids[0] === 0 && h.names.some((x) => !h.has.has(x) && x !== 'm_dropTeleportState'))
				]);
			if (!h || h.made || h.ids.length > 1 || (h.tail !== 0 && h.tail !== 16))
				found.push({ tick, at: q, end, has: h?.has ?? new Map() });
			q = end;
		}
		return { has, found, all, places: places.slice(-4), ok: ok && tick === next.tick, off: tick - next.tick };
	};
	for (let i = 0; i < m.index.length; i++) {
		stand.push(new Map(now));
		lately.push(late);
		if (i + 1 === m.index.length) break;
		let r = read(i, 0, true);
		if (!r.ok) {
			const s = [0, 1].map((x) => read(i, x)).find((x) => x.ok);
			if (s) r = s;
		}
		[now, late] = [r.has, r.places];
		if (r.ok) right++;
		if (each) r.all.forEach(([has, cut]) => each(has, cut, r.ok));
		if (m.index[i + 1]!.tick <= first) continue;
		if (!r.ok && !each)
			throw new Error(
				`the frames from tick ${m.index[i]!.tick} to ${m.index[i + 1]!.tick} do not read (${r.off} too many)`
			);
		events.push(...r.found);
	}
	return { events, stand, lately, right };
}
/** Where the same bits are again, between two places; -1 for nowhere. */
function findBits(b: Uint8Array, at: number, n: number, from: number, to: number): number {
	const a = getBits(b, at, 32),
		z = n > 32 ? getBits(b, at + 32, n - 32) : 0;
	for (let q = from; q + n <= to; q++)
		if (getBits(b, q, 32) === a && (n <= 32 || getBits(b, q + 32, n - 32) === z)) return q;
	return -1;
}

const put = (b: Uint8Array, at: number, parts: [number, number][]) => {
	for (const [v, n] of parts) {
		setBits(b, at, n, v);
		at += n;
	}
};

/**
 * Where the player's place is in each snapshot (bits from its first): the place that the frames before gave; -1 for not found.
 * (At the first it often is not: the player is not there yet, or somewhere else. Nothing is guessed: writing over other bits breaks it.)
 */
function placesIn(m: Mtv, stand: readonly Map<string, number>[], lately: readonly number[][]): number[] {
	return m.index.map((e, i) => {
		const xy = stand[i]!.get('m_vecOrigin'),
			z = stand[i]!.get('m_vecOrigin[2]');
		const a = (m.snapsAt + e.snap) * 8,
			b = (m.snapsAt + (m.index[i + 1]?.snap ?? m.framesAt - 4 - m.snapsAt)) * 8;
		// (some files have a frame more before the recording's start: the snapshot is of the one before)
		for (const p of [...(xy === undefined ? [] : [xy]), ...[...lately[i]!].reverse()]) {
			const q = findBits(m.raw, p, 64, a, b);
			if (q >= 0) return q - a;
		}
		// (put somewhere else straight above or below: only the height was given)
		const h = z === undefined ? -1 : findBits(m.raw, z, 32, a + 64, b);
		if (h >= 0 && [64, 32].every((o) => Math.abs(real(m, h - o)) > 1e-3 && Math.abs(real(m, h - o)) < 32768))
			return h - 64 - a;
		// (put somewhere else in that very tick: by the frame after it, where one place only is within a tick's way of it)
		const next = headAt(m, m.framesAt + e.frame)?.has,
			xy2 = next?.get('m_vecOrigin'),
			z2 = next?.get('m_vecOrigin[2]'),
			at: number[] = [];
		if (xy2 === undefined) return -1;
		const to = [real(m, xy2), real(m, xy2 + 32), ...(z2 === undefined ? [] : [real(m, z2)])];
		for (let p = a; p + 96 <= b; p++)
			if (to.every((v, k) => Math.abs(real(m, p + 32 * k) - v) < 30)) at.push(p - a);
		return at.length === 1 && to.every((v) => Math.abs(v) > 100) ? at[0]! : -1;
	});
}
/** The template's ticks laid over a run's: `anchors` where they are given, the others in between by their share, in order and no two at one. */
export function layOver(
	items: readonly number[],
	anchors: readonly (readonly [number, number])[]
): Map<number, number> {
	const to = new Map<number, number>(anchors),
		all = [...new Set(items)].sort((x, y) => x - y);
	for (let a = 1; a < anchors.length; a++) {
		const [A, A2] = anchors[a - 1]!,
			[B, B2] = anchors[a]!;
		const inner = all.filter((t) => t > A && t < B),
			at = inner.map((t) => A2 + Math.round(((t - A) * (B2 - A2)) / (B - A)));
		if (inner.length >= B2 - A2)
			throw new Error(`no room for the template's ticks ${A} to ${B} in the run's ${A2} to ${B2}`);
		for (let i = 0; i < at.length; i++) at[i] = Math.max(at[i]!, (at[i - 1] ?? A2) + 1);
		for (let i = at.length - 1; i >= 0; i--) at[i] = Math.min(at[i]!, (at[i + 1] ?? B2) - 1);
		inner.forEach((t, i) => to.set(t, at[i]!));
	}
	return to;
}

/**
 * A replay of a run of one's own, on a real one of the same map as the template. Every frame of the player's is written
 * anew; those with more in them (the timer, zones that come and go) are the template's, all of them and in its order, with
 * the player's values changed: the game crashes when a frame tells of something whose coming into being was left out. The
 * index and its snapshots are the template's too. Sounds are left out. `run`: a state a tick, the first standing at the start.
 * `zones`: how many of the track's zones after the start the run has passed at each state, `inside`: whether it still is in the last
 * of them; its stages and checkpoints are at those ticks, and a stage's own time from where it is left. Without them they are
 * where the template's are by their share of its time, and a template with stages is refused. `steam`: whose Steam ID it
 * carries; without one the template's stays, so a template of somebody else's needs one.
 */
export function writeRun(
	m: Mtv,
	run: readonly MtvState[],
	name: string,
	stamp: number,
	steam?: bigint,
	zones?: readonly number[],
	inside?: readonly boolean[]
): Uint8Array {
	if (run.length < 10) throw new Error('no run');
	const missing = PROPS.filter(([x]) => x !== 'wishVel' && !m.names.includes(x));
	if (missing.length)
		throw new Error(`a replay of another version of the game: no ${missing.map((x) => x[0]).join(', ')}`);
	const from = m.marks.find((x) => x.kind === 0)?.tick,
		first = m.marks.find((x) => x.kind === 3)?.tick,
		last = m.marks.at(-1)!.tick;
	const entry = (tick?: number) => m.index.findIndex((e) => e.tick === tick);
	const iStart = entry(from),
		iFirst = entry(first),
		iEnd = m.index.length - 1;
	if (from === undefined || first === undefined || iStart < 1 || iFirst < 1 || iEnd <= iStart || entry(last) !== iEnd)
		throw new Error('the template has no whole run');
	const end = from + run.length - 1,
		time = (run.length - 1) * m.dt;
	// (state at a tick: standing at the start until the timer's)
	const at = (tick: number) => run[Math.max(0, Math.min(run.length - 1, tick - from))]!;
	const id = (x: string) => m.names.indexOf(x);

	// the stages and checkpoints passed: the template's, at this run's ticks; and where the stages' starts are left
	const mids = m.marks.filter((x) => x.kind === 2);
	if (!zones && mids.some((x) => x.more![0]! > 1))
		throw new Error('the template has stages: when the run passed each is needed (the column zones of its file)');
	// (of a time before the map had any: it is written without, as it is)
	if (!mids.length) zones = undefined;
	if (zones && Math.max(...zones) !== mids.length + 1)
		throw new Error(`the run passes ${Math.max(...zones)} zones, the template ${mids.length + 1}`);
	const anchors: [number, number][] = [
		[0, 0],
		[first, first],
		[from, from]
	];
	const passes = mids.map((x, k) => {
		const i = entry(x.tick),
			r = zones
				? zones.findIndex((n) => n > k)
				: Math.round(((x.tick - from) * (run.length - 1)) / (last - from));
		if (i < 0 || r < 1)
			throw new Error(
				`stage or checkpoint ${x.more!.join('.')} of the template: ${i < 0 ? 'no snapshot of it' : 'not passed by the run'}`
			);
		anchors.push([x.tick, from + r]);
		const next = m.index[i + 1]!.tick,
			left = inside ? inside.findIndex((y, j) => j > r && !y) : -1;
		if (x.more![0]! > 1 && next < Math.min(x.tick + 500, mids[k + 1]?.tick ?? last) && left > 0)
			anchors.push([next, from + left]);
		return { tick: from + r, old: x.tick, more: x.more!, i };
	});
	anchors.push([last, end]);
	if (anchors.some(([a, b], k) => k && (a <= anchors[k - 1]![0] || b <= anchors[k - 1]![1])))
		throw new Error('two zones passed at once');

	// the template's frames with more than the player in them; each mark's is there, or a tick or two before
	const { events: kept, stand, lately } = walkMtv(m);
	for (const x of [from, ...mids.map((y) => y.tick), last]) {
		if (!kept.some((e) => e.tick <= x && e.tick > x - 4))
			throw new Error(`nothing but the player changes at the template's mark at tick ${x}`);
	}
	// (an index entry whose snapshot does not read is left out: only the marks' and the first are needed)
	const places = placesIn(m, stand, lately),
		marked = new Set(anchors.map((x) => x[0]));
	const entries = m.index
		.map((e, i) => ({ e, i, xy: places[i]! }))
		.filter(({ e, i, xy }) => {
			if (i < iFirst) return false;
			if (xy < 0 && marked.has(e.tick))
				throw new Error(`the player's place in the snapshot at tick ${e.tick} is not found`);
			return xy >= 0;
		});
	// (the file begins with the snapshot of the recording's start: in the template's own first one the player may not be there
	// yet, and what comes into being before the start is in this one already)
	entries.unshift({ e: { ...entries[0]!.e, tick: 0 }, i: entries[0]!.i, xy: entries[0]!.xy });
	const to = layOver([...entries.map(({ e }) => e.tick), ...kept.map((e) => e.tick)], anchors);
	// (one that does not give the player's place cannot be the tick a teleport of the run's puts them elsewhere: a tick later)
	const sentAt = (i: number) =>
		i > 0 &&
		Math.hypot(...at(i).pos.map((x, k) => x - at(i - 1).pos[k]!)) >
			48 + 8 * m.dt * Math.max(Math.hypot(...at(i).vel), Math.hypot(...at(i - 1).vel));
	const taken = new Set(to.values());
	for (const e of kept) {
		const t = to.get(e.tick)!;
		if (!e.has.has('m_vecOrigin') && sentAt(t) && !taken.has(t + 1) && !m.index.some((x) => x.tick === e.tick)) {
			to.set(e.tick, t + 1);
			taken.add(t + 1);
		}
	}
	const events = new Map(kept.map((e) => [to.get(e.tick)! - 1, e])),
		after = new Set(kept.map((e) => to.get(e.tick)!));

	// a time in the template, of whole ticks from one of its marks to another, or within two of that: what it is in this run
	const turns = anchors.slice(2);
	const newTime = (x: number): number | undefined => {
		if (x === m.time) return time;
		const n = Math.round(x / m.dt);
		if (n < 8 || Math.abs(x - n * m.dt) > 1e-9) return undefined;
		let best: number | undefined,
			off = 3;
		for (let a = 0; a < turns.length; a++)
			for (let b = a + 1; b < turns.length; b++) {
				const late = n - (turns[b]![0] - turns[a]![0]);
				if (Math.abs(late) < off) [best, off] = [(turns[b]![1] - turns[a]![1] + late) * m.dt, Math.abs(late)];
			}
		return best;
	};
	const seconds = (b: Uint8Array) => {
		// (the run's time and its stages', doubles of whole ticks, wherever they are in there)
		for (let q = 0; q + 64 <= b.length * 8; q++) {
			const hi = getBits(b, q + 32, 32);
			if (hi < 0x3f800000 || hi > 0x40d00000) continue;
			f32.setUint32(0, hi);
			f32.setUint32(4, getBits(b, q, 32));
			const t = newTime(f32.getFloat64(0));
			if (t === undefined) continue;
			f32.setFloat64(0, t);
			put(b, q, [
				[f32.getUint32(4), 32],
				[f32.getUint32(0), 32]
			]);
			q += 63;
		}
		return b;
	};
	// the frames
	const frames: number[] = [],
		frameOf = new Map<number, number>(),
		snapAt = entries.map(({ e }) => to.get(e.tick)!),
		index = new Set(snapAt);
	let jumps = 0;
	for (let i = 0; i < end; i++) {
		if (index.has(i)) frameOf.set(i, frames.length);
		const own = events.get(i);
		if (own) {
			// (the template's. The player's own values only are changed: in it, and where a sound of its is, the same place once more)
			const s = at(i + 1),
				b = m.raw.slice(own.at, own.end);
			const xy = (own.has.get('m_vecOrigin') ?? NaN) - own.at * 8,
				z = own.has.get('m_vecOrigin[2]');
			for (let q; !Number.isNaN(xy) && (q = findBits(b, xy, 64, xy + 64, b.length * 8)) >= 0; ) {
				if (z !== undefined && getBits(b, q + 64, 32) === getBits(m.raw, z, 32))
					put(b, q + 64, value('m_vecOrigin[2]', s, 0));
				put(b, q, value('m_vecOrigin', s, 0));
				if (getBits(b, q, 32) === getBits(b, xy, 32) && getBits(b, q + 32, 32) === getBits(b, xy + 32, 32))
					break;
			}
			for (const [x, q] of own.has)
				if (PROPS.some(([y]) => y === x) && !/Tick$|Effects$|Parity$/.test(x))
					put(b, q - own.at * 8, value(x, s, jumps));
			if (to.get(own.tick)! > from) seconds(b);
			for (const x of b) frames.push(x);
			continue;
		}
		const s = at(i + 1),
			was = at(i),
			whole = index.has(i) || after.has(i) || i === 0;
		const sent =
			Math.hypot(...s.pos.map((x, k) => x - was.pos[k]!)) >
			48 + 8 * m.dt * Math.max(Math.hypot(...s.vel), Math.hypot(...was.vel));
		if (sent) jumps++;
		const list = PROPS.filter(([x]) => {
			if (/Tick$/.test(x) || !m.names.includes(x)) return false;
			if (x === 'wishVel') return whole;
			if (x === 'm_fEffects' || x === 'm_ubEFNoInterpParity') return sent;
			if (x === 'm_vecViewOffset[2]' || x === 'm_vecMaxsPreScaled') return whole || s.ducked !== was.ducked;
			return x !== 'm_nPhysicalButtons' || whole || s.buttons !== was.buttons;
		});
		const w = new Bits();
		w.put(0, 2);
		w.put(1, 12);
		w.put(list.length, 6);
		for (const [x] of list) w.put(id(x), 6);
		for (const [x] of list) for (const [v, n] of value(x, s, jumps)) w.put(v, n);
		w.put(0, 5);
		for (const x of w.b) frames.push(x);
	}
	frameOf.set(end, frames.length);

	// the snapshots: the template's, the player's values in them changed
	const snaps: number[] = [],
		snapOf: number[] = [];
	entries.forEach(({ e, i, xy }, n) => {
		const a = m.snapsAt + e.snap,
			b = m.raw.slice(a, m.snapsAt + (m.index[i + 1]?.snap ?? m.framesAt - 4 - m.snapsAt)),
			s = at(snapAt[n]!),
			has = stand[i]!;
		// (the place, and the speeds along x and up right after it; the speed along y, then the angles, a little on)
		const y = has.get('m_vecVelocity[1]'),
			vy = y === undefined ? -1 : findBits(m.raw, y, 32, a * 8 + xy + 160, a * 8 + xy + 320) - a * 8;
		put(b, xy, [
			...value('m_vecOrigin', s, 0),
			...value('m_vecOrigin[2]', s, 0),
			...value('m_vecVelocity[0]', s, 0),
			...value('m_vecVelocity[2]', s, 0)
		]);
		if (vy > 0) put(b, vy, value('m_vecVelocity[1]', s, 0));
		snapOf.push(snaps.length);
		for (const x of e.tick > from ? seconds(b) : b) snaps.push(x);
	});

	// all of it together
	const u32 = (v: number) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
	const marks = [[first, 3], [from, 0], ...passes.map((p) => [p.tick, 2, ...p.more]), [end, 1]];
	const raw = Uint8Array.from(
		[
			marks.length,
			0,
			...marks.flatMap(([t, ...k]) => [...u32(t!), ...k]),
			...m.raw.subarray(m.classesAt, m.indexAt),
			...snapAt.flatMap((t, i) => [...u32(t), ...u32(snapOf[i]!), ...u32(frameOf.get(t)!)]),
			...u32(snaps.length),
			...snaps,
			...u32(frames.length)
		].concat(frames)
	);

	// the figures, of each stage and checkpoint
	type Stats = Record<string, number>;
	type Sub = { stats: Stats; timeReached?: number; velocityWhenReached?: number[] };
	const json = structuredClone(m.json) as {
		segments: { subsegments: Sub[]; segmentStats: Stats; effectiveStartVelocity?: number[] }[];
		trackStats: Stats;
	};
	const figures = (st: Stats, a: number, b: number) => {
		const part = run.slice(Math.max(0, a - from), b - from + 1),
			most = (f: (s: MtvState) => number) => part.reduce((x, y) => Math.max(x, f(y)), 0),
			side = (s: MtvState) => s.buttons & 0x600;
		Object.assign(st, {
			maxOverallSpeed: most((x) => Math.hypot(...x.vel)),
			maxHorizontalSpeed: most((x) => Math.hypot(x.vel[0], x.vel[1])),
			jumps: part.filter((x, k) => k > 0 && part[k - 1]!.ground && !x.ground && x.vel[2] > 100).length,
			strafes: part.filter((x, k) => k > 0 && side(x) && side(x) !== side(part[k - 1]!)).length
		});
	};
	const from1 = [{ tick: from, old: from, more: [1, 1] }, ...passes];
	json.segments.forEach((seg, a) => {
		const own = from1.filter((p) => p.more[0] === a + 1),
			next = from1.find((p) => p.more[0]! > a + 1)?.tick ?? end;
		if (own.length !== seg.subsegments.length)
			throw new Error(`stage ${a + 1} of the template: ${seg.subsegments.length} parts, ${own.length} passed`);
		seg.subsegments.forEach((sub, b) => {
			const p = own[b]!;
			figures(sub.stats, p.tick, own[b + 1]?.tick ?? next);
			if (p.tick === from) return;
			// (counted from the start, or a tick after, as the template's)
			const late = Math.round((sub.timeReached ?? 0) / m.dt) - (p.old - from);
			sub.timeReached = (p.tick - from + late) * m.dt;
			if (sub.velocityWhenReached?.some((x) => x)) sub.velocityWhenReached = [...at(p.tick).vel];
		});
		figures(seg.segmentStats, own[0]!.tick, next);
		seg.effectiveStartVelocity = [...at(own[0]!.tick).vel];
	});
	figures(json.trackStats, from, end);
	const out = packMtv(m, raw, {
		time,
		ticks: end + 1,
		snaps: snapAt.length,
		json: json as unknown as Record<string, unknown>,
		name,
		stamp,
		steam
	});
	// read back: the game stops at a frame that does not follow on the one before, so all the template's must be there, at their ticks
	const back = walkMtv(readMtv(out)).events;
	const wrong = kept.findIndex(
		(e, i) => back[i]?.tick !== to.get(e.tick) || back[i]!.end - back[i]!.at !== e.end - e.at
	);
	if (wrong >= 0 || back.length !== kept.length)
		throw new Error(
			`what was written does not read back: ${back.length} of the template's ${kept.length} frames${wrong >= 0 ? `, wrong from its tick ${kept[wrong]!.tick}` : ''}`
		);
	return out;
}

/** The same replay with a stretch of it lifted: a small change, to see that places are written right. */
export function liftRun(m: Mtv, by: number): Uint8Array {
	const raw = m.raw.slice();
	// every height the frames give, found by reading them on from each index entry's
	let q = m.framesAt,
		n = 0;
	const per = [7, 8, 9, 10, 11, 12, 13, 14, 15].map((w) => ({ w, k: count(m, w) })).sort((a, b) => b.k - a.k)[0]!.w;
	while (q < raw.length - 8) {
		const has = playerPart(m, m.raw, q * 8, per),
			z = has?.get('m_vecOrigin[2]'),
			xy = has?.get('m_vecOrigin');
		if (z === undefined || xy === undefined || !plain(m.raw, xy) || !plain(m.raw, z)) {
			q++;
			continue;
		}
		f32.setUint32(0, getBits(m.raw, z, 32));
		setBits(raw, z, 32, floatBits(f32.getFloat32(0) + by));
		n++;
		const [last, v] = [...has!].at(-1)!;
		q = (v + WIDTH.get(last)! + 7) >> 3;
	}
	if (n < 100) throw new Error('the template does not read');
	return packMtv(m, raw, { name: `lifted ${by}`, stamp: Date.now() });
}
const plain = (b: Uint8Array, at: number) => (
	f32.setUint32(0, getBits(b, at, 32)), Math.abs(f32.getFloat32(0)) < 32768 && Math.abs(f32.getFloat32(0)) > 1e-4
);
function count(m: Mtv, per: number): number {
	let k = 0;
	for (let q = m.framesAt; q < Math.min(m.raw.length - 8, m.framesAt + 30000); q++) {
		const xy = playerPart(m, m.raw, q * 8, per)?.get('m_vecOrigin');
		if (xy !== undefined && plain(m.raw, xy) && plain(m.raw, xy + 32)) k++;
	}
	return k;
}
