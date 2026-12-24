import { readMtv, writeRun, type Mtv, type MtvState } from './mtv';

/**
 * A run stitched together with savestates, as the Segment Timer (scripts/common/segment-recording.ts)
 * saves it in cfg/hud/segrec_export.kv3, and how it becomes a run of one state a tick for `writeRun`.
 */
export interface SegmentSample {
	time: number;
	state: MtvState;
	/** 0 none, -1 the end, else stage * 1000 + checkpoint, both from 1 */
	zone: number;
}
export interface SegmentRun {
	id: string;
	map: string;
	gamemode: number;
	partial: boolean;
	finished: boolean;
	samples: SegmentSample[];
}

const COLUMNS = 'time,x,y,z,vx,vy,vz,pitch,yaw,flags,buttons,zone';

export function readSegments(kv3: string): SegmentRun {
	const get = (key: string) => {
		const x = new RegExp(`(?:^|[\\s{,])"?${key}"?\\s*=\\s*(?:"([^"\\n]*)"|([^\\s,\\]}]+))`).exec(kv3);
		if (!x) throw new Error(`the recording has no ${key}`);
		return (x[1] ?? x[2])!;
	};
	if (get('format') !== 'segment-1' || get('columns') !== COLUMNS) throw new Error('a recording of another version');
	const list = /(?:^|\s)"?chunks"?\s*=\s*\[([^\]]*)\]/.exec(kv3);
	if (!list) throw new Error('the recording has no samples, or is not whole');
	const rows = [...list[1]!.matchAll(/"([^"]*)"/g)].flatMap((x) => x[1]!.split(';')).filter(Boolean);
	if (rows.length !== Number(get('count')))
		throw new Error(`the recording has ${rows.length} samples, not ${get('count')}`);
	const samples = rows.map((row, i): SegmentSample => {
		const v = row.split(',').map(Number);
		if (v.length !== 12 || v.some((x) => !Number.isFinite(x))) throw new Error(`sample ${i} does not read: ${row}`);
		const flags = v[9]!;
		return {
			time: v[0]!,
			state: {
				pos: [v[1]!, v[2]!, v[3]!],
				vel: [v[4]!, v[5]!, v[6]!],
				pitch: v[7]!,
				yaw: v[8]!,
				ground: (flags & 1) !== 0,
				ducked: (flags & 2) !== 0,
				buttons: v[10]!
			},
			zone: v[11]!
		};
	});
	if (samples.some((s, i) => i > 0 && s.time < samples[i - 1]!.time))
		throw new Error("the recording's times go back");
	return {
		id: get('id'),
		map: get('map'),
		gamemode: Number(get('gamemode')),
		partial: get('partial') === 'yes',
		finished: get('finished') === 'yes',
		samples
	};
}

/** One state a tick. Between two samples in a straight line, but never across a teleport. */
export function perTick(samples: readonly SegmentSample[], dt: number): { run: MtvState[]; zone: number[] } {
	const start = samples[0]!.time,
		n = Math.round((samples.at(-1)!.time - start) / dt),
		run: MtvState[] = [],
		zone: number[] = [];
	for (let i = 0, k = 0; i <= n; i++) {
		const t = start + i * dt;
		while (k + 2 < samples.length && samples[k + 1]!.time <= t) k++;
		const a = samples[k]!,
			b = samples[k + 1] ?? a,
			long = b.time - a.time,
			f = long > 0 ? Math.min(1, Math.max(0, (t - a.time) / long)) : 0;
		const near = f < 0.5 ? a : b,
			way = Math.hypot(...a.state.pos.map((x, j) => b.state.pos[j]! - x));
		const sent = way > 48 + 2 * long * Math.max(Math.hypot(...a.state.vel), Math.hypot(...b.state.vel));
		const mix = (x: number, y: number) => x + (y - x) * f,
			mix3 = (x: MtvState['pos'], y: MtvState['pos']): [number, number, number] => [
				mix(x[0], y[0]),
				mix(x[1], y[1]),
				mix(x[2], y[2])
			];
		run.push(
			sent
				? near.state
				: {
						...near.state,
						pos: mix3(a.state.pos, b.state.pos),
						vel: mix3(a.state.vel, b.state.vel),
						pitch: mix(a.state.pitch, b.state.pitch),
						// (the short way round)
						yaw: a.state.yaw + (((((b.state.yaw - a.state.yaw + 540) % 360) + 360) % 360) - 180) * f
					}
		);
		zone.push(near.zone);
	}
	return { run, zone };
}

