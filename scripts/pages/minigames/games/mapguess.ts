import {
	MinigameContext,
	MinigameDef,
	MinigameInstance,
	MinigameStore,
	dailyLabel,
	dailySeed,
	formatDuration,
	makeButton,
	makeLabel,
	msUntilNextDaily,
	recordDaily,
	seededRandom
} from 'pages/minigames/framework';
import { MgMap, gamemodeName, getMainTier, loadGamemodeMapIds, loadMaps, searchMaps } from 'pages/minigames/data/maps';
import { Gamemode } from 'common/web/enums/gamemode.enum';

/**
 * Map Guess (daily, Momentum API)
 * A zoomed-in crop of one map screenshot; each wrong guess zooms out a step. Six guesses. The daily map is picked
 * by a seed from the UTC date among maps created before that day (so maps added during the day don't change it).
 * Practice mode picks a random map, optionally from one gamemode, and isn't recorded.
 */

const ZOOMS = [6, 4, 3, 2, 1.5, 1];
const MAX_GUESSES = ZOOMS.length;
const VIEW_W = 768; // px, the crop view (16:9)
const VIEW_H = 432;

const ALL_MODES = 0;
/** Practice gamemode choices. Climb (Momentum) is left out: no maps have leaderboards in it. */
const PRACTICE_MODES: number[] = [
	ALL_MODES,
	Gamemode.SURF,
	Gamemode.BHOP,
	Gamemode.BHOP_HL1,
	Gamemode.CLIMB_KZT,
	Gamemode.CLIMB_16,
	Gamemode.RJ,
	Gamemode.SJ,
	Gamemode.AHOP,
	Gamemode.CONC,
	Gamemode.DEFRAG_CPM,
	Gamemode.DEFRAG_VQ3,
	Gamemode.DEFRAG_VTG
];

interface DailySave {
	date: number;
	guesses: string[];
	solved: boolean;
}

interface Puzzle {
	map: MgMap;
	image: string;
	fx: number; // focus point, 0..1
	fy: number;
	daily: boolean;
}

class MapGuessGame implements MinigameInstance {
	private readonly root: Panel;
	private readonly view: Panel;
	private readonly img: Image;
	private readonly guessList: Panel;
	private readonly entry: TextEntry;
	private readonly suggestions: Panel;
	private readonly inputRow: Panel;
	private readonly endBox: Panel;
	private readonly modeRow: Panel;
	private readonly modeButtons = new Map<number, Button>();
	private maps: MgMap[] = [];
	/** Maps offered as suggestions: all, or the practice gamemode's */
	private pool: MgMap[] = [];
	private practiceMode: number;
	/** Bumped on every start, so a gamemode list that arrives late is dropped */
	private startId = 0;
	private puzzle: Puzzle | null = null;
	private guesses: string[] = [];
	private solved = false;
	private over = false;

