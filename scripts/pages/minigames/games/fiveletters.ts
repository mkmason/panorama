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
	seededRandom,
	shuffle
} from 'pages/minigames/framework';
import { ANSWERS } from 'pages/minigames/data/words';
import { parseLeadingJson } from 'common/parse-leading-json';

/**
 * Five Letters (daily, local word list)
 * Guess the five-letter word in six tries. Each letter is marked: right spot / in the word / not in it (duplicate
 * letters are counted properly). The daily word walks through a fixed shuffle of ANSWERS one day at a time, so no
 * word repeats until the list runs out. Guesses not in ANSWERS are checked with dictionaryapi.dev (needs
 * api.dictionaryapi.dev in domain_whitelist.kv3); if that can't be reached, any five letters are accepted.
 */

const LEN = 5;
const ROWS = 6;
const SHUFFLE_SEED = 0x5f3759df; // fixed: the order of daily words
const DICT_API = 'https://api.dictionaryapi.dev/api/v2/entries/en/';
const KEY_ROWS = ['QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'];

type Mark = 'correct' | 'present' | 'absent';

interface DailySave {
	date: number;
	guesses: string[];
	done: boolean;
	won: boolean;
}

const ORDER = shuffle([...ANSWERS], seededRandom(SHUFFLE_SEED));
const ANSWER_SET = new Set(ANSWERS);
/** Words checked with the dictionary this session: true = real word */
const dictCache = new Map<string, boolean>();

function dailyWord(): string {
	const seed = dailySeed();
	const day = Math.floor(
		Date.UTC(Math.floor(seed / 10000), Math.floor((seed % 10000) / 100) - 1, seed % 100) / 86400000
	);
	return ORDER[day % ORDER.length];
}

/** Marks for a guess, handling repeated letters (each answer letter is used once). */
export function score(guess: string, answer: string): Mark[] {
	const marks: Mark[] = Array.from({ length: LEN }, () => 'absent');
	const left = new Map<string, number>();
	for (let i = 0; i < LEN; i++) {
		if (guess[i] === answer[i]) marks[i] = 'correct';
		else left.set(answer[i], (left.get(answer[i]) ?? 0) + 1);
	}
	for (let i = 0; i < LEN; i++) {
		if (marks[i] === 'correct') continue;
		const n = left.get(guess[i]) ?? 0;
		if (n > 0) {
			marks[i] = 'present';
			left.set(guess[i], n - 1);
		}
	}
	return marks;
}

/** Is it a word? Resolves true when the dictionary can't be reached (not whitelisted / offline). */
function isWord(word: string): Promise<boolean> {
	if (ANSWER_SET.has(word)) return Promise.resolve(true);
	if (dictCache.has(word)) return Promise.resolve(dictCache.get(word)!);
	return new Promise((resolve) => {
		try {
			$.AsyncWebRequest(DICT_API + word, {
				type: 'GET',
				complete: (d) => {
					const json = parseLeadingJson<any>(d.responseText ?? '');
					// A found word returns an array; an unknown one returns { title: "No Definitions Found" }
					const known = Array.isArray(json) ? true : json?.title ? false : null;
					if (known === null)
						resolve(true); // request failed: don't block the player
					else {
						dictCache.set(word, known);
						resolve(known);
					}
				}
			});
		} catch {
			resolve(true); // host not whitelisted
		}
	});
}

class FiveLettersGame implements MinigameInstance {
	private readonly root: Panel;
	private readonly tiles: Label[][] = [];
	private readonly tilePanels: Panel[][] = [];
	private readonly keys = new Map<string, Button>();
	private readonly entry: TextEntry;
	private readonly endBox: Panel;
	private answer = '';
	private daily = true;
	private guesses: string[] = [];
	private current = '';
	private over = false;
	private checking = false;

