import { PanelHandler } from 'util/module-helpers';
import { Button } from 'common/buttons';
import { CustomizerPropertyType, registerHUDCustomizerComponent } from 'common/hud-customizer';
import { rgbaStringToTuple } from 'util/colors';

/**
 * Mousepad
 * ========
 * A pure-Panorama HUD element (same Frame pattern as Cat / Jokes): a 2D virtual mousepad tracing the observed player's
 * MOUSE movement - their view angle changes each tick, minus the turning done by turnbinds (+left / +right).
 * Horizontal = yaw (mouse right = right), vertical = pitch (mouse pushed away = up). Works for your own movement, a
 * replay, or a spectated player: GetAngles() and GetButtons() both follow the spectate target.
 *
 * Turnbinds: +left / +right turn at cl_yawspeed deg/s. That convar isn't stored in replays (reading it gives YOUR
 * value, not the runner's), so the turn rate to subtract comes from the "Yawspeed" setting:
 *  - auto: while watching a replay / another player, estimated from the replay itself - the most common yaw rate while
 *    exactly one turn key is held (players rarely move the mouse while turnbinding, so that's the turnbind speed).
 *    Falls back to your cl_yawspeed until enough samples are in. Your own movement always uses your cl_yawspeed.
 *  - local: always your cl_yawspeed.  - manual: the number in "Manual Yawspeed".
 * Limits: units are degrees of view rotation (the runner's sensitivity isn't recorded either); buttons are read once
 * per frame, so a tick or two around a turnbind press / release can leave a small wiggle; +speed's turn-rate scaling
 * (cl_anglespeedkey) isn't modelled.
 */

const MAX_TICK_GAP = 16; // ticks: a bigger jump between samples is a seek / lag spike - restart the trail
const TELEPORT_DEG = 90; // deg in one sample: a teleport / reset / seek, not a flick - restart the trail
const DRIFT_RATE = 2; // 1/s: how fast the pad position returns to centre in "drift" mode (exponential)
const FADE_STEPS = 8; // trail drawn in this many alpha groups (one DrawLinePoints each)
const DOT_SIZE = 5; // px half-size of the position marker
const EST_BIN = 2; // deg/s per auto-yawspeed histogram bin
const EST_MIN_SAMPLES = 12; // turnbind samples needed before the auto estimate is trusted
const EST_MAX_RATE = 3000; // deg/s: ignore anything faster (flick + turnbind, or a snap)

const DEFAULT_WIDTH_DEG = 60;
const DEFAULT_TRAIL_S = 1.5;
const DEFAULT_TRAIL_COLOR = 'rgba(80, 200, 255, 1)' as color;
const DEFAULT_DOT_COLOR = 'rgba(255, 255, 255, 1)' as color;
const DEFAULT_LINE_COLOR = 'rgba(255, 255, 255, 0.25)' as color;

type EdgeMode = 'drift' | 'wrap' | 'clamp';
type YawspeedMode = 'auto' | 'local' | 'manual';

interface TrailPoint {
	x: number; // deg, right-positive
	y: number; // deg, down-positive (pitch)
	tick: number;
	brk: boolean; // don't connect to the previous point (wrapped / restarted)
}

@PanelHandler()
class MousePadHandler {
	readonly panels = {
		root: $<Panel>('#MousePad')!,
		canvas: $<UICanvas>('#MousePadCanvas')!,
		info: $<Label>('#MousePadInfo')!
	};

	// Settings (customizer callbackFuncs)
	private widthDeg = DEFAULT_WIDTH_DEG;
	private trailSeconds = DEFAULT_TRAIL_S;
	private edgeMode: EdgeMode = 'drift';
	private yawspeedMode: YawspeedMode = 'auto';
	private manualYawspeed = 150;
	private invertY = false;
	private showInfo = true;
	private trailColor: color = DEFAULT_TRAIL_COLOR;
	private dotColor: color = DEFAULT_DOT_COLOR;
	private lineColor: color = DEFAULT_LINE_COLOR;

