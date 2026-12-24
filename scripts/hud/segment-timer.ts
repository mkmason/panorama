import { PanelHandler } from 'util/module-helpers';
import * as Timer from 'common/timer';
import { CustomizerPropertyType, registerHUDCustomizerComponent, getTextShadowFast } from 'common/hud-customizer';
import type { MapZones, Region } from 'common/web/types/models/models';
import { readPlayerState } from 'common/player-state';
import { pointInRegion } from 'common/zone-geometry';
import { SegmentRecorder, ZONE_END, ZONE_NONE, zoneCode } from 'common/segment-recording';
import { SavestateSlots, Snapshot, StoredSnapshots } from 'common/segment-savestates';
import { publishSegmentReplay } from 'common/segment-replay';

/**
 * Segment Timer
 * =============
 * A pure-Panorama HUD element (NO new C++ panel type). Placed in `hud.xml` via a <Frame> and registered
 * with the JS HUD customizer like any other component - proof that HUD elements don't require engine work.
 *
 * `mom_savestate_create` / `+mom_savestate_load` drop you into practice mode and wipe the real run timer.
 * This keeps an INDEPENDENT "spliced" virtual run time that survives savestate practice: it only accumulates
 * real gameplay progress. Creating a savestate snapshots the current time; loading a savestate rewinds to
 * that snapshot, so failed retries are discarded and successful segments stitch together into your run pace.
 *
 * It sits at 0 while you're in the start zone and begins when the run starts (you leave the start zone).
 *
 * Input - bind the mouse buttons to the real savestate commands (raw MOUSE4/MOUSE5 aren't readable from JS;
 * `MomentumInputAPI.GetButtons()` only reports bound game actions). NOTE the `+` on load: "goto" is a
 * +/- hold command (settings/input.xml `#Keybind_Savestate_Goto` = `+mom_savestate_load`); the bare name may
 * fire no teleport. Holding it freezes you at the saveloc and releasing resumes - the timer freezes for the
 * duration of the hold and starts on release.
 *   bind "mouse5" "mom_savestate_create"
 *   bind "mouse4" "+mom_savestate_load"
 *
 * We never read the mouse - the engine runs those commands and fires `OnSaveStateUpdate(count, current,
 * usingMenu)`, which is all we listen to. `current` is 0-indexed; `usingMenu` is true only on teleport/load
 * (incl. via console command), false on create / menu-close. `+mom_savestate_load` fires it on BOTH press
 * and release (see the paired freeze/resume in onSaveStateLoad).
 *
 * Clock is `MomentumMovementAPI.GetCurrentTime()` (continuous game seconds), driven by a self-scheduled loop
 * because a plain panel doesn't receive `HudProcessInput`.
 */

// Logs savestate events + persistent-storage save/load to the console. Set false unless debugging.
const DEBUG = false;

// Default number of recent jumps kept in the jump log window (customizable at runtime via `jumpLogSize`).
const DEFAULT_JUMP_LOG_SIZE = 6;

// While held at a saveloc the player's movetype is NONE (frozen in place - velocity is stored but not
// applied, which is why the speedometer shows the exit speed). Any other movetype means they're playing
// again, so that's what un-freezes the timer. MoveType.NONE = 0 (MomentumMovementAPI.MoveType).
const MOVETYPE_NONE = 0;
const MOVETYPE_OBSERVER = 10;
const REPLAY_NONE = 0; // MomentumReplayAPI.ReplayState.NONE
const MOVESTATUS_WALK = 1; // MomentumMovementAPI.PlayerMoveStatus.WALK

// A split whose captured time is more than this many seconds AHEAD of the current spliced clock is stale (you
// rewound past it via a savestate load) and gets dropped, so re-crossing that zone re-captures the new attempt.
const SPLIT_PRUNE_EPS = 0.05;

/** One splittable zone (main track): a stage start, minor checkpoint, or the end zone. */
interface SplitZone {
	key: string; // stable identity, e.g. "1:0" (segment:checkpoint) or "end"
	label: string; // "S2", "S2c1", "End"
	order: number; // sort order for display
	code: number; // for the replay recording, see MoveSample.zone
	region: Region;
}

/** Format seconds as M:SS.hh for the jump log lines. */
function formatSegTime(secs: number): string {
	const m = Math.floor(secs / 60);
	const s = secs % 60;
	return `${m}:${s.toFixed(2).padStart(5, '0')}`;
}

/** Minimal pausable stopwatch. value = base + (now - origin) while running, else base. */
class Stopwatch {
	private base = 0;
	private origin = 0;
	private running = false;