/** The template's stages and checkpoints in this run, as `writeRun` wants them; undefined when the run does not pass them all in turn. */
export function zonesFor(
	m: Pick<Mtv, 'marks'>,
	zone: readonly number[]
): { zones: number[]; inside: boolean[] } | undefined {
	const mids = m.marks.filter((x) => x.kind === 2).map((x) => x.more![0]! * 1000 + x.more![1]!),
		at: number[] = [];
	for (const code of mids) {
		const i = zone.findIndex((z, k) => z === code && k > (at.at(-1) ?? 0));
		if (i < 0) return undefined;
		at.push(i);
	}
	if ((at.at(-1) ?? 0) >= zone.length - 1) return undefined;
	const zones = zone.map((_, i) => at.filter((x) => x <= i).length + (i === zone.length - 1 ? 1 : 0));
	// (inside until it is left for the first time)
	let now = 0,
		left = false;
	const inside = zone.map((z, i) => {
		if (zones[i] !== now) [now, left] = [zones[i]!, false];
		if (now && z !== mids[now - 1]) left = true;
		return now > 0 && !left;
	});
	return { zones, inside };
}

/** What a replay's first bytes tell. `track`: 0 main, 1 stage, 2 bonus, and its number. */
export function mtvHead(
	b: Uint8Array
): { map: string; sha: string; gamemode: number; dt: number; track: [number, number]; ticks: number } | undefined {
	const text = (a: number, n: number) => String.fromCharCode(...b.subarray(a, a + n)).replace(/\0.*$/s, '');
	if (b.length < 189 || text(0, 4) !== 'MMTV') return undefined;
	const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
	return {
		map: text(16, 64),
		sha: text(80, 40),
		gamemode: b[121]!,
		dt: dv.getFloat32(123, true),
		track: [b[167]!, b[168]!],
		ticks: dv.getUint32(177, true)
	};
}

/** What there is in a replay of a map with nothing special to it. */
const PLAIN = new Set([
	'CMomentumPlayer',
	'CMomentumViewModel',
	'CMomentumPistol',
	'CMomentumKnife',
	'CMomentumTimerInstance',
	'CMomentumZoneRegion'
]);

/** Why a replay can't be the base of one of another map; undefined when it can: what is in it must be on every map. */
export function notPlain(m: Pick<Mtv, 'raw' | 'classesAt'>, classes: number): string | undefined {
	let at = m.classesAt;
	const text = () => {
		let s = '';
		while (m.raw[at]) s += String.fromCharCode(m.raw[at++]!);
		at++;
		return s;
	};
	for (let i = 0; i < classes; i++) {
		at++;
		const name = text();
		if (!PLAIN.has(name)) return `it has a ${name} of its map`;
		for (let k = m.raw[at++]!; k > 0; k--) text();
	}
	return undefined;
}

/** The stages and checkpoints of a replay after its start, in the order they are passed: '1.2 1.3'. */
export const layoutOf = (m: Pick<Mtv, 'marks'>) =>
	m.marks
		.filter((x) => x.kind === 2)
		.map((x) => x.more!.join('.'))
		.join(' ');

/** The same of a run. */
export function layoutOfRun(seg: Pick<SegmentRun, 'samples'>): string {
	const codes = new Set(seg.samples.map((x) => x.zone).filter((z) => z > 0 && z !== 1001));
	return [...codes].map((z) => `${Math.floor(z / 1000)}.${z % 1000}`).join(' ');
}

/** The same file as one of another map: its name and checksum are in the first bytes only, and those are not packed. */
export function onMap(file: Uint8Array, map: string, sha: string): Uint8Array {
	if (map.length > 63 || !/^[0-9A-F]{40}$/.test(sha)) throw new Error('no name or checksum of the map');
	const b = file.slice(),
		put = (at: number, n: number, text: string) => {
			for (let i = 0; i < n; i++) b[at + i] = i < text.length ? text.charCodeAt(i) : 0;
		};
	put(16, 64, map);
	put(80, 40, sha);
	return b;
}

/** `base`: the template is of another map, and is made one of this. Its stages and checkpoints must be the run's, or none. */
export function segmentReplay(
	template: Uint8Array,
	seg: SegmentRun,
	stamp: number,
	steam?: bigint,
	base?: { map: string; sha: string }
): { file: Uint8Array; time: number } {
	const m = readMtv(base ? onMap(template, base.map, base.sha) : template);
	if (base) {
		const no = notPlain(m, new DataView(template.buffer, template.byteOffset).getUint16(189, true));
		if (no) throw new Error(no);
	}
	const { run, zone } = perTick(seg.samples, m.dt),
		z = zonesFor(m, zone);
	if (base && layoutOf(m) && !z) throw new Error('its stages or checkpoints are not those of the run');
	return {
		file: writeRun(m, run, 'SEGMENTED RUN', stamp, steam, z?.zones, z?.inside),
		time: (run.length - 1) * m.dt
	};
}