	constructor(private readonly ctx: MinigameContext) {
		this.root = $.CreatePanel('Panel', ctx.stage, '', { class: 'mg' });

		const bar = $.CreatePanel('Panel', this.root, '', { class: 'minigames__toolbar' });
		makeButton(bar, 'DAILY', () => this.startDaily(), 'mg__mode mg__mode--daily');
		makeButton(bar, 'PRACTICE', () => this.startPractice(), 'mg__mode mg__mode--practice');
		makeLabel(bar, 'Each wrong guess zooms out. Six guesses.', 'minigames__hint');

		const savedMode = ctx.store.get<number>('practiceMode', ALL_MODES);
		this.practiceMode = PRACTICE_MODES.includes(savedMode) ? savedMode : ALL_MODES;
		this.modeRow = $.CreatePanel('Panel', this.root, '', { class: 'mg__modes' });
		for (const mode of PRACTICE_MODES) {
			const name = mode === ALL_MODES ? 'All' : gamemodeName(mode);
			this.modeButtons.set(
				mode,
				makeButton(this.modeRow, name, () => this.selectPracticeMode(mode), 'mg__gamemode')
			);
		}
		this.modeRow.visible = false;

		const body = $.CreatePanel('Panel', this.root, '', { class: 'mg__body' });
		this.view = $.CreatePanel('Panel', body, '', { class: 'mg__view' });
		this.view.style.width = `${VIEW_W}px`;
		this.view.style.height = `${VIEW_H}px`;
		this.img = $.CreatePanel('Image', this.view, '', { class: 'mg__img', scaling: 'stretch' });

		const side = $.CreatePanel('Panel', body, '', { class: 'mg__side' });
		this.inputRow = $.CreatePanel('Panel', side, '', { class: 'mg__inputrow' });
		this.entry = $.CreatePanel('TextEntry', this.inputRow, '', {
			class: 'textentry mg__entry',
			maxchars: '64',
			placeholder: 'Map name…'
		});
		this.entry.SetPanelEvent('ontextentrychange', () => this.updateSuggestions());
		this.entry.SetPanelEvent('ontextentrysubmit', () => this.submit(this.entry.text));
		makeButton(this.inputRow, 'GUESS', () => this.submit(this.entry.text), 'minigames__btn--primary');
		this.suggestions = $.CreatePanel('Panel', side, '', { class: 'mg__suggestions' });
		this.guessList = $.CreatePanel('Panel', side, '', { class: 'mg__guesses' });
		this.endBox = $.CreatePanel('Panel', side, '', { class: 'mg__end' });

		ctx.setStatus('Loading maps…');
		loadMaps((n, total) => ctx.alive() && ctx.setStatus(`Loading maps… ${n} / ${total}`))
			.then((maps) => {
				if (!ctx.alive()) return;
				this.maps = maps;
				this.startDaily();
			})
			.catch((e) => {
				if (ctx.alive()) ctx.setStatus(`Couldn't load the map list (${String(e)}). Try again later.`);
			});
	}

	unmount() {
		// Nothing to stop: the countdown checks ctx.alive()
	}

	private setMode(daily: boolean) {
		for (const b of this.root.FindChildrenWithClassTraverse('mg__mode'))
			b.SetHasClass('minigames__btn--active', b.HasClass(daily ? 'mg__mode--daily' : 'mg__mode--practice'));
		this.modeRow.visible = !daily;
		for (const [mode, b] of this.modeButtons) b.SetHasClass('minigames__btn--active', mode === this.practiceMode);
	}

	private pick(rand: () => number, pool: MgMap[], daily: boolean): Puzzle | null {
		if (pool.length === 0) return null;
		const map = pool[Math.floor(rand() * pool.length)];
		const k = Math.floor(rand() * map.imagesXl.length);
		return { map, image: map.imagesXl[k], fx: 0.2 + rand() * 0.6, fy: 0.2 + rand() * 0.6, daily };
	}

	private startDaily() {
		if (this.maps.length === 0) return;
		this.startId++;
		this.setMode(true);
		this.pool = this.maps;
		const seed = dailySeed();
		const dayStart = Date.UTC(Math.floor(seed / 10000), Math.floor((seed % 10000) / 100) - 1, seed % 100);
		const pool = this.maps.filter((m) => m.createdAt > 0 && m.createdAt < dayStart);
		const puzzle = this.pick(seededRandom(seed), pool.length > 0 ? pool : this.maps, true);
		if (!puzzle) return;
		const save = this.ctx.store.get<DailySave | null>('daily', null);
		const resume = save?.date === seed ? save : null;
		this.begin(puzzle, resume?.guesses ?? [], resume?.solved ?? false);
		if (!this.over) this.ctx.setStatus(`Daily map for ${dailyLabel()}`);
	}

	private selectPracticeMode(mode: number) {
		this.practiceMode = mode;
		this.ctx.store.set('practiceMode', mode);
		this.startPractice();
	}