	// Tracking state
	private prev: { yaw: number; pitch: number; tick: number; turn: number } | null = null;
	private pos = { x: 0, y: 0 };
	private trail: TrailPoint[] = [];
	private nextBreak = true;
	private watching = false; // spectating someone / a replay (vs your own movement)
	private spectating = false; // spectator mode is on (MomentumSpectatorModeChanged)

	// Auto yawspeed estimate: histogram of |yaw rate| while exactly one turn key was held (for the whole sample)
	private estBins = new Map<number, number>();
	private estCount = 0;
	private estimate: number | null = null;

	constructor() {
		registerHUDCustomizerComponent(this.panels.root, {
			name: 'Mousepad',
			resizeX: true,
			resizeY: true,
			dynamicStyles: {
				widthDegrees: {
					name: 'Pad Width (degrees)',
					tooltip: 'Degrees of turning across the full width of the pad (height uses the same scale)',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) => (this.widthDeg = Math.max(1, (value as number) || DEFAULT_WIDTH_DEG)),
					settingProps: { min: 0, max: 720, increment: 5 }
				},
				trailSeconds: {
					name: 'Trail Length (s)',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) => (this.trailSeconds = Math.max(0, (value as number) ?? DEFAULT_TRAIL_S)),
					settingProps: { min: 0, max: 10, increment: 0.5 }
				},
				edgeMode: {
					name: 'Position',
					tooltip:
						'Drift: eases back to the centre. Wrap: leaves one edge, enters the opposite. Clamp: sticks to the edge.',
					type: CustomizerPropertyType.DROPDOWN,
					options: [
						{ label: 'Drift to centre', value: 'drift' },
						{ label: 'Wrap at edges', value: 'wrap' },
						{ label: 'Clamp at edges', value: 'clamp' }
					],
					callbackFunc: (_, value) => {
						this.edgeMode = value === 'wrap' || value === 'clamp' ? value : 'drift';
						this.restart();
					}
				},
				yawspeedMode: {
					name: 'Turnbind Yawspeed',
					tooltip:
						"Turn rate removed while +left / +right is held. Replays don't store the runner's cl_yawspeed: Auto estimates it from the replay (your own movement uses your cl_yawspeed).",
					type: CustomizerPropertyType.DROPDOWN,
					options: [
						{ label: 'Auto (estimate)', value: 'auto' },
						{ label: 'My cl_yawspeed', value: 'local' },
						{ label: 'Manual', value: 'manual' }
					],
					callbackFunc: (_, value) =>
						(this.yawspeedMode = value === 'local' || value === 'manual' ? value : 'auto')
				},
				manualYawspeed: {
					name: 'Manual Yawspeed (deg/s)',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) => (this.manualYawspeed = Math.max(0, (value as number) ?? 150)),
					settingProps: { min: 0, max: 2000, increment: 10 }
				},
				invertY: {
					name: 'Invert Vertical',
					type: CustomizerPropertyType.CHECKBOX,
					callbackFunc: (_, value) => (this.invertY = !!value)
				},
				showInfo: {
					name: 'Show Yawspeed',
					type: CustomizerPropertyType.CHECKBOX,
					callbackFunc: (_, value) => {
						this.showInfo = !!value;
						this.panels.info.SetHasClass('mousepad__info--hidden', !this.showInfo);
					}
				},
				colors: {
					name: $.Localize('#Customizer_Colors'),
					type: CustomizerPropertyType.NONE,
					expandable: true,
					children: [
						{ styleID: 'trailColor' },
						{ styleID: 'dotColor' },
						{ styleID: 'lineColor' },
						{ styleID: 'backgroundColor' }
					]
				},
				trailColor: {
					name: 'Trail Color',
					type: CustomizerPropertyType.COLOR_PICKER,
					callbackFunc: (_, value) => (this.trailColor = value as color)
				},
				dotColor: {
					name: 'Position Color',
					type: CustomizerPropertyType.COLOR_PICKER,
					callbackFunc: (_, value) => (this.dotColor = value as color)
				},
				lineColor: {
					name: 'Grid Color',
					type: CustomizerPropertyType.COLOR_PICKER,
					callbackFunc: (_, value) => (this.lineColor = value as color)
				},
				// No targetPanel -> applies to the registered root (#MousePad) itself.
				backgroundColor: {
					name: $.Localize('#Customizer_BackgroundColor'),
					type: CustomizerPropertyType.COLOR_PICKER,
					styleProperty: 'backgroundColor'
				}
			},
			postInit: () => {
				this.panels.canvas.SetMaxDrawCommands(64);
				this.loop();
			}
		});

		// Whose movement we're showing changed: start over (and re-estimate the yawspeed for a new runner)
		// (Only events other HUDs already use: some declared in events.d.ts, e.g. MomentumSpectateStart and
		// OnMomentumReplayStarted, aren't registered by the game and throw "not a valid event type". Replays are
		// also detected by polling the replay state in currentTick.)
		safeRegister('MomentumSpectatorModeChanged', (mode: SpectateMode) => {
			this.spectating = mode !== 0;
			this.syncWatching(false);
		});
		safeRegister('MomentumSpectatorUpdate', () => this.resetEstimate());
	}

	/** Watching = spectating or a replay playing. On a change, start over (new runner: re-estimate the yawspeed). */
	private syncWatching(replayActive: boolean) {
		const watching = this.spectating || replayActive;
		if (watching !== this.watching) this.setWatching(watching);
	}

	private setWatching(watching: boolean) {
		this.watching = watching;
		this.resetEstimate();
		this.restart();
	}

	private resetEstimate() {
		this.estBins.clear();
		this.estCount = 0;
		this.estimate = null;
	}

	/** Forget the previous sample and the trail (the next sample starts a fresh line from the centre). */
	private restart() {
		this.prev = null;
		this.trail = [];
		this.pos = { x: 0, y: 0 };
		this.nextBreak = true;
	}

	/** Per-frame driver (a plain HUD panel gets no think event). Does nothing while the element is off. */
	private loop(): void {
		if (!this.panels.root?.IsValid()) return;
		if (this.panels.root.enabled) {
			try {
				this.update();
			} catch (e) {
				$.Msg(`[MousePad] update failed: ${String(e)}`);
			}
		}
		$.Schedule(0, () => this.loop());
	}

	/** Current tick: the replay's own tick while one plays (it pauses, seeks and runs at its own timescale). */
	private currentTick(): { tick: number; paused: boolean } {
		let state = 0;
		try {
			state = MomentumReplayAPI.GetReplayState();
		} catch {}
		this.syncWatching(state !== 0);
		if (state !== 0) {
			return { tick: MomentumReplayAPI.GetReplayProgress().curtick, paused: state === 2 };
		}
		const interval = MomentumMovementAPI.GetTickInterval();
		return { tick: interval > 0 ? Math.round(MomentumMovementAPI.GetCurrentTime() / interval) : 0, paused: false };
	}

	private update() {
		const { tick, paused } = this.currentTick();
		const angles = MomentumPlayerAPI.GetAngles();
		const held = MomentumInputAPI.GetButtons();
		const buttons = held.physicalButtons | held.toggledButtons | held.forcedButtons;
		// +left turns left (yaw up), +right turns right; both or neither = no turning
		const turn = ((buttons & Button.LEFT) !== 0 ? 1 : 0) - ((buttons & Button.RIGHT) !== 0 ? 1 : 0);
		const interval = MomentumMovementAPI.GetTickInterval() || 0.01;

		const prev = this.prev;
		if (paused || (prev && tick === prev.tick)) {
			this.draw(tick);
			return;
		}
		this.prev = { yaw: angles.y, pitch: angles.x, tick, turn };
		if (!prev) return this.draw(tick);

		const dt = tick - prev.tick;
		const dYaw = normalizeAngle(angles.y - prev.yaw);
		const dPitch = angles.x - prev.pitch;
		if (dt < 0 || dt > MAX_TICK_GAP || Math.abs(dYaw) > TELEPORT_DEG || Math.abs(dPitch) > TELEPORT_DEG) {
			this.restart();
			this.prev = { yaw: angles.y, pitch: angles.x, tick, turn };
			return this.draw(tick);
		}

		// Learn the turnbind rate from samples where the same single key was held at both ends
		const seconds = dt * interval;
		if (turn !== 0 && turn === prev.turn) this.addEstimateSample(Math.abs(dYaw) / seconds);

		// The turnbind's share of this sample: half a sample's credit when the key changed in between (we only
		// see the buttons once per frame, so the press / release happened somewhere inside it)
		const turnShare = turn === prev.turn ? turn : (turn + prev.turn) / 2;
		const mouseYaw = dYaw - turnShare * this.yawspeed() * seconds;

		// Pad space: x right-positive (mouse right = yaw down), y down-positive (mouse pulled back = pitch down)
		const dx = -mouseYaw;
		const dy = this.invertY ? -dPitch : dPitch;
		this.move(dx, dy, seconds);
		this.trail.push({ x: this.pos.x, y: this.pos.y, tick, brk: this.nextBreak });
		this.nextBreak = false;
		this.draw(tick);
	}

	/** Apply a movement to the pad position, per the edge mode. */
	private move(dx: number, dy: number, seconds: number) {
		const halfW = this.widthDeg / 2;
		const halfH = halfW * this.aspectH();
		let { x, y } = this.pos;
		x += dx;
		y += dy;
		if (this.edgeMode === 'drift') {
			const k = Math.exp(-DRIFT_RATE * seconds);
			x *= k;
			y *= k;
			// Still keep it on the pad
			x = clamp(x, -halfW, halfW);
			y = clamp(y, -halfH, halfH);
		} else if (this.edgeMode === 'clamp') {
			x = clamp(x, -halfW, halfW);
			y = clamp(y, -halfH, halfH);
		} else {
			const wx = wrap(x, halfW);
			const wy = wrap(y, halfH);
			if (wx !== x || wy !== y) this.nextBreak = true; // don't draw a line across the pad
			x = wx;
			y = wy;
		}
		this.pos = { x, y };
	}

	/** Pad height / width (the degrees scale is the same on both axes). */
	private aspectH(): number {
		const c = this.panels.canvas;
		const w = c.actuallayoutwidth;
		const h = c.actuallayoutheight;
		return w > 0 && h > 0 ? h / w : 0.7;
	}

	private addEstimateSample(rate: number) {
		if (!(rate > 1) || rate > EST_MAX_RATE) return;
		const bin = Math.round(rate / EST_BIN);
		this.estBins.set(bin, (this.estBins.get(bin) ?? 0) + 1);
		this.estCount++;
		if (this.estCount < EST_MIN_SAMPLES) return;
		// Mode over a 3-bin window (frame-sampled angles jitter a little around the true rate), then the
		// count-weighted mean rate inside that window
		let best = -1;
		let bestCount = 0;
		for (const b of this.estBins.keys()) {
			const c = (this.estBins.get(b - 1) ?? 0) + (this.estBins.get(b) ?? 0) + (this.estBins.get(b + 1) ?? 0);
			if (c > bestCount) {
				bestCount = c;
				best = b;
			}
		}
		let sum = 0;
		for (let b = best - 1; b <= best + 1; b++) sum += (this.estBins.get(b) ?? 0) * b * EST_BIN;
		this.estimate = sum / bestCount;
	}

	/** deg/s turned by a held turnbind, and where that number came from (for the info label). */
	private yawspeedInfo(): { value: number; source: string } {
		if (this.yawspeedMode === 'manual') return { value: this.manualYawspeed, source: 'manual' };
		const local = GameInterfaceAPI.GetSettingFloat('cl_yawspeed');
		if (this.yawspeedMode === 'local' || !this.watching) return { value: local, source: 'cl_yawspeed' };
		if (this.estimate !== null) return { value: this.estimate, source: `auto, ${this.estCount} samples` };
		return { value: local, source: 'auto: no turnbinds yet, using cl_yawspeed' };
	}

	private yawspeed(): number {
		return this.yawspeedInfo().value;
	}

	private draw(tick: number) {
		const canvas = this.panels.canvas;
		if (!canvas?.IsValid()) return;
		const W = canvas.actuallayoutwidth / (canvas.actualuiscale_x || 1);
		const H = canvas.actuallayoutheight / (canvas.actualuiscale_y || 1);
		if (!(W > 0) || !(H > 0)) return;

		if (this.showInfo) {
			const { value, source } = this.yawspeedInfo();
			this.panels.info.text = `yawspeed ${Math.round(value)} (${source})`;
		}

		canvas.Clear('#00000000');
		const pxPerDeg = W / this.widthDeg;
		const cx = W / 2;
		const cy = H / 2;
		const toX = (x: number) => cx + x * pxPerDeg;
		const toY = (y: number) => cy + y * pxPerDeg;

		// Centre cross
		canvas.DrawLinePoints(2, [cx, 0, cx, H], 1, this.lineColor);
		canvas.DrawLinePoints(2, [0, cy, W, cy], 1, this.lineColor);

		// Drop trail points older than the trail length
		const interval = MomentumMovementAPI.GetTickInterval() || 0.01;
		const maxAge = this.trailSeconds / interval;
		let first = 0;
		while (first < this.trail.length && tick - this.trail[first].tick > maxAge) first++;
		if (first > 0) {
			this.trail.splice(0, first);
			if (this.trail.length > 0) this.trail[0].brk = true;
		}

		// Trail, oldest (faintest) to newest, in FADE_STEPS alpha groups; each group is split at breaks
		const n = this.trail.length;
		if (n >= 2 && maxAge > 0) {
			const groupSize = Math.max(2, Math.ceil(n / FADE_STEPS));
			for (let g = 0; g * groupSize < n - 1; g++) {
				// Overlap one point with the previous group so the line stays connected
				const start = g * groupSize;
				const end = Math.min(n - 1, start + groupSize);
				const color = withAlpha(this.trailColor, (end + 1) / n);
				let pts: number[] = [];
				const flush = () => {
					if (pts.length >= 4) canvas.DrawLinePoints(pts.length / 2, pts, 2, color);
					pts = [];
				};
				for (let i = start; i <= end; i++) {
					const p = this.trail[i];
					if (p.brk && i > start) flush();
					pts.push(toX(p.x), toY(p.y));
				}
				flush();
			}
		}

		// Current position
		const px = toX(this.pos.x);
		const py = toY(this.pos.y);
		const s = DOT_SIZE;
		canvas.DrawPoly(4, [px - s, py + s, px - s, py - s, px + s, py - s, px + s, py + s], this.dotColor);
	}
}

/** RegisterForUnhandledEvent that logs instead of throwing (an unknown event name would kill the whole module). */
function safeRegister(event: string, handler: (...args: any[]) => void) {
	try {
		$.RegisterForUnhandledEvent(event as any, handler);
	} catch (e) {
		$.Msg(`[MousePad] couldn't register ${event}: ${String(e)}`);
	}
}

function normalizeAngle(a: number): number {
	a %= 360;
	if (a > 180) a -= 360;
	else if (a < -180) a += 360;
	return a;
}

function clamp(v: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, v));
}

/** Wrap v into [-half, half). */
function wrap(v: number, half: number): number {
	if (half <= 0) return 0;
	const span = half * 2;
	return ((((v + half) % span) + span) % span) - half;
}

/** The colour with its alpha multiplied by `factor` (alpha kept short: long floats can trip the parser). */
function withAlpha(c: color, factor: number): color {
	try {
		const [r, g, b, a] = rgbaStringToTuple(c);
		return `rgba(${r}, ${g}, ${b}, ${clamp((a / 255) * factor, 0, 1).toFixed(3)})` as color;
	} catch {
		return c;
	}
}
