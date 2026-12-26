/**
 * Segment replay recording
 * ========================
 * Records the player's movement alongside the Segment Timer, so a run stitched together with savestates can be
 * watched as a replay. No engine calls here (the Segment Timer feeds it), so it can be tested outside the game.
 *
 * A recording is a chain of takes: creating a savestate closes the current take, and loading one continues from the
 * take that savestate closed. Takes are never changed afterwards, so savestates can be loaded in any order.
 *
 * Panorama can only write text (KV3 files in cfg/hud, through the HUD customizer's panel). The export is turned into
 * a .mtv by a helper outside the game, which answers in a status file: see segment-replay.ts.
 */

/** One moment of the run. `zone`: see ZONE_NONE / ZONE_END, else segment * 1000 + checkpoint (both from 1). */
export interface MoveSample {
	pos: number[];
	vel: number[];
	pitch: number;
	yaw: number;
	ground: boolean;
	ducked: boolean;
	buttons: number;
	zone: number;
}

export const ZONE_NONE = 0;
export const ZONE_END = -1;

export function zoneCode(segment: number, checkpoint: number): number {
	return segment * 1000 + checkpoint;
}

/** A closed stretch of movement and what came before it. */
export interface Take {
	readonly parent: Take | null;
	/** Samples, already as text (see COLUMNS) */
	readonly rows: readonly string[];
	/** Seconds from the recording's start to this take's end */
	readonly time: number;
	/** The recording doesn't begin at the run's start (a savestate from before it was loaded) */
	readonly partial: boolean;
}

export const COLUMNS = 'time,x,y,z,vx,vy,vz,pitch,yaw,flags,buttons,zone';

/** What the helper reads. Numbers that must survive exactly are strings: KV3 decides int or float by itself. */
export interface SegmentExport {
	format: string;
	id: string;
	map: string;
	gamemode: string;
	time: string;
	partial: string;
	finished: string;
	columns: string;
	count: string;
	/** Samples separated by ';', a few to a string */
	chunks: string[];
}

const ROWS_PER_CHUNK = 8;

const num = (v: number, digits: number) => `${Number(v.toFixed(digits))}`;

export class SegmentRecorder {
	private parent: Take | null = null;
	private rows: string[] = [];
	private time = 0;
	private partial = false;
	private active = false;
	private lastClock: number | null = null;
	private lastPos: number[] | null = null;

	/** The last recording that reached the end zone, kept until the next run starts */
	finished: Take | null = null;

	get recording(): boolean {
		return this.active;
	}

	/** Seconds from the recording's start to the last sample */
	get elapsed(): number {
		return this.time;
	}

	/** A run starts: record from nothing. */
	start() {
		this.finished = null;
		this.continueFrom(null, false);
	}

	/** Forget everything (new map). */
	clear() {
		this.start();
		this.active = false;
	}

	/** Stop recording until the next start or savestate load (start zone, watching a replay, ...). */
	stop() {
		this.active = false;
	}

	/** Leave out the time until the next sample (held at a savestate). */
	pause() {
		this.lastClock = null;
	}

	/** A savestate was created: what it leads back to, or null if nothing is being recorded. */
	mark(): Take | null {
		if (!this.active) return null;
		this.parent = this.close();
		this.rows = [];
		return this.parent;
	}

	/** A savestate was loaded. Without a take (created before this recording), start a partial recording there. */
	rewind(take: Take | null | undefined) {
		this.continueFrom(take ?? null, take ? take.partial : true);
	}

	/** The recording to export: the finished one, else what there is so far. */
	current(): Take | null {
		if (this.finished) return this.finished;
		const take = this.close();
		return take.time > 0 ? take : null;
	}

	/**
	 * Add the state at `clock` (game seconds). Called every frame; keeps about one sample per tick.
	 * At high frame rates the position only changes once a tick, so repeats while moving are skipped.
	 */
	sample(clock: number, tick: number, s: MoveSample) {
		if (!this.active) return;
		const passed = this.lastClock === null ? 0 : clock - this.lastClock;
		if (this.lastClock !== null) {
			if (passed < tick * 0.5) return;
			const still = this.lastPos !== null && s.pos.every((v, i) => v === this.lastPos![i]);
			if (still && passed < tick * 1.5 && Math.hypot(...s.vel) > 5) return;
		}
		this.time += passed;
		this.lastClock = clock;
		this.lastPos = [...s.pos];
		this.rows.push(
			[
				num(this.time, 4),
				...s.pos.map((v) => num(v, 3)),
				...s.vel.map((v) => num(v, 2)),
				num(s.pitch, 2),
				num(s.yaw, 2),
				`${(s.ground ? 1 : 0) | (s.ducked ? 2 : 0)}`,
				`${s.buttons >>> 0}`,
				`${s.zone}`
			].join(',')
		);
		if (s.zone === ZONE_END) {
			this.finished = this.close();
			this.active = false;
		}
	}

	private continueFrom(parent: Take | null, partial: boolean) {
		this.parent = parent;
		this.partial = partial;
		this.time = parent?.time ?? 0;
		this.rows = [];
		this.active = true;
		this.lastClock = null;
		this.lastPos = null;
	}

	private close(): Take {
		return { parent: this.parent, rows: this.rows.slice(), time: this.time, partial: this.partial };
	}
}

export function exportTake(
	take: Take,
	info: { id: string; map: string; gamemode: number; finished: boolean }
): SegmentExport {
	const takes: Take[] = [];
	for (let t: Take | null = take; t; t = t.parent) takes.push(t);
	const rows = takes.reverse().flatMap((t) => t.rows);
	const chunks: string[] = [];
	for (let i = 0; i < rows.length; i += ROWS_PER_CHUNK) chunks.push(rows.slice(i, i + ROWS_PER_CHUNK).join(';'));
	return {
		format: 'segment-1',
		id: info.id,
		map: info.map,
		gamemode: `${info.gamemode}`,
		time: num(take.time, 4),
		partial: take.partial ? 'yes' : 'no',
		finished: info.finished ? 'yes' : 'no',
		columns: COLUMNS,
		count: `${rows.length}`,
		chunks
	};
}
