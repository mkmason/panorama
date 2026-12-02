/**
 * Shared pieces for the Minigames page (see MINIGAMES_PLAN.md): the game module interface, the context a game gets,
 * per-game saved data, and daily-puzzle helpers.
 */

export type MinigameCategory = 'daily' | 'arcade';

export interface MinigameInfo {
	id: string;
	name: string;
	category: MinigameCategory;
	/** One line for the card */
	tagline: string;
	/** Longer description for the details panel (HTML allowed) */
	details: string;
	/** Where its data comes from */
	source: string;
}

/** A running game. */
export interface MinigameInstance {
	/** Called when the player leaves; the stage's children are deleted after this. */
	unmount(): void;
}

/** A built game: its info plus how to start it. */
export interface MinigameDef extends MinigameInfo {
	create(ctx: MinigameContext): MinigameInstance;
	/** One line of saved stats for the details panel (HTML allowed), or '' */
	summary?(store: MinigameStore): string;
}

export interface MinigameContext {
	/** Panel to build the game into (fills the game view) */
	stage: Panel;
	/** Status line in the game header */
	setStatus(text: string): void;
	/** Per-game saved data */
	store: MinigameStore;
	/** Show a copyable result (empty string hides it) */
	share(text: string): void;
	/** False once the player has left: stop scheduled loops when this turns false */
	alive(): boolean;
}

/** JSON values saved per game in persistentStorage under `minigames.<id>`. */
export class MinigameStore {
	private readonly key: string;

	constructor(id: string) {
		this.key = `minigames.${id}`;
	}

	private all(): Record<string, unknown> {
		const v = $.persistentStorage.getItem(this.key);
		return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
	}

	get<T>(name: string, fallback: T): T {
		const v = this.all()[name];
		return v === undefined || v === null ? fallback : (v as T);
	}

	set(name: string, value: unknown) {
		const data = this.all();
		data[name] = value;
		$.persistentStorage.setItem(this.key, data as any);
	}
}

// --- Daily puzzles ---------------------------------------------------------------------------------------------

/** YYYYMMDD of the UTC day: the seed for daily puzzles, so everyone gets the same one. */
export function dailySeed(date = new Date()): number {
	return date.getUTCFullYear() * 10000 + (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
}

/** YYYY-MM-DD of the UTC day */
export function dailyLabel(date = new Date()): string {
	return date.toISOString().slice(0, 10);
}

/** ms until the next UTC midnight (the next daily) */
export function msUntilNextDaily(now = new Date()): number {
	const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
	return next - now.getTime();
}

/** Seeded PRNG (mulberry32) for reproducible puzzles: returns floats in [0, 1). */
export function seededRandom(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Shuffle in place with the given random source. */
export function shuffle<T>(arr: T[], rand: () => number = Math.random): T[] {
	for (let i = arr.length - 1; i > 0; i--) {
		const j = Math.floor(rand() * (i + 1));
		[arr[i], arr[j]] = [arr[j], arr[i]];
	}
	return arr;
}

/** Record today's daily result and update the streak (continues only if yesterday was played and won). */
export function recordDaily(store: MinigameStore, won: boolean): { streak: number; bestStreak: number } {
	const today = dailySeed();
	const yesterday = dailySeed(new Date(Date.now() - 86400000));
	const last = store.get<number>('lastDaily', 0);
	let streak = store.get<number>('streak', 0);
	if (last !== today) {
		streak = won ? (last === yesterday ? streak + 1 : 1) : 0;
		store.set('lastDaily', today);
		store.set('streak', streak);
		store.set('played', store.get<number>('played', 0) + 1);
		if (won) store.set('wins', store.get<number>('wins', 0) + 1);
	}
	const bestStreak = Math.max(streak, store.get<number>('bestStreak', 0));
	store.set('bestStreak', bestStreak);
	return { streak, bestStreak };
}

// --- Formatting ------------------------------------------------------------------------------------------------

/** 1:05:03 / 5:03 for durations; `ms` true adds .123 */
export function formatDuration(totalMs: number, ms = false): string {
	const t = Math.max(0, totalMs);
	const h = Math.floor(t / 3600000);
	const m = Math.floor((t % 3600000) / 60000);
	const s = Math.floor((t % 60000) / 1000);
	const pad = (n: number) => String(n).padStart(2, '0');
	let out = h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
	if (ms) out += `.${String(Math.floor(t % 1000)).padStart(3, '0')}`;
	return out;
}

// --- Panel helpers ---------------------------------------------------------------------------------------------

/** A styled minigames button with a label. */
export function makeButton(parent: GenericPanel, text: string, onClick: () => void, extraClass = ''): Button {
	const btn = $.CreatePanel('Button', parent, '', { class: `minigames__btn ${extraClass}`.trim() });
	$.CreatePanel('Label', btn, '', { class: 'minigames__btn-text', text });
	btn.SetPanelEvent('onactivate', onClick);
	return btn;
}

export function makeLabel(parent: GenericPanel, text: string, cls: string): Label {
	return $.CreatePanel('Label', parent, '', { class: cls, text });
}

/** Panel size in layout px (unscaled), 0 before layout. */
export function layoutSize(panel: GenericPanel): { w: number; h: number } {
	return {
		w: panel.actuallayoutwidth / (panel.actualuiscale_x || 1),
		h: panel.actuallayoutheight / (panel.actualuiscale_y || 1)
	};
}

/** Run `fn` once `panel` has a size (polls each frame, gives up after ~2 s). */
export function whenLaidOut(
	panel: GenericPanel,
	alive: () => boolean,
	fn: (w: number, h: number) => void,
	tries = 120
) {
	if (!alive() || !panel.IsValid()) return;
	const { w, h } = layoutSize(panel);
	if (w > 0 && h > 0) fn(w, h);
	else if (tries > 0) $.Schedule(0, () => whenLaidOut(panel, alive, fn, tries - 1));
}
