import type { LeaderboardRecord } from 'common/leaderboard';

/**
 * Segment replays that were written to the map's saved replays since it was loaded. The game reads that folder on map
 * load only and has nothing to make it read it again, so until then the leaderboard adds these to its Saved Replays.
 * On the global object, as the Segment Timer, which adds them, and the leaderboard live in different JS contexts.
 */
export interface MadeReplay {
	map: string;
	gamemode: number;
	/** From the game's folder, for mom_tv_replay_watch */
	file: string;
	time: number;
	/** Unix seconds */
	date: number;
	steamID: string;
}

/** A row of the shown list: `index` is its place in the engine's page, `file` is there instead for one of ours. */
export interface SavedRow {
	record: LeaderboardRecord;
	index: number;
	file?: string;
}

const GLOBAL_KEY = 'segmentReplaysMade';

export function madeReplays(): MadeReplay[] {
	return (UiToolkitAPI.GetGlobalObject()[GLOBAL_KEY] as MadeReplay[] | undefined) ?? [];
}

export function addMadeReplay(replay: MadeReplay) {
	UiToolkitAPI.GetGlobalObject()[GLOBAL_KEY] = [...madeReplays(), replay];
}

/** On map load: the game has them all now. */
export function clearMadeReplays() {
	UiToolkitAPI.GetGlobalObject()[GLOBAL_KEY] = [];
}

const NAME = 'SEGMENTED RUN';

/** The engine's page with our replays among them by time, without those it has itself. */
export function withMadeReplays(
	records: readonly LeaderboardRecord[],
	made: readonly MadeReplay[],
	firstPage: boolean,
	lastPage: boolean
): SavedRow[] {
	const rows: SavedRow[] = records.map((record, index) => ({ record, index }));
	const from = records[0]?.runTime,
		to = records[records.length - 1]?.runTime;
	const ours = made.filter(
		(x) =>
			(firstPage || (from !== undefined && x.time >= from)) &&
			(lastPage || (to !== undefined && x.time < to)) &&
			!records.some((r) => Math.abs(r.runTime - x.time) < 0.002 && Math.abs(Number(r.date) - x.date) <= 10)
	);
	for (const x of [...ours].sort((a, b) => a.time - b.time)) {
		let at = rows.findIndex((r) => r.record.runTime > x.time);
		if (at < 0) at = rows.length;
		const before = rows[at - 1]?.record.rank;
		const rank = before !== undefined ? before + 1 : (rows[at]?.record.rank ?? 1);
		for (let i = at; i < rows.length; i++) {
			rows[i] = { ...rows[i], record: { ...rows[i].record, rank: rows[i].record.rank + 1 } };
		}
		const record = { rank, playerName: NAME, steamID: x.steamID, runTime: x.time, date: `${x.date}` };
		rows.splice(at, 0, { record: record as unknown as LeaderboardRecord, index: -1, file: x.file });
	}
	return rows;
}