	constructor(private readonly clock: () => number) {
		this.origin = clock();
	}

	value(): number {
		return this.running ? this.base + (this.clock() - this.origin) : this.base;
	}

	/** Jump to a value, preserving the running/paused state. */
	setValue(v: number): void {
		this.base = v;
		this.origin = this.clock();
	}

	start(): void {
		if (!this.running) {
			this.origin = this.clock();
			this.running = true;
		}
	}

	pause(): void {
		if (this.running) {
			this.base += this.clock() - this.origin;
			this.running = false;
		}
	}

	/** Reset to 0, frozen (used in the start zone). */
	resetPaused(): void {
		this.base = 0;
		this.running = false;
	}

	/** Reset to 0 and run (used when a run starts). */
	resetRunning(): void {
		this.base = 0;
		this.origin = this.clock();
		this.running = true;
	}
}

@PanelHandler()
class SegmentTimerHandler {
	readonly panels = {
		root: $<Panel>('#SegmentTimer')!,
		segment: $<Label>('#SegmentTimerSegment')!,
		slot: $<Label>('#SegmentTimerSlot')!,
		log: $<Label>('#SegmentTimerLog')!,
		splits: $<Label>('#SegmentTimerSplits')!
	};

	private readonly segment = new Stopwatch(() => this.now()); // spliced virtual run time
	private splicedJumps = 0; // spliced jump count - rewinds with savestates like the segment timer

	// The spliced time, jump count and recording each savestate was created at
	private readonly slots = new SavestateSlots();
	private loadedForMap: string | null = null; // map name we've loaded `slots` from storage for

	private segFrozen = false; // timer parked because the player's movetype is NONE (held at a saveloc)
	private loadTarget: Snapshot | null = null; // savestate to park the timer at

	// Movement recording for segment replays (watched from the tab menu)
	private readonly recorder = new SegmentRecorder();
	private zoneNow = ZONE_NONE;
	private recordFailed = false;

	// Recent jumps: the spliced jump count + segment time captured at each of the last `jumpLogSize` jumps.
	private jumpLog: { count: number; time: number }[] = [];
	private jumpLogSize = DEFAULT_JUMP_LOG_SIZE; // customizer-controlled window size

	// Per-zone splits: the spliced segment time captured when the player enters each stage / minor checkpoint /
	// end zone. Driven by the player-state bridge (real position via cl_showpos) + point-in-polygon, NOT the
	// timer's majorNum - so it works during savestate practice (DISABLED), which is the whole point. See §6l/§6k.
	private splitZones: SplitZone[] = []; // main-track split zones for the current map (geometry)
	private splitTimes = new Map<string, number>(); // zone key -> spliced time captured on entry
	private insideKeys = new Set<string>(); // zones the player was inside last frame (entry edge-detection)

