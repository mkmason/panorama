import { PanelHandler } from 'util/module-helpers';
import * as MomMath from 'util/math';
import { rgbaStringLerp } from 'util/colors';
import { GamemodeCategory, GamemodeCategoryToGamemode } from 'common/web/enums/gamemode.enum';
import { CustomizerPropertyType, registerHUDCustomizerComponent } from 'common/hud-customizer';
import { ColorPair, SyncColors } from 'common/sync-colors';

/**
 * Strafe Graph
 * ============
 * A pure-Panorama HUD element (same Frame pattern as Mousepad): a scrolling history of turn speed against the optimal
 * turn speed, coloured by speed gain. Over the optimal line = turning too fast, under it = too slow.
 *
 * Performance: the history is never redrawn while it scrolls. A UICanvas keeps what was drawn until Clear(), so:
 *  - two canvases ("tiles"), each as long as the graph, sit end to end. A new column is drawn ONCE into the newest
 *    tile, then both tiles are slid along with a transform. When a tile is full, the one that scrolled out of view is
 *    cleared and reused. The cost per update is the same for 50 ticks of history as for 500.
 *  - samples are taken once per game tick, not per frame. Other frames only compare a tick number.
 *  - ticks that would be thinner than "Minimum Column Width" share a column, so long histories draw fewer of them.
 *  - the border, background and flat optimal line are plain panels, which cost nothing while nothing changes.
 *  - once everything in view is identical (standing still), nothing is touched until something changes.
 * Only a changed setting or size redraws the lot (rebuild()).
 */

const RING_SIZE = 2048; // samples kept; must hold two tiles of the longest history (see layoutTiles)
const MAX_HISTORY = 500; // ticks
const MAX_AVERAGING = 20; // ticks
const MAX_CATCH_UP = 4; // ticks one frame can fill in when the framerate is below the tickrate
const SIZE_CHECK_FRAMES = 60; // layout reads aren't free, so the size is only checked this often
const DISABLED_POLL_S = 0.25; // how often to look whether a disabled graph was enabled again
const MIN_VISIBLE_PX = 0.5; // columns shorter than this aren't drawn

const DYN_MIN_SCALE = 1.05; // dynamic optimal line at rest: 1 / 1.05 = ~95% of the height
const DYN_MAX_SCALE = 4; // ... and at DYN_MAX_SPEED and above: 25%
const DYN_MAX_SPEED = 2500;

const STATS = ['Jump', 'Speed', 'Yaw', 'Gain'] as const;
type Stat = (typeof STATS)[number];

enum Orientation {
	HORIZONTAL = 'horizontal', // time runs left to right, values grow upwards
	VERTICAL = 'vertical' // time runs top to bottom, values grow to the right
}

enum GraphStyle {
	AREA = 'area',
	BARS = 'bars',
	LINE = 'line'
}

enum OptimalLine {
	FLAT = 'flat', // fixed scale, so the line is level
	DYNAMIC = 'dynamic', // the scale follows speed, so the line sinks as you go faster
	HIDDEN = 'hidden' // flat scale without the line
}

const clamp = (x: number, min: number, max: number) => Math.min(Math.max(x, min), max);
const finite = (x: number) => (Number.isFinite(x) ? x : 0);

@PanelHandler()
class StrafeGraphHandler {
	readonly panels = {
		root: $<Panel>('#StrafeGraph')!,
		frame: $<Panel>('#StrafeGraphFrame')!,
		plot: $<Panel>('#StrafeGraphPlot')!,
		tiles: [$<UICanvas>('#StrafeGraphTile0')!, $<UICanvas>('#StrafeGraphTile1')!],
		optimal: $<Panel>('#StrafeGraphOptimal')!,
		stats: $<Panel>('#StrafeGraphStats')!
	};