	constructor(private readonly ctx: MinigameContext) {
		this.root = $.CreatePanel('Panel', ctx.stage, '', { class: 'fl' });
		const bar = $.CreatePanel('Panel', this.root, '', { class: 'minigames__toolbar' });
		makeButton(bar, 'DAILY', () => this.start(true), 'fl__mode fl__mode--daily');
		makeButton(bar, 'PRACTICE', () => this.start(false), 'fl__mode fl__mode--practice');
		makeLabel(bar, 'Type, or click the letters. Enter submits.', 'minigames__hint');

		const body = $.CreatePanel('Panel', this.root, '', { class: 'fl__body' });
		const grid = $.CreatePanel('Panel', body, '', { class: 'fl__grid' });
		for (let r = 0; r < ROWS; r++) {
			const row = $.CreatePanel('Panel', grid, '', { class: 'fl__row' });
			this.tiles.push([]);
			this.tilePanels.push([]);
			for (let c = 0; c < LEN; c++) {
				const tile = $.CreatePanel('Panel', row, '', { class: 'fl__tile' });
				this.tilePanels[r].push(tile);
				this.tiles[r].push(makeLabel(tile, '', 'fl__letter'));
			}
		}

		// Typing goes through a TextEntry (Panorama has no page-level key events); kept in sync with `current`
		this.entry = $.CreatePanel('TextEntry', body, '', {
			class: 'textentry fl__entry',
			maxchars: String(LEN),
			placeholder: 'Type your guess…'
		});
		this.entry.SetPanelEvent('ontextentrychange', () => this.onTyped());
		this.entry.SetPanelEvent('ontextentrysubmit', () => void this.submit());

		const kb = $.CreatePanel('Panel', body, '', { class: 'fl__keyboard' });
		KEY_ROWS.forEach((letters, i) => {
			const row = $.CreatePanel('Panel', kb, '', { class: 'fl__keyrow' });
			if (i === 2) makeButton(row, 'ENTER', () => void this.submit(), 'fl__key fl__key--wide');
			for (const ch of letters)
				this.keys.set(
					ch,
					makeButton(row, ch, () => this.type(ch), 'fl__key')
				);
			if (i === 2) makeButton(row, '⌫', () => this.backspace(), 'fl__key fl__key--wide');
		});

		this.endBox = $.CreatePanel('Panel', body, '', { class: 'fl__end' });
		this.start(true);
	}

	unmount() {
		this.over = true;
	}

	private start(daily: boolean) {
		this.daily = daily;
		for (const b of this.root.FindChildrenWithClassTraverse('fl__mode'))
			b.SetHasClass('minigames__btn--active', b.HasClass(daily ? 'fl__mode--daily' : 'fl__mode--practice'));
		this.ctx.share('');
		this.endBox.RemoveAndDeleteChildren();
		this.answer = daily ? dailyWord() : ANSWERS[Math.floor(Math.random() * ANSWERS.length)];
		this.guesses = [];
		this.current = '';
		this.over = false;
		for (const k of this.keys.values())
			for (const m of ['correct', 'present', 'absent']) k.RemoveClass(`fl__key--${m}`);

		if (daily) {
			const save = this.ctx.store.get<DailySave | null>('daily', null);
			if (save?.date === dailySeed()) this.guesses = save.guesses.filter((g) => g.length === LEN);
		}
		this.redraw();
		if (this.guesses.at(-1) === this.answer || this.guesses.length >= ROWS) {
			this.over = true;
			this.showEnd(false);
		} else {
			this.ctx.setStatus(daily ? `Daily word for ${dailyLabel()}` : 'Practice: a random word, not recorded');
			this.entry.SetFocus();
		}
	}

	private onTyped() {
		const clean = this.entry.text
			.toUpperCase()
			.replace(/[^A-Z]/g, '')
			.slice(0, LEN);
		if (this.over) {
			if (this.entry.text) this.entry.text = '';
			return;
		}
		if (clean !== this.entry.text) this.entry.text = clean;
		this.current = clean.toLowerCase();
		this.drawCurrent();
	}

	private type(ch: string) {
		if (this.over || this.current.length >= LEN) return;
		this.current += ch.toLowerCase();
		this.entry.text = this.current.toUpperCase();
		this.drawCurrent();
	}

	private backspace() {
		if (this.over) return;
		this.current = this.current.slice(0, -1);
		this.entry.text = this.current.toUpperCase();
		this.drawCurrent();
	}

	private drawCurrent() {
		const r = this.guesses.length;
		if (r >= ROWS) return;
		for (let c = 0; c < LEN; c++) {
			const ch = this.current[c] ?? '';
			this.tiles[r][c].text = ch.toUpperCase();
			this.tilePanels[r][c].SetHasClass('fl__tile--filled', !!ch);
		}
	}

	private redraw() {
		for (let r = 0; r < ROWS; r++) {
			const g = this.guesses[r];
			const marks = g ? score(g, this.answer) : null;
			for (let c = 0; c < LEN; c++) {
				const tile = this.tilePanels[r][c];
				this.tiles[r][c].text = g ? g[c].toUpperCase() : '';
				for (const m of ['correct', 'present', 'absent']) tile.SetHasClass(`fl__tile--${m}`, marks?.[c] === m);
				tile.SetHasClass('fl__tile--filled', !!g);
			}
			if (g && marks) this.colorKeys(g, marks);
		}
		this.drawCurrent();
	}

