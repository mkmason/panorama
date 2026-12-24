import { PanelHandler } from 'util/module-helpers';
import { Button } from 'common/buttons';
import { GamemodeCategory, GamemodeCategoryToGamemode } from 'common/web/enums/gamemode.enum';
import { CustomizerPropertyType, registerHUDCustomizerComponent } from 'common/hud-customizer';
import { rgbaStringToTuple } from 'util/colors';
import { StrafeOffsetTracker } from 'common/strafe-offset-tracker';

/**
 * Strafe Offsets (a.k.a. sync trainer). Shows a history of your key↔mouse timing at each strafe
 * keyswitch: whether you pressed the new strafe key EARLY or LATE relative to when your mouse actually
 * changed turning direction. Each keyswitch is one bar, growing UP for late / DOWN for early from a
 * centre "perfect" line; magnitude is the offset in ticks. The timing itself is in common/strafe-offset-tracker.ts.
 *
 * Reference concept: spicy/strafe-analyzer SyncTrainer — "displays a history of previous keyswitches
 * (shows if you pressed your keys late or early compared to your mouse direction)".
 */

const DEFAULT_HISTORY = 15;
const DEFAULT_MAX_OFFSET = 8; // ticks that map to the full up/down extent
const DEFAULT_PERFECT = 1; // |offset| ≤ this (ticks) counts as perfect
const SIZE_CHECK_FRAMES = 30; // layout reads aren't free, so the canvas size is only checked this often

const DEFAULT_LATE_COLOR = 'rgba(220, 116, 13, 1)' as color; // pressed key too late
const DEFAULT_EARLY_COLOR = 'rgba(24, 150, 211, 1)' as color; // pressed key too early
const DEFAULT_PERFECT_COLOR = 'rgba(21, 152, 86, 1)' as color; // on time
const DEFAULT_LINE_COLOR = 'rgba(255, 255, 255, 0.5)' as color; // centre + top/bottom lines

// Faint grid line at each 1-tick interval (drawn behind the bars so magnitudes read at a glance).
const GRID_MIN_TICK_PX = 3; // skip the grid when 1-tick rows fall closer than this (too dense to read)
const GRID_THICKNESS = 1; // thin, faint lines (the solid centre/bounds are 2px in the full line colour)
const GRID_ALPHA_FACTOR = 0.5; // grid lines are this fraction of the line colour's alpha (fainter)

@PanelHandler()
class StrafeOffset {
	readonly panels = {
		cp: $.GetContextPanel<MomHudStrafeSync>(),
		canvas: $<UICanvas>('#OffsetCanvas'),
		text: $<Label>('#OffsetText')
	};

	// Customizable
	historyLength = DEFAULT_HISTORY;
	maxOffset = DEFAULT_MAX_OFFSET;
	perfectThreshold = DEFAULT_PERFECT;
	lateColor: color = DEFAULT_LATE_COLOR;
	earlyColor: color = DEFAULT_EARLY_COLOR;
	perfectColor: color = DEFAULT_PERFECT_COLOR;
	lineColor: color = DEFAULT_LINE_COLOR;
	showText = true;

	readonly tracker = new StrafeOffsetTracker();
	history: number[] = []; // offsets in ticks, oldest first; >0 late, <0 early
	dirty = true; // the canvas keeps what was drawn, so it's only redrawn when something changed
	sizeCheckIn = 0;
	width = 0;
	height = 0;

