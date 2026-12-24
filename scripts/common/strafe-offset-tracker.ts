/**
 * Times strafe key switches against the mouse, for the Strafe Offsets HUD element.
 *
 * A mouse switch is the first moment the view turns the other way, just after the yaw's turning point. That can only be
 * recognised a little later, once the view has moved TURN_CONFIRM_DEG back, but it is timed at its beginning. So
 * neither the framerate nor how slowly the mouse speeds up again changes the result. (Waiting for a minimum turn per
 * frame, as this used to do, reported the mouse late by however long it took to reach that speed.)
 */

const TURN_CONFIRM_DEG = 1; // smaller back and forth movements are jitter, not a switch
const PAIR_WINDOW_TICKS = 25; // the most ticks between a key switch and its mouse switch
const MAX_GAP_TICKS = 16; // a longer gap between samples is a seek, pause or lag spike
const TELEPORT_DEG = 90; // a bigger turn between two samples is a teleport or seek

interface Switch {
	tick: number;
	dir: number; // +1 right, -1 left
}

export class StrafeOffsetTracker {
	private lastTick: number | null = null;
	private lastYaw = 0;
	private keyDir = 0; // last direction held, 0 until known
	private turnDir = 0; // direction the view is turning, 0 until known
	private turned = 0; // view position in degrees since the start, right-positive (never wraps)
	private peak = 0; // furthest position in turnDir
	private backTick: number | null = null; // tick it first turned back from there, null while it hasn't
	private pendingKey: Switch | null = null; // still without their counterpart
	private pendingTurn: Switch | null = null;

	reset() {
		this.lastTick = null;
		this.keyDir = 0;
		this.turnDir = 0;
		this.pendingKey = null;
		this.pendingTurn = null;
	}

	/**
	 * Feed the current state, any number of times per tick.
	 * @param yaw View yaw in degrees (Source: increases turning left)
	 * @param keyDir +1 when only +moveright is held, -1 when only +moveleft is, otherwise 0
	 * @returns The offset in ticks when a switch was completed (above 0: key after the mouse, late), otherwise null
	 */
	update(tick: number, yaw: number, keyDir: number): number | null {
		const delta = this.lastTick === null ? 0 : normalizeDegrees(this.lastYaw - yaw);
		if (
			this.lastTick === null ||
			tick < this.lastTick ||
			tick - this.lastTick > MAX_GAP_TICKS ||
			Math.abs(delta) > TELEPORT_DEG
		) {
			this.reset();
			this.lastTick = tick;
			this.lastYaw = yaw;
			this.keyDir = keyDir;
			this.turned = 0;
			this.peak = 0;
			this.backTick = null;
			return null;
		}
		this.lastTick = tick;
		this.lastYaw = yaw;
		this.turned += delta;

		if (keyDir !== 0 && keyDir !== this.keyDir) {
			// The first key ever seen isn't a switch
			if (this.keyDir !== 0) this.pendingKey = { tick, dir: keyDir };
			this.keyDir = keyDir;
		}

		const back = (this.peak - this.turned) * this.turnDir; // degrees turned back from the furthest position
		if (this.turnDir === 0) {
			// Not known yet which way the view is turning
			if (Math.abs(this.turned - this.peak) >= TURN_CONFIRM_DEG) {
				this.turnDir = Math.sign(this.turned - this.peak);
				this.peak = this.turned;
			}
		} else if (back <= 0) {
			this.peak = this.turned;
			this.backTick = null;
		} else {
			this.backTick ??= tick;
			if (back >= TURN_CONFIRM_DEG) {
				this.turnDir = -this.turnDir;
				this.pendingTurn = { tick: this.backTick, dir: this.turnDir };
				this.peak = this.turned;
				this.backTick = null;
			}
		}

		return this.pair();
	}

	/** Matches the waiting key and mouse switch if they belong to the same strafe. */
	private pair(): number | null {
		const key = this.pendingKey;
		const turn = this.pendingTurn;
		if (!key || !turn || key.dir !== turn.dir) return null;
		const offset = key.tick - turn.tick;
		if (Math.abs(offset) > PAIR_WINDOW_TICKS) {
			// Different strafes: the older one never got its counterpart
			if (offset > 0) this.pendingTurn = null;
			else this.pendingKey = null;
			return null;
		}
		this.pendingKey = null;
		this.pendingTurn = null;
		return offset;
	}
}

function normalizeDegrees(a: number): number {
	a %= 360;
	if (a > 180) return a - 360;
	return a < -180 ? a + 360 : a;
}
