import { exportTake, SegmentExport, SegmentRecorder } from 'common/segment-recording';
import { addMadeReplay } from 'common/segment-saved';

/**
 * Turns a segment recording into a replay and plays it: saves it as cfg/hud/segrec_export.kv3, waits for the helper
 * outside the game to write the .mtv and answer in cfg/hud/segrec_status.kv3, then starts the replay.
 *
 * Files go through the HUD customizer's panel, which saves any object as KV3 (its handler is on the global object).
 * The Segment Timer publishes this for the tab menu's button, which lives in another JS context.
 *
 * Replays made this way are for watching only. Finished ones go to the map's saved replays, where they count for the
 * times the game takes from there (those of maps with no online data).
 */

const EXPORT_FILE = 'segrec_export';
const STATUS_FILE = 'segrec_status';
const GLOBAL_KEY = 'segmentReplay';
const HELPER_TIMEOUT = 30; // seconds
const POLL = 0.5;
const REPLAY_NONE = 0; // MomentumReplayAPI.ReplayState.NONE

/** Told what's happening; `busy` is false once it's over. */
export type SegmentReplayReport = (text: string, busy: boolean) => void;

export interface SegmentReplayApi {
	/** What a replay would be made of now, or null if there's no recording */
	info(): { time: number; finished: boolean; partial: boolean } | null;
	watch(report: SegmentReplayReport): void;
}

/** The helper's answer */
interface SegmentStatus {
	id?: string;
	ok?: string;
	file?: string;
	path?: string;
	message?: string;
}

type LayoutFiles = {
	saveLayout(path: string, data: unknown): boolean;
	loadLayout(path: string): unknown;
	listLayouts(): string[];
};

function layoutFiles(): LayoutFiles | null {
	const handler = UiToolkitAPI.GetGlobalObject()['HudCustomizerHandler'] as
		| { panels?: { customizer?: LayoutFiles } }
		| undefined;
	return handler?.panels?.customizer ?? null;
}

export function getSegmentReplayApi(): SegmentReplayApi | null {
	return (UiToolkitAPI.GetGlobalObject()[GLOBAL_KEY] as SegmentReplayApi | undefined) ?? null;
}

export function publishSegmentReplay(recorder: SegmentRecorder) {
	let busy = false;
	const api: SegmentReplayApi = {
		info: () => {
			const take = recorder.current();
			return take && { time: take.time, finished: recorder.finished !== null, partial: take.partial };
		},
		watch: (report) => {
			if (busy) return;
			busy = true;
			const tell: SegmentReplayReport = (text, stillBusy) => {
				busy = stillBusy;
				try {
					report(text, stillBusy);
				} catch {} // the tab menu may be gone (panorama_reload)
			};
			try {
				exportAndWatch(recorder, tell);
			} catch (e) {
				$.Warning(`[SegmentReplay] ${String(e)}`);
				tell(`Failed: ${String(e)}`, false);
			}
		}
	};
	UiToolkitAPI.GetGlobalObject()[GLOBAL_KEY] = api;
}

function exportAndWatch(recorder: SegmentRecorder, report: SegmentReplayReport) {
	const take = recorder.current();
	if (!take) return report('Nothing recorded yet', false);
	const files = layoutFiles();
	if (!files) return report("The HUD customizer isn't loaded, can't save files", false);

	const data = exportTake(take, {
		id: `${Date.now()}`,
		map: MapCacheAPI.GetMapName(),
		gamemode: GameModeAPI.GetCurrentGameMode(),
		finished: recorder.finished !== null
	});
	if (!files.saveLayout(EXPORT_FILE, data)) return report("Couldn't save the recording", false);

	// Read it back: nothing else tells whether data that isn't a HUD layout survives. The helper may already have
	// taken the file, which is fine.
	if (files.listLayouts().includes(EXPORT_FILE)) {
		const back = files.loadLayout(EXPORT_FILE) as SegmentExport | null;
		if (back && !sameExport(data, back)) return report('The saved recording came back different', false);
	}
	$.Msg(`[SegmentReplay] saved ${data.count} samples, ${data.time}s`);
	report('Making the replay…', true);
	waitForHelper(files, data, HELPER_TIMEOUT / POLL, report);
}

function sameExport(a: SegmentExport, b: SegmentExport): boolean {
	return (
		`${b.id}` === a.id &&
		a.chunks.length === b.chunks?.length &&
		a.chunks.every((chunk, i) => chunk === b.chunks[i])
	);
}

function waitForHelper(files: LayoutFiles, data: SegmentExport, tries: number, report: SegmentReplayReport) {
	$.Schedule(POLL, () => {
		const status = files.listLayouts().includes(STATUS_FILE)
			? (files.loadLayout(STATUS_FILE) as SegmentStatus | null)
			: null;
		if (!status || `${status.id}` !== data.id) {
			if (tries > 1) waitForHelper(files, data, tries - 1, report);
			else report('No answer from the replay helper. Is it running?', false);
			return;
		}
		if (status.ok !== 'yes') return report(status.message || 'The helper failed', false);
		addToSaved(status, data);
		report('Replay ready', false);
		play(status);
	});
}

/** momtv/local/<map>/<account>-<map>-<unix seconds>-main-<time>.mtv */
const SAVED = /^momtv\/local\/[^/]+\/\d+-.*-(\d+)-main-([\d.]+)\.mtv$/;

/** The game doesn't see a new file in the map's saved replays before the next map load, so the leaderboard is told. */
function addToSaved({ file = '' }: SegmentStatus, { map, gamemode }: SegmentExport) {
	const [, date, time] = SAVED.exec(file) ?? [];
	if (!time) return;
	addMadeReplay({
		map,
		gamemode: Number(gamemode),
		file,
		date: Number(date),
		time: Number(time),
		steamID: UserAPI.GetXUID()
	});
}

/** The path goes into a console command, so only plain file names. */
const SAFE_PATH = /^[\w ()+./:\\-]+\.mtv$/;

function play({ file = '', path = '' }: SegmentStatus) {
	if (!SAFE_PATH.test(file)) return;
	$.DispatchEvent('HudTabMenu_ForceClose');
	GameInterfaceAPI.ConsoleCommand(`mom_tv_replay_watch ${file}`);
	// In case the game doesn't look for it from its own folder
	$.Schedule(2, () => {
		if ((MomentumReplayAPI.GetReplayState() as number) === REPLAY_NONE && SAFE_PATH.test(path))
			GameInterfaceAPI.ConsoleCommand(`mom_tv_replay_watch "${path}"`);
	});
}