	constructor() {
		this.segment.resetPaused();
		publishSegmentReplay(this.recorder);
		this.ensureLoaded(); // restores this map's saved slots if the map name is already available

		$.RegisterForUnhandledEvent('LevelInitPostEntity', () => this.reset());

		$.RegisterForUnhandledEvent('OnObservedTimerStateChange', () => this.onTimerState());

		// OnJumpStarted is a global unhandled event (see strafe-trainer.ts) - fires on every player jump.
		$.RegisterForUnhandledEvent('OnJumpStarted', () => this.onJump());

		$.RegisterForUnhandledEvent('OnSaveStateUpdate', (count, current, usingMenu) =>
			this.onSaveStateUpdate(count, current, usingMenu)
		);

		// Zone geometry can change (editor save / reload); force a rebuild next frame it's needed.
		$.RegisterForUnhandledEvent('OnZoneDefsSet', () => (this.splitZones = []));

		registerHUDCustomizerComponent(this.panels.root, {
			name: 'Segment Timer',
			resizeX: false,
			resizeY: false,
			dynamicStyles: {
				// --- Main timer text ---
				fontSize: {
					name: 'Time Font Size',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					targetPanel: '.segmenttimer__segment',
					styleProperty: 'fontSize',
					valueFn: (value) => `${value}px`,
					settingProps: { min: 1, max: 200 }
				},
				fontColor: {
					name: 'Time Color',
					type: CustomizerPropertyType.COLOR_PICKER,
					targetPanel: '.segmenttimer__segment',
					styleProperty: 'color',
					callbackFunc: (panel, value) =>
						(panel.style.textShadowFast = getTextShadowFast(value as rgbaColor, 0.9))
				},
				// No targetPanel → applies to the registered root (#SegmentTimer) itself; a `.segmenttimer`
				// selector would NOT match it (customizer's `.class` lookup is descendants-only).
				backgroundColor: {
					name: 'Background Color',
					type: CustomizerPropertyType.COLOR_PICKER,
					styleProperty: 'backgroundColor'
				},
				showSlot: {
					name: 'Show Savestate Slot',
					type: CustomizerPropertyType.CHECKBOX,
					targetPanel: '.segmenttimer__slot',
					styleProperty: 'visibility',
					valueFn: (value) => (value ? 'visible' : 'collapse')
				},

				// --- Zone splits (collapsible group) ---
				splitsGroup: {
					name: 'Zone Splits',
					type: CustomizerPropertyType.NONE,
					expandable: true,
					children: [{ styleID: 'showSplits' }, { styleID: 'splitsFontSize' }, { styleID: 'splitsColor' }]
				},
				showSplits: {
					name: 'Show Zone Splits',
					type: CustomizerPropertyType.CHECKBOX,
					targetPanel: '.segmenttimer__splits',
					styleProperty: 'visibility',
					valueFn: (value) => (value ? 'visible' : 'collapse')
				},
				splitsFontSize: {
					name: 'Splits Font Size',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					targetPanel: '.segmenttimer__splits',
					styleProperty: 'fontSize',
					valueFn: (value) => `${value}px`,
					settingProps: { min: 1, max: 100 }
				},
				splitsColor: {
					name: 'Splits Color',
					type: CustomizerPropertyType.COLOR_PICKER,
					targetPanel: '.segmenttimer__splits',
					styleProperty: 'color'
				},

				// --- Jump log (collapsible group) ---
				jumpLogGroup: {
					name: 'Jump Log',
					type: CustomizerPropertyType.NONE,
					expandable: true,
					children: [
						{ styleID: 'showJumpLog' },
						{ styleID: 'jumpLogSize' },
						{ styleID: 'jumpLogFontSize' },
						{ styleID: 'jumpLogColor' }
					]
				},
				showJumpLog: {
					name: 'Show Jump Log',
					type: CustomizerPropertyType.CHECKBOX,
					targetPanel: '.segmenttimer__log',
					styleProperty: 'visibility',
					valueFn: (value) => (value ? 'visible' : 'collapse')
				},
				// Number of recent jumps kept in the window. Not a CSS prop - drive the JS field via callbackFunc
				// (runs on init AND change) and trim the existing log when it shrinks. min:1 keeps multi-digit
				// entry usable (NumberEntry clamps to min on every keystroke - see PANORAMA_NOTES §4).
				jumpLogSize: {
					name: 'Jumps Shown',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					callbackFunc: (_panel, value) => {
						this.jumpLogSize = Math.max(1, Math.round((value as number) ?? DEFAULT_JUMP_LOG_SIZE));
						while (this.jumpLog.length > this.jumpLogSize) this.jumpLog.shift();
						this.updateLog();
					},
					settingProps: { min: 1, max: 30, increment: 1 }
				},
				jumpLogFontSize: {
					name: 'Jump Log Font Size',
					type: CustomizerPropertyType.NUMBER_ENTRY,
					targetPanel: '.segmenttimer__log',
					styleProperty: 'fontSize',
					valueFn: (value) => `${value}px`,
					settingProps: { min: 1, max: 100 }
				},
				jumpLogColor: {
					name: 'Jump Log Color',
					type: CustomizerPropertyType.COLOR_PICKER,
					targetPanel: '.segmenttimer__log',
					styleProperty: 'color'
				}
			}
		});

		this.updateSlotLabel(0, 0);
		this.updateLog();
		this.updateSplits();
		this.update();
	}

	private now(): number {
		return MomentumMovementAPI.GetCurrentTime();
	}

	private onTimerState(): void {
		const { state, majorNum, minorNum } = MomentumTimerAPI.GetObservedTimerStatus();

		if (state === Timer.TimerState.PRIMED) {
			// In the start zone, armed but not started: sit frozen at 0.
			this.segFrozen = false;
			this.segment.resetPaused();
			this.splicedJumps = 0;
			this.clearLog();
			this.resetSplits();
			if (!this.isWatching()) this.recorder.stop();
		} else if (state === Timer.TimerState.RUNNING && majorNum === 1 && minorNum === 1) {
			// Run just started (left the start zone): begin from 0.
			this.segFrozen = false;
			this.segment.resetRunning();
			this.splicedJumps = 0;
			this.clearLog();
			this.resetSplits();
			if (!this.isWatching()) this.recorder.start();
		}
		// Other states (RUNNING mid-run, FINISHED, DISABLED/practice) are left alone so the timer keeps
		// running through savestate practice.
	}

