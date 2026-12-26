import type { SegmentRecorder } from 'common/segment-recording';
import { cutTake, Moment, Timeline } from 'common/segment-timeline';

/**
 * TAS mode of the Segment Timer
 * =============================
 * Pause, step a tick at a time, slow motion, and rewinding / playing forward through what the Segment Timer recorded.
 * Going on from a rewound moment replaces what came after it. Needs sv_cheats, so never part of a real run.
 *
 * How it works, all of it tried in the game:
 * - `setpos_exact`, `setang_exact` and `ent_fire !self SetLocalVelocity` put the player at a recorded moment with the
 *   speed they had. Done every frame, that is playback; left alone afterwards, the player flies on as they did then.
 * - `host_timescale 0` means 1, but 0.0001 stands still. Commands to the server wait for the next tick, so nothing can
 *   be placed while it does.
 * - Ticks are at multiples of the tick interval on the game's clock. Stopping halfway between two makes a step one tick.
 * - `setpos_exact` turns noclip on where the player doesn't fit.
 * - Keys: aliases that set or count up convars made with `setinfo`, read every frame. They're the only way found for a
 *   bind to reach Panorama.
 */

/** What the TAS mode needs of the game, apart from it so that it can be tested outside. */
export interface TasGame {
	command(text: string): void;
	cvar(name: string): string | undefined;
	/** Game seconds, stands still with the game */
	clock(): number;
	/** Real seconds */
	real(): number;
	tick(): number;
	pos(): number[] | null;
	noclip(): boolean;
	/** Watching a replay or somebody else */
	watching(): boolean;
}

/** The Segment Timer's side. */
export interface TasTimer {
	recorder: SegmentRecorder;
	time(): number;
	/** The player is shown at a recorded moment: stop the timer there */
	hold(time: number): void;
	/** Play goes on from the moment held at: what came after it is gone */
	release(): void;
}

export interface TasStatus {
	text: string;
	/** Where in the recording, 0 to 1 */
	progress: number;
}

type Mode = 'off' | 'live' | 'frozen' | 'step' | 'scrub' | 'settle';

const FREEZE = 'host_timescale 0.0001';
const SPEEDS = [1, 0.75, 0.5, 0.25, 0.1, 0.05];
/** Its own key number, so that letting go of it doesn't let go of the player's duck key */
const DUCK_KEY = 999;
const HOLDS = ['rewind', 'forward'] as const;
const PRESSES = ['toggle', 'pause', 'step', 'back', 'slower', 'faster'] as const;
type Hold = (typeof HOLDS)[number];
type Press = (typeof PRESSES)[number];

/** Rewinding gets faster the longer it's held */
function rampSpeed(held: number): number {
	if (held < 1) return 1;
	if (held < 2.5) return 2;
	return held < 5 ? 4 : 8;
}

const n = (v: number, digits = 4) => `${Number(v.toFixed(digits))}`;

export class SegmentTas {
	/** Play on when the rewind or forward key is let go of, instead of staying paused */
	autoResume = false;

	private mode: Mode = 'off';
	private speed = 0;
	private frameTime = 1 / 60;
	private lastReal = 0;

	/** The recording being looked through, from the first rewind until play goes on */
	private timeline: Timeline | null = null;
	private head = 0;
	/** The Segment Timer's time at the recording's start: not 0 if that's a savestate */
	private offset = 0;

	private held: Record<Hold, boolean> = { rewind: false, forward: false };
	private readonly counts = new Map<Press, number>();
	private scrubbed = 0;
	private ducked = false;
	private goal = 0;
	/** Pressed while the player was still being put in place */
	private next: 'step' | 'pause' | null = null;
	private settleFrom = 0;
	private settleMatched: number | null = null;
	private noclipBefore = false;
	private noclipTries = 0;
	private cheatsBefore = false;
	private onSince = 0;
	/** Real time to turn cheats off at: commands still on their way to the server need them */
	private cheatsOffAt: number | null = null;

	constructor(
		private readonly game: TasGame,
		private readonly timer: TasTimer
	) {
		// Left on when the UI was reloaded
		if (Number(game.cvar('pano_tas_on')) === 1)
			game.command('host_timescale 1; setinfo pano_tas_on 0; sv_cheats 0');
		for (const name of [...HOLDS, ...PRESSES])
			if (!game.cvar(`pano_tas_n_${name}`)) game.command(`setinfo pano_tas_n_${name} 0`);
		for (const name of HOLDS) {
			game.command(`alias +pano_tas_${name} "setinfo pano_tas_n_${name} 1"`);
			game.command(`alias -pano_tas_${name} "setinfo pano_tas_n_${name} 0"`);
		}
		for (const name of PRESSES)
			game.command(`alias pano_tas_${name} "incrementvar pano_tas_n_${name} 0 1000000 1"`);
	}

