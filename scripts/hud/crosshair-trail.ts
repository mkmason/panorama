import { PanelHandler } from 'util/module-helpers';
import { CustomizerPropertyType, registerHUDCustomizerComponent } from 'common/hud-customizer';
import { rgbaStringToTuple } from 'util/colors';
import { Button } from 'common/buttons';

/**
 * Crosshair Trail
 * ===============
 * A pure-Panorama HUD element (same Frame pattern as Cat / Mousepad): a fading line behind the crosshair showing where
 * it pointed over the last moments. Each frame records the view direction (yaw / pitch); every recorded direction is
 * then projected into the CURRENT view, so the trail stays fixed in the world as you turn and ends at the crosshair.
 * Follows the spectate target / replay (GetAngles does). Full-screen and fixed in place like the DF HUDs.
 *
 * FOV: DefragAPI's frame state (hFov / vFov, aspect-scaled) when it's valid, otherwise GetFOV() treated as Source's
 * 4:3 horizontal FOV and widened for the screen aspect.
 */

const DEFAULT_TRAIL_S = 0.5;
const DEFAULT_THICKNESS = 2;
const DEFAULT_COLOR = 'rgba(255, 255, 255, 0.8)' as color;
const FADE_STEPS = 10; // trail drawn in this many alpha groups (one DrawLinePoints each)
const TELEPORT_DEG = 90; // deg between two frames: a teleport / reset / seek - drop the trail
const MIN_FORWARD = 0.05; // directions this close to (or behind) the view plane aren't drawn
const MAX_POINTS = 2000; // safety cap (very high fps with a long trail)

const DEFAULT_LEFT_COLOR = 'rgba(24, 150, 211, 0.9)' as color; // +moveleft held
const DEFAULT_RIGHT_COLOR = 'rgba(220, 116, 13, 0.9)' as color; // +moveright held
const DEFAULT_BOTH_COLOR = 'rgba(210, 50, 50, 0.9)' as color; // both held (overlap)

/** Strafe keys held when a point was recorded */
const enum Keys {
	NONE,
	LEFT,
	RIGHT,
	BOTH
}

interface TrailPoint {
	yaw: number; // deg
	pitch: number; // deg
	t: number; // ms (Date.now)
	brk: boolean; // don't connect to the previous point
	keys: Keys;
}

type Vec = [number, number, number];

@PanelHandler()
class CrosshairTrailHandler {
	readonly panels = {
		root: $<Panel>('#CrosshairTrail')!,
		canvas: $<UICanvas>('#CrosshairTrailCanvas')!
	};

	// Settings
	private trailSeconds = DEFAULT_TRAIL_S;
	private thickness = DEFAULT_THICKNESS;
	private color: color = DEFAULT_COLOR;
	private fade = true;
	private soft = true;
	private colorByKeys = true;
	private leftColor: color = DEFAULT_LEFT_COLOR;
	private rightColor: color = DEFAULT_RIGHT_COLOR;
	private bothColor: color = DEFAULT_BOTH_COLOR;

	private trail: TrailPoint[] = [];