	private reset(): void {
		// New level: forget the savestates' snapshots and mark it as needing a reload. The map name may
		// not be ready this exact frame, so ensureLoaded() reloads here if it can, else lazily on the first
		// savestate event (savestates persist per-map in their own .msav, so on re-entering a map its
		// savestates come back - we restore the spliced time + jump count each was created at).
		if (DEBUG) $.Msg(`[SegmentTimer] reset() mapName="${MapCacheAPI.GetMapName()}"`);
		this.slots.restore([]);
		this.slots.count = 0;
		this.recorder.clear();
		this.loadedForMap = null;
		this.ensureLoaded();
		this.segFrozen = false;
		this.loadTarget = null;
		this.segment.resetPaused();
		this.splicedJumps = 0;
		this.updateSlotLabel(0, 0);
		this.clearLog();
		this.splitZones = []; // new map: rebuild split-zone geometry lazily
		this.resetSplits();
	}

	private storageKeyFor(mapName: string): string {
		return `segment-timer.creation.${mapName}`;
	}

	/** Load `slots` from storage the first time the map name becomes available for this level. */
	private ensureLoaded(): void {
		const mapName = MapCacheAPI.GetMapName();
		if (!mapName || this.loadedForMap === mapName) {
			if (DEBUG)
				$.Msg(`[SegmentTimer] ensureLoaded skip (mapName="${mapName}", loadedFor="${this.loadedForMap}")`);
			return;
		}
		this.loadCreation(mapName);
		this.loadedForMap = mapName;
	}

	/** Persist the slot -> creation-snapshot map for the current map. */
	private saveCreation(): void {
		const mapName = MapCacheAPI.GetMapName();
		if (!mapName) {
			if (DEBUG) $.Msg('[SegmentTimer] saveCreation SKIPPED - no map name');
			return;
		}
		const key = this.storageKeyFor(mapName);
		const data = this.slots.store();
		$.persistentStorage.setItem(key, data);
		if (DEBUG) $.Msg(`[SegmentTimer] saveCreation key=${key} data=${JSON.stringify(data)}`);
	}

	/** Load the slot -> creation-snapshot map saved for `mapName` (empty if none). */
	private loadCreation(mapName: string): void {
		const key = this.storageKeyFor(mapName);
		const stored = $.persistentStorage.getItem<StoredSnapshots>(key);
		if (DEBUG) $.Msg(`[SegmentTimer] loadCreation key=${key} stored=${JSON.stringify(stored)}`);
		this.slots.restore(stored ?? []);
	}

	private onJump(): void {
		this.splicedJumps++;
		// Newest on the bottom: append, and drop the oldest off the top when over capacity.
		this.jumpLog.push({ count: this.splicedJumps, time: this.segment.value() });
		if (this.jumpLog.length > this.jumpLogSize) this.jumpLog.shift();
		this.updateLog();
	}

	private clearLog(): void {
		this.jumpLog = [];
		this.updateLog();
	}

	private updateLog(): void {
		this.panels.root.SetDialogVariable(
			'jump_log',
			this.jumpLog.map((e) => `${e.count}  ${formatSegTime(e.time)}`).join('\n')
		);
	}

	/**
	 * Zone splits, driven by real player position (the player-state bridge, §6l) + point-in-polygon rather than
	 * the timer's majorNum - so they capture during savestate practice (DISABLED), when majorNum is frozen.
	 * Called every frame from update(). Each frame: prune splits the spliced clock has rewound past (a savestate
	 * load), then snapshot the spliced time the first time the player enters each stage/checkpoint/end zone.
	 */
	private checkZoneSplits(): void {
		if (this.splitZones.length === 0) this.buildSplitZones();
		if (this.splitZones.length === 0) return;

		const state = readPlayerState();
		if (!state) return; // no position feed (Pos/Ang HUD not enabled / cl_showpos off)

		const now = this.segment.value();
		let changed = false;

		// Drop splits now AHEAD of the spliced clock: a savestate load rewound the timer past them, so re-crossing
		// re-captures the current attempt. (On a clean forward run this never fires - splits are always <= now.)
		for (const [key, t] of this.splitTimes) {
			if (t > now + SPLIT_PRUNE_EPS) {
				this.splitTimes.delete(key);
				changed = true;
			}
		}

		// Entry edge-detection: capture the spliced time the first time (since reset/prune) each zone is entered.
		const nowInside = new Set<string>();
		this.zoneNow = ZONE_NONE;
		for (const z of this.splitZones) {
			if (!pointInRegion(state.pos, z.region)) continue;
			nowInside.add(z.key);
			if (this.zoneNow !== ZONE_END)
				this.zoneNow = z.code === ZONE_END ? ZONE_END : Math.max(this.zoneNow, z.code);
			if (!this.insideKeys.has(z.key) && !this.splitTimes.has(z.key)) {
				this.splitTimes.set(z.key, now);
				changed = true;
				if (DEBUG) $.Msg(`[SegmentTimer] zone split ${z.label} @ ${formatSegTime(now)}`);
			}
		}
		this.insideKeys = nowInside;

		if (changed) this.updateSplits();
	}