	get on(): boolean {
		return this.mode !== 'off';
	}

	/** The player is being moved through the recording, so nothing they do counts */
	get replaying(): boolean {
		return this.timeline !== null;
	}

	/** Every frame, before the Segment Timer looks at the player. */
	update() {
		const now = this.game.real();
		const passed = Math.min(0.1, Math.max(0, now - this.lastReal));
		this.lastReal = now;
		this.frameTime += (passed - this.frameTime) * 0.1;

		if (this.pressed('toggle')) return this.on ? this.stop() : this.begin();
		if (this.cheatsOffAt !== null && now >= this.cheatsOffAt) {
			this.cheatsOffAt = null;
			this.game.command('sv_cheats 0');
		}
		if (!this.on) return;
		// Cheats turned off by hand, or a replay started
		const cheatsLost = now - this.onSince > 1 && Number(this.game.cvar('sv_cheats')) === 0;
		if (cheatsLost || this.game.watching()) return this.stop();

		if (!this.timeline && this.timer.recorder.recording)
			this.offset = this.timer.time() - this.timer.recorder.elapsed;
		this.readKeys();
		if (this.mode === 'scrub') this.scrub(passed);
		else if (this.mode === 'settle') this.settle();
		else if (this.mode === 'step' && this.game.clock() >= this.goal) this.freeze();
	}

	status(): TasStatus | null {
		if (!this.on) return null;
		const speed = `${SPEEDS[this.speed]}x`;
		let text = this.mode === 'live' ? `TAS  ${speed}` : `TAS  Paused  ${speed}`;
		if (this.mode === 'scrub') {
			const by = rampSpeed(this.scrubbed) * SPEEDS[this.speed];
			text = `TAS  ${this.held.rewind ? 'Rewind' : 'Forward'}  ${by}x`;
		}
		if (!this.timeline) return { text, progress: 1 };
		const at = (time: number) => (time + this.offset).toFixed(2);
		const length = this.timeline.end - this.timeline.start;
		return {
			text: `${text}  ${at(this.head)} / ${at(this.timeline.end)}`,
			progress: length > 0 ? (this.head - this.timeline.start) / length : 1
		};
	}

	/** A savestate was loaded: the player is there now, and the recording goes on from it. */
	savestateLoaded() {
		if (!this.on) return;
		if (this.timeline) {
			this.timeline = null;
			this.timer.release();
		}
		if (this.mode !== 'live') this.goLive();
	}

	/** Make the moment held at the end of the recording. */
	commit() {
		if (!this.timeline) return;
		const { recorder } = this.timer;
		// Back at the end of a finished run: it's still finished
		if (!(recorder.finished && this.head >= this.timeline.end - 1e-6)) {
			recorder.finished = null;
			recorder.rewind(cutTake(this.timeline.take, this.head));
		}
		this.timeline = null;
		this.timer.release();
	}

	/** Turn it off and put the game back to normal. */
	stop() {
		if (!this.on) return;
		this.commit();
		this.mode = 'off';
		this.unduck();
		this.game.command('host_timescale 1; setinfo pano_tas_on 0');
		if (!this.cheatsBefore) this.cheatsOffAt = this.game.real() + 0.15;
	}

	private begin() {
		if (this.game.watching()) return;
		// Not if they're only still on from the last time
		this.cheatsBefore = this.cheatsOffAt === null && Number(this.game.cvar('sv_cheats')) === 1;
		this.cheatsOffAt = null;
		this.game.command('sv_cheats 1; setinfo pano_tas_on 1');
		this.onSince = this.game.real();
		this.speed = 0;
		this.mode = 'live';
	}

	private pressed(name: Press): boolean {
		const count = Number(this.game.cvar(`pano_tas_n_${name}`)) || 0;
		const before = this.counts.get(name) ?? count;
		this.counts.set(name, count);
		return count > before;
	}

	private readKeys() {
		for (const name of HOLDS) this.held[name] = Number(this.game.cvar(`pano_tas_n_${name}`)) === 1;
		const [pause, step, back, slower, faster] = PRESSES.slice(1).map((name) => this.pressed(name));

		if (slower || faster) {
			this.speed = Math.min(SPEEDS.length - 1, Math.max(0, this.speed + (slower ? 1 : -1)));
			if (this.mode === 'live') this.game.command(`host_timescale ${SPEEDS[this.speed]}`);
		}
		if (this.mode === 'scrub') return;
		if (this.held.rewind !== this.held.forward) {
			// Nothing to play forward unless something was rewound
			if ((this.held.rewind || this.timeline) && this.open()) this.startScrub();
		} else if (back) {
			this.next = null;
			if (this.open()) this.goTo(this.timeline!.before(this.head, this.game.tick()).time);
		} else if (this.mode === 'settle') {
			// Takes a moment: do it after that
			if (step) this.next = 'step';
			// If it was about to play on, stay paused
			else if (pause) this.next = this.next === 'pause' ? null : 'pause';
		} else if (step) this.step();
		else if (pause) {
			if (this.mode === 'live') this.freeze();
			else this.goLive();
		}
	}