	constructor() {
		// The C++ MomHudStrafeSync panel we repurpose gates its own visibility on the legacy convar
		// `mom_hud_strafesync_draw`, which ships as 0 — THAT is what made the base an "old disabled hud":
		// C++ forces the panel invisible regardless of our layout, so no bars/lines/text ever paint even
		// though the self-scheduled update loop runs and logs. Force it on so the panel is allowed to
		// render; the customizer's `enabled` toggle then governs actual show/hide. Re-applied on every
		// (re)load, since `panorama_reload` re-runs this constructor but does NOT re-read cfg/config.cfg.
		try {
			GameInterfaceAPI.ConsoleCommand('mom_hud_strafesync_draw 1');
		} catch {}

		registerHUDCustomizerComponent($.GetContextPanel(), {
			name: $.Localize('#Customizer_Strafe_Offset_Name'),
			resizeX: true,
			resizeY: true, // both axes resizable; the graph fills the customizer-set panel height
			gamemode: [
				...GamemodeCategoryToGamemode.get(GamemodeCategory.BHOP),
				...GamemodeCategoryToGamemode.get(GamemodeCategory.SURF),
				...GamemodeCategoryToGamemode.get(GamemodeCategory.CLIMB)
			],
			dynamicStyles: {
				historyLength: {
					name: $.Localize('#Customizer_Strafe_Offset_HistoryLength'),
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) => {
						this.historyLength = Math.max(2, Math.round(value ?? DEFAULT_HISTORY));
						this.dirty = true;
					},
					settingProps: { min: 1, max: 50, increment: 1 }
				},
				maxOffset: {
					name: $.Localize('#Customizer_Strafe_Offset_MaxOffset'),
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) => {
						this.maxOffset = Math.max(1, value ?? DEFAULT_MAX_OFFSET);
						this.dirty = true;
					},
					settingProps: { min: 1, max: 50, increment: 1 }
				},
				perfectThreshold: {
					name: $.Localize('#Customizer_Strafe_Offset_PerfectThreshold'),
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) => {
						this.perfectThreshold = Math.max(0, value ?? DEFAULT_PERFECT);
						this.dirty = true;
					},
					settingProps: { min: 0, max: 10, increment: 1 }
				},
				showText: {
					name: $.Localize('#Customizer_Strafe_Offset_ShowText'),
					type: CustomizerPropertyType.CHECKBOX,
					callbackFunc: (_, value) => {
						this.showText = value;
						if (this.panels.text) this.panels.text.visible = value;
					}
				},
				colors: {
					name: $.Localize('#Customizer_Colors'),
					type: CustomizerPropertyType.NONE,
					expandable: true,
					children: [
						{ styleID: 'lateColor' },
						{ styleID: 'earlyColor' },
						{ styleID: 'perfectColor' },
						{ styleID: 'lineColor' },
						{ styleID: 'backgroundColor' }
					]
				},
				lateColor: {
					name: $.Localize('#Customizer_Strafe_Offset_LateColor'),
					type: CustomizerPropertyType.COLOR_PICKER,
					callbackFunc: (_, value) => {
						this.lateColor = value as color;
						this.dirty = true;
					}
				},
				earlyColor: {
					name: $.Localize('#Customizer_Strafe_Offset_EarlyColor'),
					type: CustomizerPropertyType.COLOR_PICKER,
					callbackFunc: (_, value) => {
						this.earlyColor = value as color;
						this.dirty = true;
					}
				},
				perfectColor: {
					name: $.Localize('#Customizer_Strafe_Offset_PerfectColor'),
					type: CustomizerPropertyType.COLOR_PICKER,
					callbackFunc: (_, value) => {
						this.perfectColor = value as color;
						this.dirty = true;
					}
				},
				lineColor: {
					name: $.Localize('#Customizer_Strafe_Offset_LineColor'),
					type: CustomizerPropertyType.COLOR_PICKER,
					callbackFunc: (_, value) => {
						this.lineColor = value as color;
						this.dirty = true;
					}
				},
				backgroundColor: {
					name: $.Localize('#Customizer_BackgroundColor'),
					type: CustomizerPropertyType.COLOR_PICKER,
					targetPanel: '.strafeoffset__area',
					styleProperty: 'backgroundColor'
				}
			},
			postInit: () => {
				if (this.panels.text) this.panels.text.visible = this.showText;
				this.panels.canvas?.SetMaxDrawCommands(512); // bars + solid lines + one faint line per tick interval
				// MomHudStrafeSync doesn't dispatch HudProcessInput to us, so drive updates ourselves.
				this.loop();
			}
		});
	}

	/** Per-frame driver (self-scheduled since HudProcessInput isn't dispatched to this panel). */
	loop() {
		if (!this.panels.canvas?.IsValid()) return; // panel destroyed (map unload / reload) → stop looping
		if (this.panels.cp.enabled) {
			try {
				this.onUpdate();
			} catch {
				// not in a live gameplay state yet (APIs unavailable) — just keep looping
			}
		} else {
			this.tracker.reset();
			this.sizeCheckIn = 0;
			this.dirty = true;
		}
		$.Schedule(0, () => this.loop());
	}

	onUpdate() {
		const interval = MomentumMovementAPI.GetTickInterval();
		if (interval > 0) {
			// GetCurrentTime is continuous frame time, inputs count per tick
			const tick = Math.floor(MomentumMovementAPI.GetCurrentTime() / interval);
			const held = MomentumInputAPI.GetButtons();
			const buttons = held.physicalButtons | held.toggledButtons;
			const right = (buttons & Button.MOVERIGHT) !== 0;
			const left = (buttons & Button.MOVELEFT) !== 0;
			const keyDir = right === left ? 0 : right ? 1 : -1; // both or neither → 0 (transient)
			const offset = this.tracker.update(tick, MomentumPlayerAPI.GetAngles().y, keyDir);
			if (offset !== null) this.record(offset);
		}

		if (--this.sizeCheckIn <= 0) {
			this.sizeCheckIn = SIZE_CHECK_FRAMES;
			const canvas = this.panels.canvas;
			const width = canvas.actuallayoutwidth / canvas.actualuiscale_x;
			const height = canvas.actuallayoutheight / canvas.actualuiscale_y;
			if (width !== this.width || height !== this.height) {
				this.width = width;
				this.height = height;
				this.dirty = true;
			}
		}
		if (this.dirty) this.draw();
	}

	/** Store one keyswitch offset (whole ticks) and update the readout. */
	record(offsetTicks: number) {
		this.history.push(offsetTicks);
		this.dirty = true;
		this.updateText(offsetTicks);
	}

	updateText(latest: number) {
		const el = this.panels.text;
		if (!el || !this.showText) return;
		const rounded = Math.round(latest);
		if (Math.abs(rounded) <= this.perfectThreshold) {
			el.text = 'Perfect';
			this.setColor(el, this.perfectColor);
		} else if (rounded > 0) {
			el.text = `Late ${rounded}t`;
			this.setColor(el, this.lateColor);
		} else {
			el.text = `Early ${-rounded}t`;
			this.setColor(el, this.earlyColor);
		}
	}

	colorFor(offset: number): color {
		if (Math.abs(offset) <= this.perfectThreshold) return this.perfectColor;
		return offset > 0 ? this.lateColor : this.earlyColor;
	}

	/** Return `c` with its alpha scaled by `factor` (used for the fainter dotted grid lines). */
	dim(c: color, factor: number): color {
		try {
			const [r, g, b, a] = rgbaStringToTuple(c); // a is 0..255
			const alpha = Math.max(0, Math.min(1, (a / 255) * factor));
			// Keep the alpha short — a long float (0.2007843…) can trip the colour parser and draw nothing.
			return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})` as color;
		} catch {
			return c;
		}
	}

	/** Draw the offset history: one bar per keyswitch, up = late / down = early from a centre line. */
	draw() {
		const canvas = this.panels.canvas;
		if (!canvas?.IsValid()) return;

		const W = this.width;
		const H = this.height;
		if (!(W > 0) || !(H > 0)) {
			this.sizeCheckIn = 0; // not laid out yet: look again next frame
			return;
		}
		this.dirty = false;

		canvas.Clear('#00000000');

		const n = this.historyLength;
		if (this.history.length > n) this.history.splice(0, this.history.length - n);
		const slot = W / n;
		const barW = slot * 0.7; // gaps between discrete keyswitch bars
		const midY = H / 2;
		const half = H / 2;

		// Faint grid line at each 1-tick interval, behind the bars — one thin FULL-WIDTH line per whole
		// tick of offset, so you can read a bar's magnitude at a glance. (A dotted line meant dozens of
		// tiny DrawLinePoints per row and tanked the frame rate; one solid line each is ~free.) Rows are
		// `half / maxOffset` px apart; skipped when that's too tight to be legible. Interior ticks only:
		// ±maxOffset are the solid bound lines and 0 is the solid centre line, both drawn below.
		const tickPx = half / this.maxOffset;
		if (tickPx >= GRID_MIN_TICK_PX) {
			const gridColor = this.dim(this.lineColor, GRID_ALPHA_FACTOR);
			for (let k = 1; k < this.maxOffset; k++) {
				const dy = k * tickPx;
				canvas.DrawLinePoints(2, [0, midY - dy, W, midY - dy], GRID_THICKNESS, gridColor); // late (above)
				canvas.DrawLinePoints(2, [0, midY + dy, W, midY + dy], GRID_THICKNESS, gridColor); // early (below)
			}
		}

		// Bars next, newest at the right edge.
		const len = this.history.length;
		for (let i = 0; i < len; i++) {
			const offset = this.history[i];
			const slotIndex = n - len + i; // right-align
			const cx = (slotIndex + 0.5) * slot;
			const x0 = cx - barW / 2;
			const x1 = cx + barW / 2;

			const fr = Math.max(-1, Math.min(1, offset / this.maxOffset)); // signed, -1..1
			const yTip = midY - fr * half; // +offset (late) ⇒ up
			const col = this.colorFor(offset);

			// Quad between the centre line and the tip. DrawPoly is winding-sensitive (it culls the
			// reverse order), so trace EVERY bar with the same top→bottom winding — otherwise downward
			// (early) bars, whose tip is below the centre, wind the opposite way and never paint. Normalise
			// to [yTop, yBot] so up (late) and down (early) bars both render.
			const yTop = Math.min(midY, yTip);
			const yBot = Math.max(midY, yTip);
			canvas.DrawPoly(4, [x0, yBot, x0, yTop, x1, yTop, x1, yBot], col);
		}

		// Top / bottom bound lines + centre "perfect" line, drawn on top of the bars and grid.
		const hline = (y: number) => canvas.DrawLinePoints(2, [0, y, W, y], 2, this.lineColor);
		hline(1); // top
		hline(H - 1); // bottom
		hline(midY); // centre = perfect
	}

	setColor(panel: GenericPanel, c: color) {
		try {
			panel.style.color = c;
		} catch {}
	}
}