	private startPractice() {
		if (this.maps.length === 0) return;
		const id = ++this.startId;
		const mode = this.practiceMode;
		this.setMode(false);
		if (mode === ALL_MODES) {
			this.beginPractice(this.maps, 'Practice: a random map, not recorded');
			return;
		}

		// No guessing on the previous puzzle while the gamemode's maps load
		this.puzzle = null;
		this.inputRow.visible = false;
		this.suggestions.RemoveAndDeleteChildren();
		const name = gamemodeName(mode);
		const current = () => this.ctx.alive() && this.startId === id;
		this.ctx.setStatus(`Loading ${name} maps…`);
		loadGamemodeMapIds(mode, (n, total) => current() && this.ctx.setStatus(`Loading ${name} maps… ${n} / ${total}`))
			.then((ids) => {
				if (!current()) return;
				const pool = this.maps.filter((m) => ids.has(m.id));
				if (pool.length > 0)
					this.beginPractice(pool, `Practice: a random ${name} map (of ${pool.length}), not recorded`);
				else this.practiceFallback(`No ${name} maps found: picked from all maps instead`);
			})
			.catch(() => {
				if (current()) this.practiceFallback(`Couldn't load the ${name} maps: picked from all maps instead`);
			});
	}

	private practiceFallback(status: string) {
		this.practiceMode = ALL_MODES;
		this.setMode(false);
		this.beginPractice(this.maps, status);
	}

	private beginPractice(pool: MgMap[], status: string) {
		const puzzle = this.pick(Math.random, pool, false);
		if (!puzzle) return;
		this.pool = pool;
		this.begin(puzzle, [], false);
		this.ctx.setStatus(status);
	}

	private begin(puzzle: Puzzle, guesses: string[], solved: boolean) {
		this.puzzle = puzzle;
		this.guesses = [...guesses];
		this.solved = solved;
		this.over = solved || guesses.length >= MAX_GUESSES;
		this.ctx.share('');
		this.img.SetImage(puzzle.image);
		this.entry.text = '';
		this.suggestions.RemoveAndDeleteChildren();
		this.guessList.RemoveAndDeleteChildren();
		this.endBox.RemoveAndDeleteChildren();
		for (const g of this.guesses) this.addGuessRow(g, g.toLowerCase() === puzzle.map.name.toLowerCase());
		this.applyZoom();
		this.inputRow.visible = !this.over;
		if (this.over) this.showEnd(false);
		else this.ctx.setStatus(`${MAX_GUESSES - this.guesses.length} guesses left`);
	}

	/** Size and offset the screenshot so the focus point stays in view at the current zoom. */
	private applyZoom() {
		if (!this.puzzle) return;
		const z = this.over ? 1 : ZOOMS[Math.min(this.guesses.length, ZOOMS.length - 1)];
		const w = VIEW_W * z;
		const h = VIEW_H * z;
		const x = Math.min(0, Math.max(VIEW_W - w, VIEW_W / 2 - this.puzzle.fx * w));
		const y = Math.min(0, Math.max(VIEW_H - h, VIEW_H / 2 - this.puzzle.fy * h));
		this.img.style.width = `${w}px`;
		this.img.style.height = `${h}px`;
		this.img.style.position = `${Math.round(x)}px ${Math.round(y)}px 0px`;
	}

	private updateSuggestions() {
		this.suggestions.RemoveAndDeleteChildren();
		if (this.over) return;
		for (const m of searchMaps(this.pool, this.entry.text)) {
			makeButton(this.suggestions, m.name, () => this.submit(m.name), 'mg__suggestion');
		}
	}

	private submit(text: string) {
		const puzzle = this.puzzle;
		if (!puzzle || this.over) return;
		const name = text.trim().toLowerCase();
		if (!name) return;
		const map = this.maps.find((m) => m.name.toLowerCase() === name);
		if (!map) {
			this.ctx.setStatus(`"${text.trim()}" isn't a map name: pick one from the suggestions`);
			return;
		}
		if (this.guesses.some((g) => g.toLowerCase() === name)) {
			this.ctx.setStatus('Already guessed');
			return;
		}
		const right = map.id === puzzle.map.id;
		this.guesses.push(map.name);
		this.addGuessRow(map.name, right);
		this.entry.text = '';
		this.suggestions.RemoveAndDeleteChildren();
		this.solved = right;
		this.over = right || this.guesses.length >= MAX_GUESSES;
		if (puzzle.daily)
			this.ctx.store.set('daily', { date: dailySeed(), guesses: this.guesses, solved: right } as DailySave);
		this.applyZoom();
		if (this.over) {
			this.inputRow.visible = false;
			this.showEnd(true);
		} else {
			this.ctx.setStatus(`Not it. ${MAX_GUESSES - this.guesses.length} guesses left`);
		}
	}

