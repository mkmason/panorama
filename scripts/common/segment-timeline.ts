import type { Take } from 'common/segment-recording';

/**
 * Reads a segment recording back: where the player was at any time of it. For the TAS mode (segment-tas.ts).
 * No engine calls, so it can be tested outside the game.
 */
export interface Moment {
	/** Seconds from the recording's start */
	time: number;
	pos: number[];
	vel: number[];
	pitch: number;
	yaw: number;
	ducked: boolean;
}

/** Takes never change, so each is only read once however often it's gone back to */
const read = new WeakMap<Take, Moment[]>();

function moments(take: Take): Moment[] {
	let out = read.get(take);
	if (!out) {
		out = take.rows.map((row) => {
			// See COLUMNS in segment-recording.ts
			const v = row.split(',').map(Number);
			return {
				time: v[0],
				pos: v.slice(1, 4),
				vel: v.slice(4, 7),
				pitch: v[7],
				yaw: v[8],
				ducked: (v[9] & 2) !== 0
			};
		});
		read.set(take, out);
	}
	return out;
}

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const mixAngle = (a: number, b: number, t: number) => a + (((((b - a) % 360) + 540) % 360) - 180) * t;

/** Longer than this between two samples (seconds), nothing is made up in between */
const MAX_GAP = 0.1;

export class Timeline {
	private readonly list: Moment[] = [];

	constructor(readonly take: Take) {
		const takes: Take[] = [];
		for (let t: Take | null = take; t; t = t.parent) takes.push(t);
		for (const t of takes.reverse()) for (const m of moments(t)) this.list.push(m);
	}

	get empty(): boolean {
		return this.list.length === 0;
	}

	get start(): number {
		return this.list[0]?.time ?? 0;
	}

	get end(): number {
		return this.list[this.list.length - 1]?.time ?? 0;
	}

	/** The last sample at or before `time`, or the first */
	private index(time: number): number {
		let low = 0;
		let high = this.list.length - 1;
		while (low < high) {
			const mid = (low + high + 1) >> 1;
			if (this.list[mid].time <= time + 1e-6) low = mid;
			else high = mid - 1;
		}
		return low;
	}

	/** A recorded moment, exactly as it was. */
	sample(time: number): Moment {
		return this.list[this.index(time)];
	}

	/** Where the player was at `time`, between two samples if need be. */
	at(time: number): Moment {
		const i = this.index(time);
		const a = this.list[i];
		const b = this.list[i + 1];
		const passed = b ? b.time - a.time : 0;
		if (!b || time <= a.time || passed <= 0 || passed > MAX_GAP) return a;
		// Teleported
		const moved = Math.hypot(...b.pos.map((v, k) => v - a.pos[k]));
		if (moved > Math.max(Math.hypot(...a.vel), Math.hypot(...b.vel)) * passed * 2 + 32) return a;
		const t = (time - a.time) / passed;
		return {
			time,
			pos: a.pos.map((v, k) => mix(v, b.pos[k], t)),
			vel: a.vel.map((v, k) => mix(v, b.vel[k], t)),
			pitch: mix(a.pitch, b.pitch, t),
			yaw: mixAngle(a.yaw, b.yaw, t),
			ducked: a.ducked
		};
	}

	/** The sample before `time`, at least about a tick earlier (savestates leave two at the same time). */
	before(time: number, tick: number): Moment {
		return this.sample(Math.max(this.start, time - tick * 0.5));
	}
}

/** The part of a recording up to `time`, to go on recording from. */
export function cutTake(take: Take, time: number): Take {
	let t = take;
	while (t.parent && t.parent.time >= time - 1e-6) t = t.parent;
	const rows = t.rows.filter((row) => Number.parseFloat(row) <= time + 1e-6);
	return { parent: t.parent, rows, time: Math.min(time, t.time), partial: t.partial };
}