	constructor() {
		registerHUDCustomizerComponent(this.panels.root, {
			name: 'Crosshair Trail',
			resizeX: false,
			resizeY: false,
			moveX: false,
			moveY: false,
			dynamicStyles: {
				trailSeconds: {
					name: 'Trail Length (s)',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) => (this.trailSeconds = Math.max(0, (value as number) ?? DEFAULT_TRAIL_S)),
					settingProps: { min: 0, max: 5, increment: 0.1 }
				},
				thickness: {
					name: 'Thickness',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) => (this.thickness = Math.max(1, (value as number) || DEFAULT_THICKNESS)),
					settingProps: { min: 1, max: 20, increment: 1 }
				},
				fade: {
					name: 'Fade Out',
					type: CustomizerPropertyType.CHECKBOX,
					callbackFunc: (_, value) => (this.fade = !!value)
				},
				soft: {
					name: 'Soft Edges',
					type: CustomizerPropertyType.CHECKBOX,
					callbackFunc: (_, value) => (this.soft = !!value)
				},
				colorByKeys: {
					name: 'Color by Strafe Keys',
					tooltip:
						'Colors each part of the trail by the strafe keys held while the crosshair moved there. With none held it uses the Trail Color.',
					type: CustomizerPropertyType.CHECKBOX,
					callbackFunc: (_, value) => (this.colorByKeys = !!value)
				},
				colors: {
					name: $.Localize('#Customizer_Colors'),
					type: CustomizerPropertyType.NONE,
					expandable: true,
					children: [
						{ styleID: 'trailColor' },
						{ styleID: 'leftColor' },
						{ styleID: 'rightColor' },
						{ styleID: 'bothColor' }
					]
				},
				trailColor: {
					name: 'Trail Color (no strafe key)',
					type: CustomizerPropertyType.COLOR_PICKER,
					callbackFunc: (_, value) => (this.color = value as color)
				},
				leftColor: {
					name: 'Left Key Color',
					type: CustomizerPropertyType.COLOR_PICKER,
					callbackFunc: (_, value) => (this.leftColor = value as color)
				},
				rightColor: {
					name: 'Right Key Color',
					type: CustomizerPropertyType.COLOR_PICKER,
					callbackFunc: (_, value) => (this.rightColor = value as color)
				},
				bothColor: {
					name: 'Both Keys Color',
					type: CustomizerPropertyType.COLOR_PICKER,
					callbackFunc: (_, value) => (this.bothColor = value as color)
				}
			},
			postInit: () => {
				this.panels.canvas.SetMaxDrawCommands(512); // fade groups x key-color runs
				this.loop();
			}
		});
	}

	/** Per-frame driver (a plain HUD panel gets no think event). Clears the trail while the element is off. */
	private loop(): void {
		if (!this.panels.root?.IsValid()) return;
		if (this.panels.root.enabled) {
			try {
				this.update();
			} catch (e) {
				$.Msg(`[CrosshairTrail] update failed: ${String(e)}`);
			}
		} else if (this.trail.length > 0) {
			this.trail = [];
		}
		$.Schedule(0, () => this.loop());
	}

	private update() {
		const now = Date.now();
		const angles = MomentumPlayerAPI.GetAngles();
		const yaw = angles.y;
		const pitch = angles.x;
		const held = MomentumInputAPI.GetButtons();
		const buttons = held.physicalButtons | held.toggledButtons;
		const left = (buttons & Button.MOVELEFT) !== 0;
		const right = (buttons & Button.MOVERIGHT) !== 0;
		const keys = left ? (right ? Keys.BOTH : Keys.LEFT) : right ? Keys.RIGHT : Keys.NONE;

		// Record this frame's direction (a new point only when the view moved, so a still view doesn't pile them up)
		const last = this.trail.at(-1);
		if (!last || last.yaw !== yaw || last.pitch !== pitch) {
			const jump =
				last &&
				(Math.abs(normalizeAngle(yaw - last.yaw)) > TELEPORT_DEG ||
					Math.abs(pitch - last.pitch) > TELEPORT_DEG);
			if (jump) this.trail = [];
			this.trail.push({ yaw, pitch, t: now, brk: false, keys });
		} else {
			last.t = now; // still looking the same way: keep the newest point fresh
		}

		// Age out old points
		const maxAge = this.trailSeconds * 1000;
		let first = 0;
		while (first < this.trail.length && now - this.trail[first].t > maxAge) first++;
		if (this.trail.length - first > MAX_POINTS) first = this.trail.length - MAX_POINTS;
		if (first > 0) this.trail.splice(0, first);

		this.draw(yaw, pitch, now, maxAge);
	}

	/** Half FOVs (radians) for the projection. */
	private halfFovs(W: number, H: number): { h: number; v: number } {
		try {
			const state = DefragAPI.GetHUDFrameState();
			if (state?.valid && state.hFov > 0 && state.vFov > 0)
				return { h: deg2rad(state.hFov) / 2, v: deg2rad(state.vFov) / 2 };
		} catch {}
		// Source: the FOV setting is horizontal at 4:3, widened for wider screens; vertical comes from the 4:3 height
		const fov = MomentumPlayerAPI.GetFOV() || 90;
		const t = Math.tan(deg2rad(fov) / 2);
		return { h: Math.atan(t * ((W / H) * 0.75)), v: Math.atan(t * 0.75) };
	}

	private draw(yaw: number, pitch: number, now: number, maxAge: number) {
		const canvas = this.panels.canvas;
		if (!canvas?.IsValid()) return;
		const W = canvas.actuallayoutwidth / (canvas.actualuiscale_x || 1);
		const H = canvas.actuallayoutheight / (canvas.actualuiscale_y || 1);
		canvas.Clear('#00000000');
		if (!(W > 0) || !(H > 0) || this.trail.length < 2 || maxAge <= 0) return;

		// Current view basis (Source AngleVectors with no roll)
		const fwd = direction(yaw, pitch);
		const sy = Math.sin(deg2rad(yaw));
		const cy = Math.cos(deg2rad(yaw));
		const sp = Math.sin(deg2rad(pitch));
		const cp = Math.cos(deg2rad(pitch));
		const right: Vec = [sy, -cy, 0];
		const up: Vec = [sp * cy, sp * sy, cp];

		const fov = this.halfFovs(W, H);
		const sx = W / 2 / Math.tan(fov.h);
		const sv = H / 2 / Math.tan(fov.v);

		// Project every point; null = behind the view / too far off-screen (breaks the line)
		const pts = this.trail.map((p) => {
			const d = direction(p.yaw, p.pitch);
			const f = dot(d, fwd);
			if (f < MIN_FORWARD) return null;
			return {
				x: W / 2 + (dot(d, right) / f) * sx,
				y: H / 2 - (dot(d, up) / f) * sv,
				age: now - p.t,
				brk: p.brk,
				keys: p.keys
			};
		});

		// Segment i-1 -> i takes the colour of point i's keys (held while moving there) and the fade step of its age.
		// Consecutive segments with the same colour and step become one polyline (one draw call).
		let line: number[] = [];
		let lineStyle = '';
		let lineColor = this.color;
		const flush = () => {
			if (line.length >= 4) {
				if (this.soft) canvas.DrawSoftLinePoints(line.length / 2, line, this.thickness, 1, lineColor);
				else canvas.DrawLinePoints(line.length / 2, line, this.thickness, lineColor);
			}
			line = [];
			lineStyle = '';
		};
		for (let i = 1; i < pts.length; i++) {
			const a = pts[i - 1];
			const b = pts[i];
			if (!a || !b || b.brk) {
				flush();
				continue;
			}
			const keys = this.colorByKeys ? b.keys : Keys.NONE;
			const step = this.fade ? Math.ceil((1 - b.age / maxAge) * FADE_STEPS) : FADE_STEPS;
			const style = `${keys}:${step}`;
			if (style !== lineStyle) {
				flush();
				lineStyle = style;
				lineColor = withAlpha(this.keyColor(keys), step / FADE_STEPS);
				line.push(a.x, a.y); // start at the previous point so runs join up
			}
			line.push(b.x, b.y);
		}
		flush();
	}

	private keyColor(keys: Keys): color {
		switch (keys) {
			case Keys.LEFT:
				return this.leftColor;
			case Keys.RIGHT:
				return this.rightColor;
			case Keys.BOTH:
				return this.bothColor;
			default:
				return this.color;
		}
	}
}

function deg2rad(d: number): number {
	return (d * Math.PI) / 180;
}

/** Source view direction for yaw / pitch (deg); pitch positive = looking down. */
function direction(yaw: number, pitch: number): Vec {
	const y = deg2rad(yaw);
	const p = deg2rad(pitch);
	return [Math.cos(p) * Math.cos(y), Math.cos(p) * Math.sin(y), -Math.sin(p)];
}

function dot(a: Vec, b: Vec): number {
	return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalizeAngle(a: number): number {
	a %= 360;
	if (a > 180) a -= 360;
	else if (a < -180) a += 360;
	return a;
}

/** The colour with its alpha multiplied by `factor` (alpha kept short: long floats can trip the parser). */
function withAlpha(c: color, factor: number): color {
	try {
		const [r, g, b, a] = rgbaStringToTuple(c);
		const alpha = Math.min(1, Math.max(0, (a / 255) * factor));
		return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})` as color;
	} catch {
		return c;
	}
}