	// Settings
	private graphStyle = GraphStyle.AREA;
	private orientation = Orientation.HORIZONTAL;
	private optimalLine = OptimalLine.FLAT;
	private history = 100; // ticks across the graph
	private range = 2; // top of the graph as a multiple of the optimal turn speed (flat scale)
	private lineWidth = 2;
	private optimalColor = 'rgba(255, 255, 255, 0.5)' as color;
	private minColumnPx = 2;
	private refreshMs = 0; // 0 = every tick
	private averaging = 5; // ticks
	private minSpeed = 200;
	private colorByGain = true;
	private plainColor: ColorPair = SyncColors.NEUTRAL;
	private readonly colors: Record<string, ColorPair> = { ...SyncColors }; // copied, the customizer replaces entries
	private colorStats = true;
	private fontColor = 'rgba(255, 255, 255, 1)' as color;
	private readonly shownStats: Record<Stat, boolean> = { Jump: true, Speed: true, Yaw: true, Gain: true };

	// Samples, one per tick. Sample i lives at i % RING_SIZE.
	private readonly ratios = new Float32Array(RING_SIZE); // actual / optimal turn speed
	private readonly speeds = new Float32Array(RING_SIZE);
	private readonly gains = new Float32Array(RING_SIZE); // actual / ideal speed gain
	private sampleCount = RING_SIZE; // starts as a full history of zeros
	private drawnCount = RING_SIZE; // samples already turned into columns
	private readonly rawRatios = new Float32Array(MAX_AVERAGING); // unsmoothed, for the averaging window
	private readonly rawGains = new Float32Array(MAX_AVERAGING);
	private lastTick = -1;

	// Layout, set by layoutTiles(). All lengths in logical px.
	private plotW = 0;
	private plotH = 0;
	private uiScale = 1;
	private timeLen = 0; // graph length along the time axis
	private valueLen = 0; // ... and along the value axis
	private group = 1; // samples per column
	private columnPx = 1; // a whole number of physical pixels, so neighbouring columns never blend into seams
	private tileColumns = 1; // columns per tile

	// Drawing state
	private columnCount = 0; // columns drawn since the last rebuild; column c is in tile floor(c / tileColumns) % 2
	private lastValue = 0; // previous column's value / optimal line in px, and its colour
	private lastOptimal = 0;
	private lastColor: ColorPair = SyncColors.NEUTRAL;
	private unchanged = 0; // identical columns in a row
	private dirty = true; // a setting changed: redraw everything
	private sizeCheckIn = 0;
	private lastDraw = 0;

	// Reused so drawing a column doesn't allocate
	private readonly quad: number[] = [0, 0, 0, 0, 0, 0, 0, 0];
	private readonly quadColors: string[] = ['', '', '', ''];
	private readonly segment: number[] = [0, 0, 0, 0];

