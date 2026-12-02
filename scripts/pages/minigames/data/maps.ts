import { parseLeadingJson } from 'common/parse-leading-json';

/**
 * Momentum map list for the map minigames (Map Guess, Higher or Lower, Tier Guess), fetched once per session from
 * the public API (api.momentum-mod.org is whitelisted) with stats, ~260 KB per 100 maps. Only maps with screenshots
 * are kept. Tiers aren't in that list (leaderboards would make it ~5x bigger): getMainTier() reads them from the
 * game's offline map cache, or fetches that one map with its leaderboards.
 */

const API = 'https://api.momentum-mod.org/v1/maps';
const PAGE = 100;
const CONCURRENT = 4;
const RETRIES = 2;

export interface MgMap {
	id: number;
	name: string;
	/** Screenshot URLs, large size (JPEG) */
	images: string[];
	/** Screenshot URLs, extra-large size (JPEG), same order */
	imagesXl: string[];
	/** Medium thumbnail (JPEG) */
	thumb: string;
	createdAt: number; // ms
	completions: number;
	uniqueCompletions: number;
	favorites: number;
}

export interface MapTier {
	tier: number;
	gamemode: number;
}

let mapsPromise: Promise<MgMap[]> | null = null;
const tierCache = new Map<number, MapTier | null>();

function getJson<T>(url: string, tries = RETRIES): Promise<T> {
	return new Promise((resolve, reject) => {
		const attempt = (left: number) => {
			try {
				$.AsyncWebRequest(url, {
					type: 'GET',
					complete: (d) => {
						const json = d.statusText === 'success' ? parseLeadingJson<T>(d.responseText) : null;
						if (json != null) resolve(json);
						else if (left > 0) $.Schedule(0.5, () => attempt(left - 1));
						else reject(`${url}: ${d.statusText}`);
					}
				});
			} catch (e) {
				reject(String(e));
			}
		};
		attempt(tries);
	});
}

function toMap(raw: any): MgMap | null {
	const imgs: any[] = Array.isArray(raw?.images) ? raw.images : [];
	if (typeof raw?.id !== 'number' || typeof raw?.name !== 'string' || imgs.length === 0) return null;
	const large = imgs.map((i) => i?.large ?? i?.medium).filter((u) => typeof u === 'string');
	if (large.length === 0) return null;
	return {
		id: raw.id,
		name: raw.name,
		images: large,
		imagesXl: imgs.map((i, k) => i?.xl ?? large[k]),
		thumb: raw.thumbnail?.medium ?? imgs[0]?.medium ?? large[0],
		createdAt: Date.parse(raw.createdAt ?? '') || 0,
		completions: Number(raw.stats?.completions) || 0,
		uniqueCompletions: Number(raw.stats?.uniqueCompletions) || 0,
		favorites: Number(raw.stats?.favorites) || 0
	};
}

/**
 * All maps with screenshots, sorted by id. Cached for the session (a failed load is retried on the next call).
 * `onProgress(loaded, total)` reports pages as they arrive.
 */
export function loadMaps(onProgress?: (loaded: number, total: number) => void): Promise<MgMap[]> {
	if (mapsPromise) return mapsPromise;
	mapsPromise = (async () => {
		const first = await getJson<{ totalCount: number; data: any[] }>(`${API}?take=${PAGE}&skip=0&expand=stats`);
		const total = Number(first?.totalCount) || 0;
		const pages: any[][] = [first?.data ?? []];
		let loaded = pages[0].length;
		onProgress?.(loaded, total);

		const skips: number[] = [];
		for (let skip = PAGE; skip < total; skip += PAGE) skips.push(skip);
		// A few requests at a time
		while (skips.length > 0) {
			const batch = skips.splice(0, CONCURRENT);
			const results = await Promise.all(
				batch.map((skip) => getJson<{ data: any[] }>(`${API}?take=${PAGE}&skip=${skip}&expand=stats`))
			);
			for (const r of results) {
				const data = r?.data ?? [];
				pages.push(data);
				loaded += data.length;
			}
			onProgress?.(loaded, total);
		}

		const maps = pages
			.flat()
			.map(toMap)
			.filter((m): m is MgMap => m !== null);
		// De-dupe (paging can shift if a map is added mid-load) and sort by id
		const byId = new Map(maps.map((m) => [m.id, m]));
		return [...byId.values()].sort((a, b) => a.id - b.id);
	})();
	mapsPromise.catch(() => (mapsPromise = null));
	return mapsPromise;
}

/** The main track's tier (style 0) from a leaderboard list, or null. */
function mainTierFrom(leaderboards: any[] | undefined): MapTier | null {
	const main = (leaderboards ?? []).filter(
		(l) => l?.trackType === 0 && l?.trackNum === 1 && typeof l?.tier === 'number' && l.tier > 0
	);
	const pick = main.find((l) => l.style === 0) ?? main[0];
	return pick ? { tier: pick.tier, gamemode: pick.gamemode } : null;
}

/** Main-track tier of a map: from the offline map cache, else fetched. Cached; null if the map has none. */
export async function getMainTier(id: number): Promise<MapTier | null> {
	if (tierCache.has(id)) return tierCache.get(id)!;
	let tier: MapTier | null = null;
	try {
		tier = mainTierFrom(MapCacheAPI.GetMapData(id)?.staticData?.leaderboards as any[]);
	} catch {}
	if (!tier) {
		try {
			const raw = await getJson<any>(`${API}/${id}?expand=leaderboards`);
			tier = mainTierFrom(raw?.leaderboards);
		} catch {}
	}
	tierCache.set(id, tier);
	return tier;
}

/** Localized gamemode name, e.g. "Surf" */
export function gamemodeName(gamemode: number): string {
	try {
		return $.Localize(GameModeAPI.GetGameModeName(gamemode as any));
	} catch {
		return '';
	}
}

/** Maps whose name matches `query`: prefix matches first, then substring matches. */
export function searchMaps(maps: MgMap[], query: string, limit = 6): MgMap[] {
	const q = query.trim().toLowerCase();
	if (!q) return [];
	const prefix: MgMap[] = [];
	const contains: MgMap[] = [];
	for (const m of maps) {
		const n = m.name.toLowerCase();
		// Also match without the gamemode prefix ("kraken" finds surf_kraken)
		const bare = n.includes('_') ? n.slice(n.indexOf('_') + 1) : n;
		if (n.startsWith(q) || bare.startsWith(q)) prefix.push(m);
		else if (n.includes(q)) contains.push(m);
		if (prefix.length >= limit) break;
	}
	return [...prefix, ...contains].slice(0, limit);
}