	/** Flatten the MAIN track's stage-start / minor-checkpoint / end zones into the splittable list (the true
	 * start zone is the reset anchor, not a split, so it's excluded). Bonus tracks are not split for now. */
	private buildSplitZones(): void {
		this.splitZones = [];
		let zones: MapZones | null = null;
		try {
			zones = MomentumTimerAPI.GetActiveZoneDefs() ?? null;
		} catch {
			return;
		}
		const main = zones?.tracks?.main;
		if (!main?.zones) return;

		const segments = main.zones.segments ?? [];
		for (const [si, segment] of segments.entries()) {
			const checkpoints = segment.checkpoints ?? [];
			for (const [ci, checkpoint] of checkpoints.entries()) {
				if (si === 0 && ci === 0) continue; // overall start zone = reset anchor, not a split
				const label = ci === 0 ? `S${si + 1}` : `S${si + 1}c${ci}`;
				const order = si * 1000 + ci;
				for (const region of checkpoint.regions ?? []) {
					this.splitZones.push({
						key: `${si}:${ci}`,
						label,
						order,
						code: zoneCode(si + 1, ci + 1),
						region
					});
				}
			}
		}
		for (const region of main.zones.end?.regions ?? []) {
			this.splitZones.push({
				key: 'end',
				label: 'End',
				order: Number.MAX_SAFE_INTEGER,
				code: ZONE_END,
				region
			});
		}
	}

	private resetSplits(): void {
		this.splitTimes.clear();
		this.insideKeys.clear();
		this.updateSplits();
	}

	private updateSplits(): void {
		// One line per captured zone, in natural zone order (dedupe keys - a zone can have several regions).
		const seen = new Set<string>();
		const lines: { order: number; text: string }[] = [];
		for (const z of this.splitZones) {
			if (seen.has(z.key) || !this.splitTimes.has(z.key)) continue;
			seen.add(z.key);
			lines.push({ order: z.order, text: `${z.label}  ${formatSegTime(this.splitTimes.get(z.key)!)}` });
		}
		lines.sort((a, b) => a.order - b.order);
		this.panels.root.SetDialogVariable('splits', lines.map((l) => l.text).join('\n'));
	}

	private onSaveStateUpdate(count: number, current: number, usingMenu: boolean): void {
		// The map name is reliably available by the time savestates load, so this is our safety net for
		// restoring `slots` if reset()/ctor ran before the name was ready.
		this.ensureLoaded();

		if (DEBUG) {
			$.Msg(
				`[SegmentTimer] OnSaveStateUpdate count=${count} current=${current} usingMenu=${usingMenu} ` +
					`(prevCount=${this.slots.count}, seg=${this.segment.value().toFixed(2)})`
			);
		}

		const change = this.slots.update(count, current, this.segment.value() === 0, () => ({
			time: this.segment.value(),
			jumps: this.splicedJumps,
			pos: readPlayerState()?.pos.slice(),
			take: this.recorder.mark()
		}));

		// NEVER persist after count=0. It fires for THREE indistinguishable reasons: the user clearing all savestates,
		// level SHUTDOWN, and a transient at level init. Saving [] on shutdown wiped the storage. Stale storage after a
		// genuine clear-all is overwritten by the next create.
		if (change === 'cleared') {
			this.segFrozen = false;
			this.loadTarget = null;
		} else {
			if (change === 'created' || change === 'removed') this.saveCreation();
			// Teleported to savestate `current` (mouse4), or it changed while held at one. Only the target is set here:
			// the freeze/resume itself is driven by the live movetype in update(), NOT by these events. A single
			// +mom_savestate_load hold fires this TWICE (press + release) with different movetype and inconsistent order,
			// so deciding freeze here was the "sometimes freezes, sometimes not" bug.
			if (usingMenu || this.segFrozen) this.findLoadTarget();
		}
		this.updateSlotLabel(count === 0 ? 0 : current + 1, count);
	}