	constructor() {
		const redraw = () => (this.dirty = true);
		const gainColor = (key: string, name: string) => ({
			name,
			type: CustomizerPropertyType.GRADIENT_PICKER as const,
			callbackFunc: (_: GenericPanel, value: unknown) => {
				this.colors[key] = value as ColorPair;
				redraw();
			},
			onChanged: () => this.updateStats()
		});
		const statToggle = (stat: Stat, name: string) => ({
			name,
			type: CustomizerPropertyType.CHECKBOX as const,
			callbackFunc: (_: GenericPanel, value: unknown) => (this.shownStats[stat] = !!value),
			onChanged: () => this.updateStats()
		});

		registerHUDCustomizerComponent(this.panels.root, {
			name: 'Strafe Graph',
			description:
				'Scrolling history of your turn speed against the optimal turn speed, colored by speed gain. Over the line is too fast, under it too slow.',
			resizeX: true,
			resizeY: true,
			gamemode: [
				...GamemodeCategoryToGamemode.get(GamemodeCategory.SURF),
				...GamemodeCategoryToGamemode.get(GamemodeCategory.BHOP),
				...GamemodeCategoryToGamemode.get(GamemodeCategory.CLIMB)
			],
			unhandledEvents: { event: 'OnJumpStarted', callbackFn: () => this.updateStats() },
			dynamicStyles: {
				graphStyle: {
					name: 'Graph Style',
					type: CustomizerPropertyType.DROPDOWN,
					options: [
						{ label: 'Area', value: GraphStyle.AREA },
						{ label: 'Bars', value: GraphStyle.BARS },
						{ label: 'Line', value: GraphStyle.LINE }
					],
					callbackFunc: (_, value) => {
						this.graphStyle = value as GraphStyle;
						redraw();
					}
				},
				orientation: {
					name: 'Orientation',
					type: CustomizerPropertyType.DROPDOWN,
					options: [
						{ label: 'Horizontal', value: Orientation.HORIZONTAL },
						{ label: 'Vertical', value: Orientation.VERTICAL }
					],
					callbackFunc: (_, value) => {
						this.orientation = value as Orientation;
						redraw();
					}
				},
				optimalLine: {
					name: 'Optimal Line',
					tooltip:
						'Flat: a level line, everything is relative to it. Dynamic: the line sinks as you go faster, like the optimal turn speed does.',
					type: CustomizerPropertyType.DROPDOWN,
					options: [
						{ label: 'Flat', value: OptimalLine.FLAT },
						{ label: 'Dynamic', value: OptimalLine.DYNAMIC },
						{ label: 'Hidden', value: OptimalLine.HIDDEN }
					],
					children: [
						{ styleID: 'range', showWhen: [OptimalLine.FLAT, OptimalLine.HIDDEN] },
						{ styleID: 'optimalColor', showWhen: [OptimalLine.FLAT, OptimalLine.DYNAMIC] }
					],
					callbackFunc: (_, value) => {
						this.optimalLine = value as OptimalLine;
						redraw();
					}
				},
				// NumberEntry clamps on every keystroke, so a higher min would make multi-digit values impossible to
				// type. The callbacks clamp to the real range instead.
				range: {
					name: 'Range (% of optimal)',
					tooltip: 'Turn speed at the top of the graph. 200% puts the optimal line halfway up.',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) => {
						this.range = clamp((value as number) / 100 || 2, 1.05, 5);
						redraw();
					},
					settingProps: { min: 1, max: 500, increment: 5 }
				},
				optimalColor: {
					name: 'Optimal Line Color',
					type: CustomizerPropertyType.COLOR_PICKER,
					callbackFunc: (_, value) => {
						this.optimalColor = value as color;
						this.panels.optimal.style.backgroundColor = value as color;
						redraw();
					}
				},
				history: {
					name: 'History (ticks)',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) => {
						this.history = clamp(Math.round(value as number) || 100, 10, MAX_HISTORY);
						redraw();
					},
					settingProps: { min: 1, max: MAX_HISTORY, increment: 10 }
				},
				lineWidth: {
					name: 'Line Width',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) => {
						this.lineWidth = clamp((value as number) || 2, 1, 10);
						redraw();
					},
					settingProps: { min: 1, max: 10, increment: 1 }
				},
				averagingWindow: {
					name: $.Localize('#Customizer_Strafe_Trainer_AveragingWindow'),
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) =>
						(this.averaging = clamp(Math.round(value as number) || 1, 1, MAX_AVERAGING)),
					settingProps: { min: 1, max: MAX_AVERAGING }
				},
				minSpeed: {
					name: $.Localize('#Customizer_Strafe_Trainer_MinSpeed'),
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) => (this.minSpeed = value as number)
				},
				performance: {
					name: 'Performance',
					type: CustomizerPropertyType.NONE,
					expandable: true,
					children: [{ styleID: 'refreshRate' }, { styleID: 'minColumnWidth' }]
				},
				refreshRate: {
					name: 'Update Rate',
					tooltip: 'How often the graph moves. Every tick is still recorded at the lower rates.',
					type: CustomizerPropertyType.DROPDOWN,
					options: [
						{ label: 'Every tick', value: 'tick' },
						{ label: '60 per second', value: '60' },
						{ label: '30 per second', value: '30' }
					],
					callbackFunc: (_, value) => (this.refreshMs = value === 'tick' ? 0 : 1000 / Number(value) || 0)
				},
				minColumnWidth: {
					name: 'Minimum Column Width (px)',
					tooltip: 'Ticks thinner than this are averaged into one column. Higher means less to draw.',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_, value) => {
						this.minColumnPx = clamp((value as number) || 2, 1, 10);
						redraw();
					},
					settingProps: { min: 1, max: 10, increment: 1 }
				},
				showLabels: {
					name: $.Localize('#Customizer_ShowLabels'),
					type: CustomizerPropertyType.NONE,
					expandable: true,
					children: [
						{ styleID: 'showJumpCount' },
						{ styleID: 'showTakeoffSpeed' },
						{ styleID: 'showYawRatio' },
						{ styleID: 'showGain' },
						{ styleID: 'colorStats' },
						{ styleID: 'statsPosition' }
					]
				},
				showJumpCount: statToggle('Jump', $.Localize('#Customizer_Strafe_Trainer_ShowJumpCount')),
				showTakeoffSpeed: statToggle('Speed', $.Localize('#Customizer_ShowTakeoffSpeed')),
				showYawRatio: statToggle('Yaw', $.Localize('#Customizer_ShowYawRatio')),
				showGain: statToggle('Gain', $.Localize('#Customizer_ShowGain')),
				colorStats: {
					name: $.Localize('#Customizer_Strafe_Trainer_ColorStats'),
					type: CustomizerPropertyType.CHECKBOX,
					callbackFunc: (_, value) => (this.colorStats = !!value),
					onChanged: () => this.updateStats()
				},
				statsPosition: {
					name: 'Label Position',
					type: CustomizerPropertyType.DROPDOWN,
					options: [
						{ label: 'Above', value: 'above' },
						{ label: 'Below', value: 'below' }
					],
					callbackFunc: (_, value) => {
						this.panels.root.style.flowChildren = value === 'below' ? 'up' : 'down';
					}
				},
				fontStyling: {
					name: $.Localize('#Customizer_FontStyling'),
					type: CustomizerPropertyType.NONE,
					expandable: true,
					children: [{ styleID: 'font' }, { styleID: 'fontSize' }, { styleID: 'fontColor' }]
				},
				font: {
					name: $.Localize('#Customizer_Font'),
					type: CustomizerPropertyType.FONT_PICKER,
					targetPanel: ['.strafegraph__caption', '.strafegraph__value'],
					styleProperty: 'fontFamily',
					valueFn: (value) => `"${value}"`
				},
				fontSize: {
					name: $.Localize('#Customizer_FontSize'),
					type: CustomizerPropertyType.NUMBER_ENTRY,
					targetPanel: '.strafegraph__value',
					styleProperty: 'fontSize',
					valueFn: (value) => `${value}px`
				},
				fontColor: {
					name: $.Localize('#Customizer_FontColor'),
					type: CustomizerPropertyType.COLOR_PICKER,
					targetPanel: ['.strafegraph__caption', '.strafegraph__value'],
					styleProperty: 'color',
					callbackFunc: (_, value) => (this.fontColor = value as color),
					onChanged: () => this.updateStats()
				},
				colors: {
					name: $.Localize('#Customizer_Colors'),
					type: CustomizerPropertyType.NONE,
					expandable: true,
					children: [
						{ styleID: 'backgroundColor' },
						{ styleID: 'borderColor' },
						{ styleID: 'cornerRadius' },
						{ styleID: 'colorByGain' }
					]
				},
				backgroundColor: {
					name: $.Localize('#Customizer_BackgroundColor'),
					type: CustomizerPropertyType.COLOR_PICKER,
					targetPanel: '#StrafeGraphFrame',
					styleProperty: 'backgroundColor'
				},
				borderColor: {
					name: 'Border Color',
					type: CustomizerPropertyType.COLOR_PICKER,
					targetPanel: '#StrafeGraphFrame',
					styleProperty: 'borderColor'
				},
				cornerRadius: {
					name: 'Corner Radius',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					targetPanel: ['#StrafeGraphFrame', '#StrafeGraphPlot', '.strafegraph__shade'],
					styleProperty: 'borderRadius',
					valueFn: (value) => `${value}px`,
					settingProps: { min: 0, max: 20, increment: 1 }
				},
				colorByGain: {
					name: $.Localize('#Customizer_Strafe_Trainer_ColorByGain'),
					type: CustomizerPropertyType.CHECKBOX,
					children: [
						{ styleID: 'gainGradients', showWhen: true },
						{ styleID: 'graphColor', showWhen: false }
					],
					callbackFunc: (_, value) => {
						this.colorByGain = !!value;
						redraw();
					}
				},
				graphColor: {
					name: 'Graph Color',
					type: CustomizerPropertyType.GRADIENT_PICKER,
					callbackFunc: (_, value) => {
						this.plainColor = value as ColorPair;
						redraw();
					}
				},
				gainGradients: {
					name: $.Localize('#Customizer_Strafe_Trainer_GainGradients'),
					type: CustomizerPropertyType.NONE,
					expandable: true,
					children: [
						{ styleID: 'gainExtra' },
						{ styleID: 'gainPerfect' },
						{ styleID: 'gainGood' },
						{ styleID: 'gainSlow' },
						{ styleID: 'gainNeutral' },
						{ styleID: 'gainLoss' },
						{ styleID: 'gainStop' }
					]
				},
				gainExtra: gainColor('EXTRA', $.Localize('#Customizer_Strafe_Trainer_GainExtra')),
				gainPerfect: gainColor('PERFECT', $.Localize('#Customizer_Strafe_Trainer_GainPerfect')),
				gainGood: gainColor('GOOD', $.Localize('#Customizer_Strafe_Trainer_GainGood')),
				gainSlow: gainColor('SLOW', $.Localize('#Customizer_Strafe_Trainer_GainSlow')),
				gainNeutral: gainColor('NEUTRAL', $.Localize('#Customizer_Neutral')),
				gainLoss: gainColor('LOSS', $.Localize('#Customizer_Loss')),
				gainStop: gainColor('STOP', $.Localize('#Customizer_Strafe_Trainer_GainStop'))
			},
			postInit: () => {
				this.updateStats();
				this.loop();
			}
		});
	}

	/** Per-frame driver (a plain HUD panel gets no think event). Most frames end at the tick comparison. */
	private loop() {
		const root = this.panels.root;
		if (!root?.IsValid()) return;
		if (!root.enabled) {
			this.sizeCheckIn = 0;
			this.dirty = true;
			$.Schedule(DISABLED_POLL_S, () => this.loop());
			return;
		}
		try {
			this.update();
		} catch (e) {
			$.Warning(`[StrafeGraph] update failed: ${String(e)}`);
		}
		$.Schedule(0, () => this.loop());
	}

	private update() {
		const interval = MomentumMovementAPI.GetTickInterval();
		const tick = interval > 0 ? Math.floor(MomentumMovementAPI.GetCurrentTime() / interval) : -1;
		const isNewTick = tick !== this.lastTick;
		if (isNewTick) {
			// Several ticks in one frame (low framerate): repeat the sample so the time axis stays right. Going
			// backwards or far ahead is a new map, a seek or a pause.
			const passed = tick - this.lastTick;
			this.record(passed > 1 && passed <= MAX_CATCH_UP ? passed : 1);
			this.lastTick = tick;
		}

		if (--this.sizeCheckIn <= 0) {
			this.sizeCheckIn = SIZE_CHECK_FRAMES;
			if (this.readSize()) this.dirty = true;
		}
		if (!(this.plotW > 0) || !(this.plotH > 0)) {
			this.sizeCheckIn = 0; // not laid out yet (just enabled): look again next frame
			return;
		}

		if (this.dirty) {
			this.dirty = false;
			this.rebuild();
		} else if (isNewTick) {
			if (this.refreshMs > 0) {
				const now = Date.now();
				if (now - this.lastDraw < this.refreshMs) return;
				// Step by the interval rather than from now, or every wait would round up to a whole tick
				this.lastDraw = Math.max(this.lastDraw + this.refreshMs, now - this.refreshMs);
			}
			if (this.drawNewColumns()) this.placeTiles();
		}
	}

	/** Reads the plot's size, returns whether it changed. */
	private readSize(): boolean {
		const plot = this.panels.plot;
		const scale = plot.actualuiscale_x || 1;
		const w = plot.actuallayoutwidth / scale;
		const h = plot.actuallayoutheight / (plot.actualuiscale_y || 1);
		if (w === this.plotW && h === this.plotH && scale === this.uiScale) return false;
		this.plotW = w;
		this.plotH = h;
		this.uiScale = scale;
		return true;
	}

	/** Adds the current tick's sample to the history, `times` times. */
	private record(times: number) {
		const speed = MomMath.magnitude2D(MomentumPlayerAPI.GetVelocity());
		let ratio = 0;
		let gain = 0;
		if (speed > this.minSpeed && MomMath.magnitude2D(MomentumMovementAPI.GetMoveHudData().wishVel) > 0.1) {
			const stats = MomentumMovementAPI.GetLastTickStats();
			ratio = finite(stats.yawRatio);
			gain = finite(stats.speedGain / stats.idealGain);
		}

		for (let n = 0; n < times; n++) {
			this.rawRatios[this.sampleCount % MAX_AVERAGING] = ratio;
			this.rawGains[this.sampleCount % MAX_AVERAGING] = gain;
			let ratioSum = 0;
			let gainSum = 0;
			for (let i = 0; i < this.averaging; i++) {
				const at = (this.sampleCount - i) % MAX_AVERAGING;
				ratioSum += this.rawRatios[at];
				gainSum += this.rawGains[at];
			}
			const at = this.sampleCount % RING_SIZE;
			this.ratios[at] = ratioSum / this.averaging;
			this.gains[at] = gainSum / this.averaging;
			this.speeds[at] = speed;
			this.sampleCount++;
		}
	}

	/** Works out the column and tile sizes for the current settings and panel size. */
	private layoutTiles() {
		const horizontal = this.orientation === Orientation.HORIZONTAL;
		this.timeLen = horizontal ? this.plotW : this.plotH;
		this.valueLen = horizontal ? this.plotH : this.plotW;

		this.group = Math.max(1, Math.ceil((this.minColumnPx * this.history) / this.timeLen));
		const ideal = (this.timeLen * this.group) / this.history;
		this.columnPx = Math.max(1, Math.round(ideal * this.uiScale)) / this.uiScale;
		// The ring has to hold two tiles. Rounding the column width can only stretch the history ~1.5x, so this cap
		// is a safeguard.
		this.tileColumns = Math.min(
			Math.max(1, Math.ceil(this.timeLen / this.columnPx - 0.001)),
			Math.floor(RING_SIZE / 2 / this.group)
		);

		const length = `${(this.tileColumns * this.columnPx).toFixed(4)}px`;
		for (const tile of this.panels.tiles) {
			tile.style.width = horizontal ? length : '100%';
			tile.style.height = horizontal ? '100%' : length;
			// Up to two draws per column, and a shaded quad can take several commands. Too low drops columns.
			tile.SetMaxDrawCommands(this.tileColumns * 16 + 64);
		}

		// The flat optimal line is a panel, so it never has to be drawn
		const optimal = this.panels.optimal;
		optimal.visible = this.optimalLine === OptimalLine.FLAT;
		const thickness = `${this.lineWidth}px`;
		optimal.style.width = horizontal ? '100%' : thickness;
		optimal.style.height = horizontal ? thickness : '100%';
		const at = this.valueLen / this.range;
		const offset = ((horizontal ? this.valueLen - at : at) - this.lineWidth / 2).toFixed(2);
		optimal.style.transform = horizontal ? `translateY(${offset}px)` : `translateX(${offset}px)`;
	}

	/** Redraws everything from the recorded samples. Only for changed settings and sizes. */
	private rebuild() {
		this.layoutTiles();
		this.columnCount = 0;
		this.unchanged = 0;
		this.lastValue = 0;
		this.lastOptimal = -1; // no previous column
		this.drawnCount = this.sampleCount - this.tileColumns * 2 * this.group;
		this.drawNewColumns();
		this.placeTiles();
	}

	/** Turns samples that aren't on the canvas yet into columns. Returns whether the graph has to move. */
	private drawNewColumns(): boolean {
		let moved = false;
		while (this.sampleCount - this.drawnCount >= this.group) {
			let ratio = 0;
			let speed = 0;
			let gain = 0;
			for (let i = 0; i < this.group; i++) {
				const at = (this.drawnCount + i) % RING_SIZE;
				ratio += this.ratios[at];
				speed += this.speeds[at];
				gain += this.gains[at];
			}
			this.drawnCount += this.group;
			if (this.addColumn(ratio / this.group, speed / this.group, gain / this.group)) moved = true;
		}
		return moved;
	}

	/** Draws one column at the end of the newest tile. Returns false when it was skipped because nothing changes. */
	private addColumn(ratio: number, speed: number, gain: number): boolean {
		const dynamic = this.optimalLine === OptimalLine.DYNAMIC;
		// Each column has the scale of its own tick, so old ones never have to be rescaled
		const scale = dynamic
			? DYN_MIN_SCALE + (DYN_MAX_SCALE - DYN_MIN_SCALE) * clamp(speed / DYN_MAX_SPEED, 0, 1)
			: this.range;
		const value = clamp(ratio / scale, 0, 1) * this.valueLen;
		const optimal = dynamic ? this.valueLen / scale : 0;
		const pair = this.colorByGain ? this.gainColor(gain, false) : this.plainColor;

		const lastValue = this.lastValue;
		const lastOptimal = this.lastOptimal < 0 ? optimal : this.lastOptimal;
		const lastColor = this.lastColor;
		const same =
			Math.abs(value - lastValue) < 0.05 &&
			Math.abs(optimal - lastOptimal) < 0.05 &&
			(value < MIN_VISIBLE_PX || (pair[0] === lastColor[0] && pair[1] === lastColor[1]));
		if (same) {
			// Both tiles hold nothing but this column: moving them wouldn't change the picture
			if (this.unchanged >= this.tileColumns * 2) return false;
			this.unchanged++;
		} else {
			this.unchanged = 0;
			this.lastValue = value;
			this.lastOptimal = optimal;
			this.lastColor = pair;
		}

		const column = this.columnCount % this.tileColumns;
		const tile = this.panels.tiles[Math.floor(this.columnCount / this.tileColumns) % 2];
		if (column === 0) tile.Clear('#00000000'); // this one has just scrolled out of view
		this.columnCount++;

		const t0 = column * this.columnPx;
		const t1 = t0 + this.columnPx;
		if (this.graphStyle === GraphStyle.LINE) {
			if (value >= MIN_VISIBLE_PX || lastValue >= MIN_VISIBLE_PX)
				this.drawLine(tile, t0, lastValue, t1, value, pair[1]);
		} else if (this.graphStyle === GraphStyle.BARS) {
			if (value >= MIN_VISIBLE_PX) this.drawQuad(tile, t0, value, t1, value, pair, pair);
		} else if (value >= MIN_VISIBLE_PX || lastValue >= MIN_VISIBLE_PX) {
			this.drawQuad(
				tile,
				t0,
				Math.max(lastValue, MIN_VISIBLE_PX),
				t1,
				Math.max(value, MIN_VISIBLE_PX),
				lastValue >= MIN_VISIBLE_PX ? lastColor : pair,
				value >= MIN_VISIBLE_PX ? pair : lastColor
			);
		}
		if (dynamic) this.drawLine(tile, t0, lastOptimal, t1, optimal, this.optimalColor);
		return true;
	}

	/** Filled slice from the baseline up to v0 at time t0 and v1 at t1. DrawShadedPoly culls the reverse point order. */
	private drawQuad(
		tile: UICanvas,
		t0: number,
		v0: number,
		t1: number,
		v1: number,
		startColor: ColorPair,
		endColor: ColorPair
	) {
		const q = this.quad;
		if (this.orientation === Orientation.HORIZONTAL) {
			const base = this.valueLen; // canvas y grows downwards
			q[0] = t0;
			q[1] = base;
			q[2] = t0;
			q[3] = base - v0;
			q[4] = t1;
			q[5] = base - v1;
			q[6] = t1;
			q[7] = base;
		} else {
			q[0] = 0;
			q[1] = t0;
			q[2] = v0;
			q[3] = t0;
			q[4] = v1;
			q[5] = t1;
			q[6] = 0;
			q[7] = t1;
		}
		const c = this.quadColors;
		c[0] = startColor[0];
		c[1] = startColor[1];
		c[2] = endColor[1];
		c[3] = endColor[0];
		tile.DrawShadedPoly(4, q, c);
	}

	private drawLine(tile: UICanvas, t0: number, v0: number, t1: number, v1: number, lineColor: color) {
		const s = this.segment;
		if (this.orientation === Orientation.HORIZONTAL) {
			s[0] = t0;
			s[1] = this.valueLen - v0;
			s[2] = t1;
			s[3] = this.valueLen - v1;
		} else {
			s[0] = v0;
			s[1] = t0;
			s[2] = v1;
			s[3] = t1;
		}
		tile.DrawLinePoints(2, s, this.lineWidth, lineColor);
	}

	/** Slides the tiles so the newest column ends at the end of the graph. */
	private placeTiles() {
		const newest = Math.floor((this.columnCount - 1) / this.tileColumns);
		const start = this.timeLen - (this.columnCount - newest * this.tileColumns) * this.columnPx;
		this.placeTile(this.panels.tiles[newest % 2], start);
		this.placeTile(this.panels.tiles[(newest + 1) % 2], start - this.tileColumns * this.columnPx);
	}

	private placeTile(tile: UICanvas, offset: number) {
		const px = offset.toFixed(4);
		tile.style.transform =
			this.orientation === Orientation.HORIZONTAL ? `translateX(${px}px)` : `translateY(${px}px)`;
	}

	/** Labels of the last jump. Runs on every jump and when a label setting changes. */
	private updateStats() {
		const jump = MomentumMovementAPI.GetLastJumpStats();
		const text: Record<Stat, string> = {
			Jump: `${jump.jumpCount}`,
			Speed: jump.takeoffSpeed.toFixed(0),
			Yaw: `${(jump.yawRatio * 100).toFixed(2)}%`,
			Gain: `${(jump.speedGain * 100).toFixed(2)}%`
		};
		const valueColor = this.colorStats ? this.gainColor(jump.speedGain, jump.yawRatio > 0)[1] : this.fontColor;

		for (const stat of STATS) {
			const panel = this.panels.stats.FindChildTraverse(`StrafeGraph${stat}`)!;
			panel.visible = this.shownStats[stat];
			const value = panel.FindChildTraverse<Label>(`StrafeGraph${stat}Value`)!;
			value.text = text[stat];
			value.style.color = stat === 'Yaw' || stat === 'Gain' ? valueColor : this.fontColor;
		}
		this.panels.stats.visible = STATS.some((stat) => this.shownStats[stat]);
	}

	/** Colour for a gain ratio (1 = perfect), the same steps as the Strafe Trainer's. */
	private gainColor(ratio: number, overStrafing: boolean): ColorPair {
		const { EXTRA, PERFECT, GOOD, SLOW, NEUTRAL, LOSS, STOP } = this.colors;
		if (ratio > 1.02) return EXTRA;
		if (ratio > 0.99) return PERFECT;
		if (ratio > 0.95) return GOOD;
		if (ratio <= -5) return STOP;

		const lerp = (from: ColorPair, to: ColorPair, amount: number): ColorPair => {
			const alpha = +clamp(amount, 0, 1).toFixed(3);
			return [rgbaStringLerp(from[0], to[0], alpha) as color, rgbaStringLerp(from[1], to[1], alpha) as color];
		};
		if (overStrafing) {
			if (ratio > 0.8) return lerp(SLOW, GOOD, (ratio - 0.8) / 0.15);
			if (ratio > 0) return lerp(LOSS, SLOW, (ratio - 0.25) / 0.55);
			return lerp(LOSS, STOP, -ratio / 5);
		}
		if (ratio > 0.85) return lerp(SLOW, GOOD, (ratio - 0.85) / 0.1);
		if (ratio > 0.75) return SLOW;
		if (ratio > 0.5) return lerp(NEUTRAL, SLOW, (ratio - 0.5) / 0.25);
		if (ratio > 0) return NEUTRAL;
		return lerp(NEUTRAL, STOP, -ratio / 5);
	}
}
