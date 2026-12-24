import { describe, it } from 'node:test';
import { expect } from './expect';
import { getBits, layOver, packMtv, readMtv, setBits, walkMtv, writeRun, type MtvState } from './mtv';
import { bspLump, lzmaWrap } from './lzma';

const u32 = (v: number) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
const PROPS: [string, number][] = [
	['m_vecOrigin', 64],
	['m_vecOrigin[2]', 32],
	['m_vecVelocity[0]', 32],
	['m_vecVelocity[2]', 32],
	['m_vecViewOffset[2]', 10],
	['m_vecVelocity[1]', 32],
	['m_fEffects', 15],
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
const float = (x: number) => {
	const d = new DataView(new ArrayBuffer(4));
	d.setFloat32(0, x);
	return d.getUint32(0);
};

/** A small replay made up as the game's are: a player who goes along x, the timer started at tick 20. */
function replay(staged = false): Uint8Array {
	// (staged: the second stage from tick 40, its start left at 44; a zone, number 80, comes into being between at 30)
	const ticks = 60,
		marks: number[][] = staged
			? [
					[10, 3],
					[20, 0],
					[40, 2, 2, 1],
					[ticks, 1]
				]
			: [
					[10, 3],
					[20, 0],
					[ticks, 1]
				],
		snapAt = staged ? [0, 10, 20, 40, 44, ticks] : [0, 10, 20, 40, ticks];
	const x = (t: number) => 100.5 + 3 * t;
	const part = (b: number[], at: number, t: number) => {
		setBits(b as never, at, 32, float(x(t)));
		setBits(b as never, at + 32, 32, float(7.25));
		setBits(b as never, at + 64, 32, float(64.5));
	};
	const frames: number[] = [],
		snaps: number[] = [],
		index: number[] = [];
	for (let t = 0; t <= ticks; t++) {
		if (snapAt.includes(t)) {
			index.push(...u32(t), ...u32(snaps.length), ...u32(frames.length));
			const s = new Array<number>(48).fill(0xa5);
			part(s, 35, t);
			snaps.push(...s);
		}
		if (t === ticks) break;
		// (one entity, two properties: 2 + 12 + 6 + 12 + 96 + 5 bits)
		const f = new Array<number>(17).fill(0);
		setBits(f as never, 2, 12, 1);
		setBits(f as never, 14, 6, 2);
		setBits(f as never, 26, 6, 1);
		part(f, 32, t + 1);
		// (a sound comes with it, at the player's place: it reads as a frame of its own)
		if (t === 24) {
			const g = new Array<number>(17).fill(0);
			setBits(g as never, 2, 12, 1);
			setBits(g as never, 14, 6, 1);
			part(g, 26, t + 1);
			// (and the frame says that sounds follow)
			setBits(f as never, 128, 5, 16);
			f.push(...g);
		}
		if ((staged ? [20, 30, 40, 44, ticks] : [20, ticks]).includes(t + 1)) {
			// (the timer's start; the zone and the timer with it; at the mark the stage's time, at the end the run's)
			const g = new Array<number>(48).fill(0xee);
			setBits(g as never, 0, 2, 0);
			setBits(g as never, 2, 12, 3);
			setBits(g as never, 14, 10, 80);
			setBits(g as never, 24, 10, 144);
			setBits(g as never, 34, 6, 2);
			setBits(g as never, 40, 6, 0);
			setBits(g as never, 46, 6, 1);
			part(g, 52, t + 1);
			const d = new DataView(new ArrayBuffer(8));
			d.setFloat64(0, (t + 1 === 40 ? 20 : t + 1 === ticks ? 16 : 0) * Math.fround(0.01));
			setBits(g as never, 200, 32, d.getUint32(4));
			setBits(g as never, 232, 32, d.getUint32(0));
			frames.push(...g);
			continue;
		}
		frames.push(...f);
	}
	const classes = [
		0,
		...Buffer.from('CMomentumPlayer\0'),
		PROPS.length,
		...PROPS.flatMap(([n]) => [...Buffer.from(`${n}\0`)])
	];
	const raw = Uint8Array.from([
		marks.length,
		0,
		...marks.flatMap(([t, ...k]) => [...u32(t!), ...k]),
		...classes,
		1,
		2,
		3,
		...index,
		...u32(snaps.length),
		...snaps,
		...u32(frames.length),
		...frames
	]);
	const stats = { maxOverallSpeed: 1, maxHorizontalSpeed: 1, jumps: 0 };
	const js = Buffer.from(
			`${JSON.stringify({ segments: Array.from({ length: staged ? 2 : 1 }, (_, i) => ({ subsegments: [{ stats, ...(i ? { timeReached: 20 * Math.fround(0.01) } : {}) }], segmentStats: stats })), trackStats: stats })}\0`
		),
		lz = lzmaWrap(raw);
	const head = Buffer.alloc(198);
	head.write('MMTV');
	head.write('bhop_test', 16);
	head.writeFloatLE(0.01, 123);
	head.writeDoubleLE(0.4, 169);
	head.writeUInt32LE(ticks + 1, 177);
	head.writeUInt32LE(snapAt.length, 181);
	head.writeUInt16LE(1, 189);
	head.writeUInt32LE(js.length, 194);
	return Uint8Array.from(Buffer.concat([head, js, lz]));
}

describe('replay files', () => {
	it('packs bytes so that they unpack the same', () => {
		let z = 1;
		const b = Uint8Array.from({ length: 50000 }, (_, i) => (i % 3 ? (z = (z * 48271) % 2147483647) & 255 : 255));
		expect(Buffer.compare(Buffer.from(bspLump(lzmaWrap(b))), Buffer.from(b))).toBe(0);
		expect(bspLump(lzmaWrap(Uint8Array.of(9)))).toEqual(Uint8Array.of(9));
	});
	it('keeps a replay it packs again as it was', () => {
		const m = readMtv(replay()),
			n = readMtv(packMtv(m, m.raw));
		expect(n.raw).toEqual(m.raw);
		expect([n.map, n.time, n.index.length, n.marks.length]).toEqual(['bhop_test', 0.4, 5, 3]);
	});
	it('writes a run: a frame a tick, found by the index, the last at the finish', () => {
		const run = Array.from(
			{ length: 701 },
			(_, i): MtvState => ({
				pos: [i, 2 * i + 1, 50 - i / 100],
				vel: [100, 200, -1],
				yaw: i % 360,
				pitch: 10,
				ground: false,
				ducked: i > 300 && i < 350,
				buttons: i & 2
			})
		);
		const m = readMtv(writeRun(readMtv(replay()), run, 'test', 1));
		expect(m.time).toBeCloseTo(7, 6);
		// (the finish as many ticks after the start as its time says)
		expect(m.marks).toEqual([
			{ tick: 10, kind: 3 },
			{ tick: 20, kind: 0 },
			{ tick: 720, kind: 1 }
		]);
		expect(m.index.map((e) => e.tick)).toEqual([0, 10, 20, 370, 720]);
		// (the frame at tick 370 leads to the run's state 351: tick 20 is its first)
		const q = (m.framesAt + m.index[3]!.frame) * 8,
			k = getBits(m.raw, q + 14, 6);
		expect([getBits(m.raw, q + 20 + 6 * k, 32), getBits(m.raw, q + 52 + 6 * k, 32)]).toEqual([
			float(351),
			float(703)
		]);
		// and the snapshot there is of the state before it
		const s = (m.snapsAt + m.index[3]!.snap) * 8 + 35;
		expect([getBits(m.raw, s, 32), getBits(m.raw, s + 32, 32)]).toEqual([float(350), float(701)]);
	});
	it("keeps every frame that tells of more than the player, at the run's stages", () => {
		const run = Array.from(
			{ length: 101 },
			(_, i): MtvState => ({
				pos: [i + 0.5, 2 * i + 1, 50 - i / 100],
				vel: [100, 200, -1],
				yaw: 5,
				pitch: 10,
				ground: false,
				ducked: false,
				buttons: 0
			})
		);
		const old = readMtv(replay(true)),
			zones = run.map((_, i) => (i >= 100 ? 2 : i >= 60 ? 1 : 0)),
			inside = run.map((_, i) => i >= 60 && i < 75);
		expect(walkMtv(old).events.map((e) => e.tick)).toEqual([20, 30, 40, 44, 60]);
		expect(() => writeRun(old, run, 'test', 1)).toThrow(/stages/);
		const m = readMtv(writeRun(old, run, 'test', 1, undefined, zones, inside));
		expect(m.marks.map((x) => x.tick)).toEqual([10, 20, 80, 120]);
		const w = walkMtv(m),
			more = w.events;
		// (the zone's still comes before the stage's, whose start is left at 95)
		expect(more.map((e) => e.tick)).toEqual([20, 50, 80, 95, 120]);
		const x = (n: number) => getBits(m.raw, more[n]!.at * 8 + 52, 32);
		expect([x(2), x(4)]).toEqual([float(60.5), float(100.5)]);
		// the times: the stage's start 60 ticks into the run, the stage itself 25 long
		const time = (n: number) => {
			const d = new DataView(new ArrayBuffer(8));
			d.setUint32(4, getBits(m.raw, more[n]!.at * 8 + 200, 32));
			d.setUint32(0, getBits(m.raw, more[n]!.at * 8 + 232, 32));
			return d.getFloat64(0);
		};
		expect([time(2), time(4)].map((t) => Math.round(t * 100))).toEqual([60, 25]);
		expect(
			(m.json as { segments: { subsegments: { timeReached?: number }[] }[] }).segments[1]!.subsegments[0]!
				.timeReached
		).toBeCloseTo(0.6, 6);
	});
	it("begins with the snapshot of the recording's start, whatever is in the template's first one", () => {
		const run = Array.from(
			{ length: 101 },
			(_, i): MtvState => ({
				pos: [i + 0.5, 2 * i + 1, 50 - i / 100],
				vel: [100, 200, -1],
				yaw: 5,
				pitch: 10,
				ground: false,
				ducked: false,
				buttons: 0
			})
		);
		const old = readMtv(replay()),
			n = readMtv(writeRun(old, run, 'test', 1)),
			one = (k: number) => [...n.raw.subarray(n.snapsAt + n.index[k]!.snap, n.snapsAt + n.index[k + 1]!.snap)];
		expect(n.index[0]!.tick).toBe(0);
		expect(one(0)).toEqual(one(1));
		// (the template's own first one: the player is not in it. Nothing of it is written over, it is not used)
		const none = old.raw.slice();
		none.fill(0x5a, old.snapsAt, old.snapsAt + old.index[1]!.snap);
		expect(readMtv(writeRun(readMtv(packMtv(old, none)), run, 'test', 1)).raw).toEqual(n.raw);
	});
	it('refuses a template whose frames are not as many as its ticks', () => {
		const old = readMtv(replay(true)),
			run = Array.from(
				{ length: 101 },
				(_, i): MtvState => ({
					pos: [i + 0.5, 1, 50],
					vel: [100, 0, 0],
					yaw: 5,
					pitch: 10,
					ground: false,
					ducked: false,
					buttons: 0
				})
			);
		const raw = old.raw.slice(),
			at = old.framesAt + old.index[2]!.frame;
		// (a frame that is none)
		raw.fill(0xff, at + 17, at + 34);
		const zones = run.map((_, i) => (i >= 100 ? 2 : i >= 60 ? 1 : 0)),
			inside = run.map((_, i) => i >= 60 && i < 75);
		expect(() => writeRun(readMtv(packMtv(old, raw)), run, 'test', 1, undefined, zones, inside)).toThrow(
			/do not read/
		);
	});
	it("lays the template's ticks over the run in order, and says when there is no room", () => {
		const items = [12, 13, 19];
		expect(
			[
				...layOver(items, [
					[10, 10],
					[20, 17]
				])
			].sort((a, b) => a[0] - b[0])
		).toEqual([
			[10, 10],
			[12, 11],
			[13, 12],
			[19, 16],
			[20, 17]
		]);
		expect(() =>
			layOver(items, [
				[10, 10],
				[20, 13]
			])
		).toThrow(/no room/);
	});
	it("carries the Steam ID it is given, not the template's", () => {
		const m = readMtv(replay());
		const id = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset).getBigUint64(127, true);
		expect(id(packMtv(m, m.raw, { steam: 76561197960265729n }))).toBe(76561197960265729n);
		expect(id(packMtv(m, m.raw))).toBe(id(m.file));
	});
	it('finds the frames whose first bit is set, which end somewhere unknown', () => {
		const old = readMtv(replay()),
			raw = old.raw.slice();
		// (tick 25's, with a sound after it: read as before, and still a frame of its own when it says that more follows)
		const at = old.framesAt + 23 * 17 + 48;
		expect(getBits(raw, at * 8, 2)).toBe(0);
		setBits(raw, at * 8, 1, 1);
		const w = walkMtv(readMtv(packMtv(old, raw)));
		expect(w.right).toBe(4);
		expect(w.events.find((e) => e.tick === 25)).toMatchObject({ at, end: at + 34 });
	});
	it('reads a list of more than 15 new entities, which goes on inside a byte', () => {
		const old = readMtv(replay()),
			at = old.framesAt + 24 * 17 + 48 + 17,
			end = old.framesAt + 25 * 17 + 48 + 17;
		// (tick 26's frame becomes one that brings 20 entities, then what it had)
		const f = new Array<number>(17 + 64).fill(0);
		let q = 0;
		const put = (n: number, v: number) => {
			setBits(f as never, q, n, v);
			q += n;
		};
		put(2, 2);
		put(6, 4 | (1 << 4));
		put(4, 1);
		for (let k = 0; k < 20; k++) {
			put(8, 56 + k);
			put(8, 23);
			put(8, 0x80 | 20);
			put(8, 2);
		}
		const from = q;
		for (let b = 2; b < 133; b++) put(1, getBits(old.raw, at * 8 + b, 1));
		expect(from % 8).toBe(4);
		const more = f.slice(0, (q + 7) >> 3),
			raw = Uint8Array.from([...old.raw.subarray(0, at), ...more, ...old.raw.subarray(end)]),
			dv = new DataView(raw.buffer);
		const grow = more.length - (end - at);
		for (let k = 0; k < old.index.length; k++)
			if (old.index[k]!.tick > 25) dv.setUint32(old.indexAt + 12 * k + 8, old.index[k]!.frame + grow, true);
		dv.setUint32(old.framesAt - 4, old.raw.length - old.framesAt + grow, true);
		const w = walkMtv(readMtv(packMtv(old, raw)));
		expect(w.right).toBe(4);
		expect(w.events.find((e) => e.tick === 26)).toMatchObject({ at, end: at + more.length });
	});
});