	/** Start looking through the recording, from its end. */
	private open(): boolean {
		if (this.timeline) return true;
		const take = this.timer.recorder.current();
		const timeline = take && new Timeline(take);
		if (!timeline || timeline.empty) return false;
		this.timeline = timeline;
		this.head = timeline.end;
		this.noclipBefore = this.game.noclip();
		return true;
	}

	private startScrub() {
		this.mode = 'scrub';
		this.next = null;
		this.scrubbed = 0;
		this.game.command('host_timescale 1');
	}

	private scrub(passed: number) {
		if (this.held.rewind === this.held.forward) {
			if (this.autoResume && !this.held.rewind) this.next = 'pause';
			return this.goTo(this.head);
		}
		this.scrubbed += passed;
		const by = passed * rampSpeed(this.scrubbed) * SPEEDS[this.speed];
		const { start, end } = this.timeline!;
		this.head = Math.min(end, Math.max(start, this.head + (this.held.rewind ? -by : by)));
		this.place(this.timeline!.at(this.head), true);
		this.timer.hold(this.head + this.offset);
	}

	/** Put the player at a recorded sample and stand still there. */
	private goTo(time: number) {
		this.head = this.timeline!.sample(time).time;
		this.mode = 'settle';
		this.settleFrom = this.game.clock();
		this.settleMatched = null;
		this.noclipTries = 0;
		this.timer.hold(this.head + this.offset);
		this.crawl(0.5);
		this.settle();
	}

	/**
	 * Commands take a tick or two to arrive, and one still on its way when time stops arrives when it goes on. That does
	 * no harm for the position (it's the same one), but would undo the player's aiming. So the angles stop first.
	 */
	private settle() {
		const moment = this.timeline!.sample(this.head);
		const tick = this.game.tick();
		const clock = this.game.clock();
		const pos = this.game.pos();
		const away = pos ? Math.hypot(...moment.pos.map((v, i) => v - pos[i])) : 0;
		const there = away < 0.1 + Math.hypot(...moment.vel) * tick * 1.5;
		const waited = (clock - this.settleFrom) / tick;

		if (this.settleMatched === null && waited > 2.5 && (there || waited > 12)) {
			if (this.game.noclip() && !this.noclipBefore && this.noclipTries < 3) {
				this.noclipTries++;
				this.game.command('noclip');
				this.settleFrom = clock;
			} else this.settleMatched = clock;
		}
		if (this.settleMatched !== null && clock - this.settleMatched > tick * 2.5) {
			const { next } = this;
			this.next = null;
			this.freeze();
			if (next === 'step') this.step();
			else if (next) this.goLive();
			return;
		}
		this.place(moment, this.settleMatched === null);
	}

	private place({ pos, vel, pitch, yaw, ducked }: Moment, aim: boolean) {
		if (ducked !== this.ducked) {
			this.ducked = ducked;
			this.game.command(`${ducked ? '+' : '-'}duck ${DUCK_KEY}`);
		}
		const angles = aim ? `setang_exact ${n(pitch)} ${n(yaw)} 0; ` : '';
		this.game.command(
			`setpos_exact ${pos.map((v) => n(v)).join(' ')}; ${angles}` +
				`ent_fire !self SetLocalVelocity "${vel.map((v) => n(v)).join(' ')}"`
		);
	}

	private unduck() {
		if (this.ducked) this.game.command(`-duck ${DUCK_KEY}`);
		this.ducked = false;
	}

	private freeze() {
		this.mode = 'frozen';
		this.game.command(FREEZE);
	}

	/** Slow enough that a frame is only a part of a tick, whatever the frame rate. */
	private crawl(ticksPerFrame: number) {
		const scale = (ticksPerFrame * this.game.tick()) / Math.max(this.frameTime, 0.001);
		this.game.command(`host_timescale ${n(Math.min(1, Math.max(0.001, scale)))}`);
	}

	private step() {
		if (this.mode === 'step') return;
		if (this.mode === 'live') return this.freeze();
		this.commit();
		this.unduck();
		const tick = this.game.tick();
		this.goal = (Math.floor(this.game.clock() / tick + 1e-4) + 1.5) * tick;
		this.mode = 'step';
		this.crawl(0.15);
	}

	private goLive() {
		this.commit();
		this.unduck();
		this.mode = 'live';
		this.game.command(`host_timescale ${SPEEDS[this.speed]}`);
	}
}