	/** Set the savestate the timer parks at, and if it's parked already, go to it now. */
	private findLoadTarget(): void {
		const pos = this.segFrozen ? (readPlayerState()?.pos ?? null) : null;
		const target = this.slots.find(pos) ?? null;
		if (this.loadTarget && target === this.loadTarget) return;
		// One the timer knows nothing of (from before it was there): 0
		if (!target && this.loadTarget && this.loadTarget.time === 0 && !this.loadTarget.take) return;
		this.loadTarget = target ?? { time: 0, jumps: 0 };
		if (this.segFrozen) this.park();
		if (DEBUG) $.Msg(`[SegmentTimer] load target ${this.loadTarget.time.toFixed(2)}`);
	}

	private park(): void {
		this.recorder.rewind(this.loadTarget!.take);
		this.segment.setValue(this.loadTarget!.time);
		this.splicedJumps = this.loadTarget!.jumps;
		this.segment.pause();
	}

	private updateSlotLabel(current: number, count: number): void {
		this.panels.root.SetDialogVariable('ss_label', count > 0 ? `SS ${current}/${count}` : '');
	}

	/** Whether the player is watching a replay or somebody else, so the timer events and movement aren't theirs. */
	private isWatching(): boolean {
		return (
			(MomentumReplayAPI.GetReplayState() as number) !== REPLAY_NONE ||
			MomentumMovementAPI.GetMoveType() === MOVETYPE_OBSERVER
		);
	}

	/** Feed the replay recording. Needs the position bridge, like the zone splits. */
	private record(parked: boolean): void {
		if (parked) return this.recorder.pause();
		// Can't be continued afterwards: the player is somewhere else until they load a savestate or restart
		if (this.isWatching()) return this.recorder.stop();
		const state = readPlayerState();
		if (!state || Math.abs(this.now() - state.time) > 0.25) return;

		const vel = MomentumPlayerAPI.GetVelocity();
		this.recorder.sample(state.time, MomentumMovementAPI.GetTickInterval(), {
			pos: state.pos,
			vel: [vel.x, vel.y, vel.z],
			pitch: state.ang[0],
			yaw: state.ang[1],
			ground: (MomentumMovementAPI.GetMoveHudData()?.moveStatus as number) === MOVESTATUS_WALK,
			ducked: MomentumPlayerAPI.IsDucking(),
			buttons: MomentumInputAPI.GetButtons().physicalButtons,
			zone: this.zoneNow
		});
	}

	private update(): void {
		if (!this.panels.root?.IsValid()) return;

		// Freeze/resume tracks the LIVE player movetype: NONE = parked at a saveloc (held via
		// +mom_savestate_load, or previewing in the savestate menu), anything else = playing. Driving it off
		// movetype here (not off the savestate events) makes it independent of how many events a hold fires
		// and their order - both were unreliable and caused the "sometimes freezes, sometimes not" bug.
		// Gated on loadTarget so an unrelated NONE (e.g. at spawn) before any savestate can't freeze us.
		const parked = MomentumMovementAPI.GetMoveType() === MOVETYPE_NONE;
		if (parked && !this.segFrozen && this.loadTarget) {
			this.park();
			this.segFrozen = true;
			if (DEBUG) $.Msg('[SegmentTimer] freeze (movetype NONE)');
		} else if (parked && this.segFrozen) {
			// The slot can be wrong, or the position a frame late: keep checking it against where the player is
			this.findLoadTarget();
		} else if (!parked && this.segFrozen) {
			this.segment.start();
			this.segFrozen = false;
			if (DEBUG) $.Msg(`[SegmentTimer] resume (move=${MomentumMovementAPI.GetMoveType()})`);
		}

		this.checkZoneSplits();
		if (!this.recordFailed) {
			try {
				this.record(parked);
			} catch (e) {
				// Never let the recording stop the timer
				this.recordFailed = true;
				$.Warning(`[SegmentTimer] replay recording stopped: ${String(e)}`);
			}
		}

		this.panels.root.SetDialogVariableFloat('segtime', this.segment.value());
		$.Schedule(0, () => this.update());
	}
}