	/** Keyboard keys keep their best mark (correct > present > absent). */
	private colorKeys(guess: string, marks: Mark[]) {
		const rank: Record<Mark, number> = { absent: 1, present: 2, correct: 3 };
		for (let i = 0; i < LEN; i++) {
			const key = this.keys.get(guess[i].toUpperCase());
			if (!key) continue;
			const cur: Mark | null = key.HasClass('fl__key--correct')
				? 'correct'
				: key.HasClass('fl__key--present')
					? 'present'
					: key.HasClass('fl__key--absent')
						? 'absent'
						: null;
			if (cur && rank[cur] >= rank[marks[i]]) continue;
			for (const m of ['correct', 'present', 'absent']) key.SetHasClass(`fl__key--${m}`, m === marks[i]);
		}
	}

	private async submit() {
		if (this.over || this.checking) return;
		const guess = this.current;
		if (guess.length < LEN) {
			this.ctx.setStatus('Not enough letters');
			return;
		}
		this.checking = true;
		const ok = await isWord(guess);
		this.checking = false;
		if (!this.ctx.alive() || this.over) return;
		if (!ok) {
			this.ctx.setStatus(`"${guess.toUpperCase()}" isn't in the word list`);
			return;
		}

		this.guesses.push(guess);
		this.current = '';
		this.entry.text = '';
		this.redraw();
		if (this.daily)
			this.ctx.store.set('daily', {
				date: dailySeed(),
				guesses: this.guesses,
				done: false,
				won: false
			} as DailySave);

		if (guess === this.answer || this.guesses.length >= ROWS) {
			this.over = true;
			this.showEnd(true);
		} else {
			this.ctx.setStatus(`${ROWS - this.guesses.length} guesses left`);
			this.entry.SetFocus();
		}
	}

	private showEnd(fresh: boolean) {
		const won = this.guesses.at(-1) === this.answer;
		const n = this.guesses.length;
		makeLabel(this.endBox, won ? `Got it in ${n}!` : `The word was ${this.answer.toUpperCase()}`, 'fl__end-title');

		const grid = this.guesses
			.map((g) =>
				score(g, this.answer)
					.map((m) => (m === 'correct' ? '🟩' : m === 'present' ? '🟨' : '⬛'))
					.join('')
			)
			.join('\n');

		if (!this.daily) {
			makeButton(this.endBox, 'ANOTHER', () => this.start(false), 'minigames__btn--primary');
			this.ctx.setStatus(won ? 'Solved (practice)' : 'Practice over');
			return;
		}

		const store = this.ctx.store;
		if (fresh) {
			store.set('daily', { date: dailySeed(), guesses: this.guesses, done: true, won } as DailySave);
			recordDaily(store, won);
			if (won) {
				const dist = store.get<number[]>('dist', [0, 0, 0, 0, 0, 0]);
				dist[n - 1] = (dist[n - 1] ?? 0) + 1;
				store.set('dist', dist);
			}
		}
		makeLabel(
			this.endBox,
			`Streak ${store.get<number>('streak', 0)} · best ${store.get<number>('bestStreak', 0)}`,
			'fl__end-info'
		);
		const countdown = makeLabel(this.endBox, '', 'fl__end-info');
		const tick = () => {
			if (!this.ctx.alive() || !countdown.IsValid()) return;
			countdown.text = `Next word in ${formatDuration(msUntilNextDaily())}`;
			$.Schedule(1, tick);
		};
		tick();
		this.ctx.share(`Momentum Five Letters ${dailyLabel()} ${won ? n : 'X'}/${ROWS}\n${grid}`);
		this.ctx.setStatus(won ? 'Solved! A new word tomorrow.' : 'A new word tomorrow.');
	}
}

export const fiveLettersGame: MinigameDef = {
	id: 'fiveletters',
	name: 'Five Letters',
	category: 'daily',
	tagline: 'Guess the five-letter word in six tries',
	details:
		'Green = right letter in the right spot, yellow = in the word somewhere else, dark = not in the word. One word per day for everyone; practice mode gives random words.',
	source: 'Local (+ dictionaryapi.dev)',
	create: (ctx) => new FiveLettersGame(ctx),
	summary: (store: MinigameStore) => {
		const played = store.get<number>('played', 0);
		if (!played) return '';
		const save = store.get<DailySave | null>('daily', null);
		const today = save?.date === dailySeed() && save.done;
		return (
			`Played ${played} · won ${store.get<number>('wins', 0)} · streak ${store.get<number>('streak', 0)} (best ${store.get<number>('bestStreak', 0)})` +
			`<br>Today: ${today ? 'done' : 'not played yet'}`
		);
	}
};