	private addGuessRow(name: string, right: boolean) {
		const row = $.CreatePanel('Panel', this.guessList, '', {
			class: `mg__guess ${right ? 'mg__guess--right' : 'mg__guess--wrong'}`
		});
		makeLabel(row, `${this.guessList.GetChildCount()}. ${name}`, 'mg__guess-text');
	}

	/** End of a puzzle. `fresh`: it just ended now (record the daily result) rather than being resumed. */
	private showEnd(fresh: boolean) {
		const puzzle = this.puzzle!;
		const n = this.guesses.length;
		makeLabel(this.endBox, this.solved ? `Got it in ${n}!` : 'Out of guesses', 'mg__end-title');
		makeLabel(this.endBox, puzzle.map.name, 'mg__end-name');
		const info = makeLabel(this.endBox, '', 'mg__end-info');
		const mode = puzzle.daily || this.practiceMode === ALL_MODES ? undefined : this.practiceMode;
		void getMainTier(puzzle.map.id, mode).then((t) => {
			if (t && info.IsValid()) info.text = `${gamemodeName(t.gamemode)} · Tier ${t.tier}`;
		});

		if (!puzzle.daily) {
			makeButton(this.endBox, 'ANOTHER', () => this.startPractice(), 'minigames__btn--primary');
			this.ctx.setStatus(this.solved ? 'Solved (practice)' : 'Practice over');
			return;
		}

		const store = this.ctx.store;
		if (fresh) {
			recordDaily(store, this.solved);
			if (this.solved) {
				const dist = store.get<number[]>('dist', [0, 0, 0, 0, 0, 0]);
				dist[n - 1] = (dist[n - 1] ?? 0) + 1;
				store.set('dist', dist);
			}
		}
		const streak = store.get<number>('streak', 0);
		makeLabel(this.endBox, `Streak ${streak} · best ${store.get<number>('bestStreak', 0)}`, 'mg__end-info');
		const countdown = makeLabel(this.endBox, '', 'mg__end-info');
		const tick = () => {
			if (!this.ctx.alive() || !countdown.IsValid()) return;
			countdown.text = `Next map in ${formatDuration(msUntilNextDaily())}`;
			$.Schedule(1, tick);
		};
		tick();

		const squares = this.guesses
			.map((g) => (g.toLowerCase() === puzzle.map.name.toLowerCase() ? '🟩' : '🟥'))
			.join('');
		this.ctx.share(`Momentum Map Guess ${dailyLabel()} ${squares} ${this.solved ? n : 'X'}/${MAX_GUESSES}`);
		this.ctx.setStatus(
			this.solved ? 'Solved! Come back tomorrow for a new map.' : 'Come back tomorrow for a new map.'
		);
	}
}

export const mapGuessGame: MinigameDef = {
	id: 'mapguess',
	name: 'Map Guess',
	category: 'daily',
	tagline: 'Name the Momentum map from a zoomed-in screenshot',
	details:
		'A tight crop of a map screenshot that zooms out after each wrong guess. Six guesses; the map changes every day at 00:00 UTC. Practice mode gives random maps, from all gamemodes or one you pick.',
	source: 'Momentum API',
	create: (ctx) => new MapGuessGame(ctx),
	summary: (store: MinigameStore) => {
		const played = store.get<number>('played', 0);
		if (!played) return '';
		const save = store.get<DailySave | null>('daily', null);
		const today = save?.date === dailySeed() && (save.solved || save.guesses.length >= MAX_GUESSES);
		return (
			`Played ${played} · won ${store.get<number>('wins', 0)} · streak ${store.get<number>('streak', 0)} (best ${store.get<number>('bestStreak', 0)})` +
			(today ? '<br>Today: done' : '<br>Today: not played yet')
		);
	}
};
