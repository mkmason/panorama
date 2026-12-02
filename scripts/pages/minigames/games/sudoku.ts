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
	recordDaily,
	seededRandom,
	shuffle
} from 'pages/minigames/framework';

/**
 * Sudoku (daily, local)
 * One puzzle per difficulty per UTC day, generated from a seed (dailySeed * 10 + difficulty): a solved grid filled
 * by randomised backtracking, then cells removed in random order as long as the puzzle keeps exactly one solution.
 * Notes mode, undo, hints (+30 s each) and conflict highlighting. Progress per difficulty is saved, so a puzzle can
 * be resumed later the same day.
 */

interface Difficulty {
	id: string;
	label: string;
	givens: number;
}

const DIFFS: Difficulty[] = [
	{ id: 'easy', label: 'EASY', givens: 40 },
	{ id: 'medium', label: 'MEDIUM', givens: 32 },
	{ id: 'hard', label: 'HARD', givens: 26 }
];
const HINT_PENALTY = 30000; // ms

interface Save {
	date: number;
	cells: number[]; // 0 = empty
	notes: number[]; // bitmask per cell, bit d = digit d
	ms: number;
	solved: boolean;
}

interface Puzzle {
	givens: number[];
	solution: number[];
}

// --- Generator ---------------------------------------------------------------------------------------------------

const ROW = (i: number) => Math.floor(i / 9);
const COL = (i: number) => i % 9;
const BOX = (i: number) => Math.floor(ROW(i) / 3) * 3 + Math.floor(COL(i) / 3);
/** Cells sharing a row, column or box with each cell */
const PEERS: number[][] = Array.from({ length: 81 }, (_, i) => {
	const out: number[] = [];
	for (let j = 0; j < 81; j++)
		if (j !== i && (ROW(j) === ROW(i) || COL(j) === COL(i) || BOX(j) === BOX(i))) out.push(j);
	return out;
});

function candidates(grid: number[], i: number): number {
	let mask = 0x3fe; // digits 1..9
	for (const p of PEERS[i]) if (grid[p]) mask &= ~(1 << grid[p]);
	return mask;
}

/** Count solutions up to `limit` (backtracking on the cell with fewest candidates). */
function countSolutions(grid: number[], limit = 2): number {
	let best = -1;
	let bestMask = 0;
	let bestCount = 10;
	for (let i = 0; i < 81; i++) {
		if (grid[i]) continue;
		const mask = candidates(grid, i);
		let c = 0;
		for (let m = mask; m; m &= m - 1) c++;
		if (c === 0) return 0;
		if (c < bestCount) {
			bestCount = c;
			best = i;
			bestMask = mask;
			if (c === 1) break;
		}
	}
	if (best < 0) return 1;
	let total = 0;
	for (let d = 1; d <= 9; d++) {
		if (!(bestMask & (1 << d))) continue;
		grid[best] = d;
		total += countSolutions(grid, limit - total);
		grid[best] = 0;
		if (total >= limit) break;
	}
	return total;
}

function fill(grid: number[], rand: () => number): boolean {
	const i = grid.indexOf(0);
	if (i === -1) return true;
	const mask = candidates(grid, i);
	const digits = shuffle(
		[1, 2, 3, 4, 5, 6, 7, 8, 9].filter((d) => mask & (1 << d)),
		rand
	);
	for (const d of digits) {
		grid[i] = d;
		if (fill(grid, rand)) return true;
	}
	grid[i] = 0;
	return false;
}

export function generate(seed: number, givens: number): Puzzle {
	const rand = seededRandom(seed);
	const solution = Array.from({ length: 81 }, () => 0);
	fill(solution, rand);
	const puzzle = [...solution];
	let filled = 81;
	for (const i of shuffle(
		Array.from({ length: 81 }, (_, k) => k),
		rand
	)) {
		if (filled <= givens) break;
		const keep = puzzle[i];
		puzzle[i] = 0;
		if (countSolutions([...puzzle]) === 1) filled--;
		else puzzle[i] = keep;
	}
	return { givens: puzzle, solution };
}

// --- Game ----------------------------------------------------------------------------------------------------------

class SudokuGame implements MinigameInstance {
	private readonly root: Panel;
	private readonly grid: Panel;
	private readonly cellPanels: Button[] = [];
	private readonly cellLabels: Label[] = [];
	private readonly notesButton: Button;
	private diff: Difficulty = DIFFS[0];
	private puzzle: Puzzle | null = null;
	private cells: number[] = [];
	private notes: number[] = [];
	private undo: Array<{ i: number; v: number; n: number }> = [];
	private selected = -1;
	private notesMode = false;
	private solved = false;
	private startedAt = 0; // Date.now() minus the saved time
	private finalMs = 0;
	private token = 0;

	constructor(private readonly ctx: MinigameContext) {
		this.diff = DIFFS.find((d) => d.id === ctx.store.get<string>('lastDiff', 'easy')) ?? DIFFS[0];
		this.root = $.CreatePanel('Panel', ctx.stage, '', { class: 'sd' });
		const bar = $.CreatePanel('Panel', this.root, '', { class: 'minigames__toolbar' });
		for (const d of DIFFS) makeButton(bar, d.label, () => this.load(d), `sd__diff sd__diff--${d.id}`);
		makeLabel(bar, 'Same puzzles for everyone today. Progress is saved.', 'minigames__hint');

		const body = $.CreatePanel('Panel', this.root, '', { class: 'sd__body' });
		this.grid = $.CreatePanel('Panel', body, '', { class: 'sd__grid' });
		for (let r = 0; r < 9; r++) {
			const row = $.CreatePanel('Panel', this.grid, '', { class: 'sd__row' });
			for (let c = 0; c < 9; c++) {
				const i = r * 9 + c;
				const cell = $.CreatePanel('Button', row, '', { class: 'sd__cell' });
				if (c % 3 === 2 && c < 8) cell.AddClass('sd__cell--boxright');
				if (r % 3 === 2 && r < 8) cell.AddClass('sd__cell--boxbottom');
				this.cellLabels.push(makeLabel(cell, '', 'sd__digit'));
				cell.SetPanelEvent('onactivate', () => this.select(i));
				this.cellPanels.push(cell);
			}
		}

		const side = $.CreatePanel('Panel', body, '', { class: 'sd__side' });
		const pad = $.CreatePanel('Panel', side, '', { class: 'sd__pad' });
		for (let d = 1; d <= 9; d++) makeButton(pad, String(d), () => this.input(d), 'sd__num');
		const tools = $.CreatePanel('Panel', side, '', { class: 'sd__tools' });
		makeButton(tools, 'ERASE', () => this.input(0));
		this.notesButton = makeButton(tools, 'NOTES: OFF', () => this.toggleNotes());
		makeButton(tools, 'UNDO', () => this.undoLast());
		makeButton(tools, 'HINT (+30s)', () => this.hint());

		this.load(this.diff);
		this.tick();
	}

	unmount() {
		this.save();
		this.token++;
	}

	private elapsed(): number {
		return this.solved ? this.finalMs : Date.now() - this.startedAt;
	}

	private load(diff: Difficulty) {
		if (this.puzzle) this.save();
		this.diff = diff;
		this.ctx.store.set('lastDiff', diff.id);
		for (const b of this.root.FindChildrenWithClassTraverse('sd__diff'))
			b.SetHasClass('minigames__btn--active', b.HasClass(`sd__diff--${diff.id}`));
		this.ctx.share('');
		this.ctx.setStatus('Generating…');
		const token = ++this.token;
		this.puzzle = null;
		// Let the status draw before the (short) generation work
		$.Schedule(0.01, () => {
			if (token !== this.token || !this.ctx.alive()) return;
			const seed = dailySeed() * 10 + DIFFS.indexOf(diff);
			const t0 = Date.now();
			this.puzzle = generate(seed, diff.givens);
			$.Msg(`[Sudoku] generated ${diff.id} in ${Date.now() - t0} ms`);

			const save = this.ctx.store.get<Record<string, Save>>('daily', {})[diff.id];
			const resume = save?.date === dailySeed() ? save : null;
			this.cells = resume ? [...resume.cells] : [...this.puzzle.givens];
			this.notes = resume ? [...resume.notes] : Array.from({ length: 81 }, () => 0);
			this.solved = resume?.solved ?? false;
			this.finalMs = resume?.ms ?? 0;
			this.startedAt = Date.now() - (resume?.ms ?? 0);
			this.undo = [];
			this.selected = -1;
			this.redraw();
			if (this.solved) this.onSolved(false);
			else this.ctx.setStatus(`${diff.label.toLowerCase()} · ${dailyLabel()}`);
		});
	}

	private save() {
		if (!this.puzzle) return;
		const all = this.ctx.store.get<Record<string, Save>>('daily', {});
		all[this.diff.id] = {
			date: dailySeed(),
			cells: this.cells,
			notes: this.notes,
			ms: this.elapsed(),
			solved: this.solved
		};
		this.ctx.store.set('daily', all);
	}

	private select(i: number) {
		this.selected = i;
		this.redraw();
	}

	private toggleNotes() {
		this.notesMode = !this.notesMode;
		(this.notesButton.GetChild(0) as Label).text = this.notesMode ? 'NOTES: ON' : 'NOTES: OFF';
		this.notesButton.SetHasClass('minigames__btn--active', this.notesMode);
	}

	private isGiven(i: number) {
		return !!this.puzzle && this.puzzle.givens[i] !== 0;
	}

	private input(d: number) {
		const i = this.selected;
		if (!this.puzzle || this.solved || i < 0 || this.isGiven(i)) return;
		this.undo.push({ i, v: this.cells[i], n: this.notes[i] });
		if (d === 0) {
			this.cells[i] = 0;
			this.notes[i] = 0;
		} else if (this.notesMode && !this.cells[i]) {
			this.notes[i] ^= 1 << d;
		} else {
			this.cells[i] = this.cells[i] === d ? 0 : d;
			this.notes[i] = 0;
			// Clear this digit from the peers' notes
			if (this.cells[i]) for (const p of PEERS[i]) this.notes[p] &= ~(1 << d);
		}
		this.afterChange();
	}

	private undoLast() {
		const u = this.undo.pop();
		if (!u || this.solved) return;
		this.cells[u.i] = u.v;
		this.notes[u.i] = u.n;
		this.selected = u.i;
		this.afterChange();
	}

	/** Fill the selected empty cell (or the first wrong / empty one) with its answer, for a time penalty. */
	private hint() {
		if (!this.puzzle || this.solved) return;
		let i = this.selected;
		if (i < 0 || this.isGiven(i) || this.cells[i] === this.puzzle.solution[i])
			i = this.cells.findIndex((v, k) => v !== this.puzzle!.solution[k]);
		if (i < 0) return;
		this.undo.push({ i, v: this.cells[i], n: this.notes[i] });
		this.cells[i] = this.puzzle.solution[i];
		this.notes[i] = 0;
		this.selected = i;
		this.startedAt -= HINT_PENALTY;
		this.afterChange();
	}

	private afterChange() {
		this.redraw();
		if (this.puzzle && this.cells.every((v, k) => v === this.puzzle!.solution[k])) {
			this.finalMs = Date.now() - this.startedAt;
			this.solved = true;
			this.onSolved(true);
		}
		this.save();
	}

	private redraw() {
		if (!this.puzzle) return;
		const sel = this.selected;
		const selDigit = sel >= 0 ? this.cells[sel] : 0;
		for (let i = 0; i < 81; i++) {
			const cell = this.cellPanels[i];
			const label = this.cellLabels[i];
			const v = this.cells[i];
			const conflict = v !== 0 && PEERS[i].some((p) => this.cells[p] === v);
			if (v) label.text = String(v);
			else if (this.notes[i]) {
				// 3x3 note layout
				let t = '';
				for (let d = 1; d <= 9; d++) {
					t += this.notes[i] & (1 << d) ? String(d) : ' ';
					t += d % 3 === 0 ? (d < 9 ? '\n' : '') : ' ';
				}
				label.text = t;
			} else label.text = '';
			cell.SetHasClass('sd__cell--given', this.isGiven(i));
			cell.SetHasClass('sd__cell--notes', !v && this.notes[i] !== 0);
			cell.SetHasClass('sd__cell--selected', i === sel);
			cell.SetHasClass(
				'sd__cell--peer',
				sel >= 0 && i !== sel && (ROW(i) === ROW(sel) || COL(i) === COL(sel) || BOX(i) === BOX(sel))
			);
			cell.SetHasClass('sd__cell--same', !!selDigit && i !== sel && v === selDigit);
			cell.SetHasClass('sd__cell--conflict', conflict && !this.isGiven(i));
		}
	}

	private onSolved(fresh: boolean) {
		const ms = this.finalMs;
		const store = this.ctx.store;
		if (fresh) {
			const best = store.get<Record<string, number>>('best', {});
			if (!best[this.diff.id] || ms < best[this.diff.id]) {
				best[this.diff.id] = ms;
				store.set('best', best);
			}
			recordDaily(store, true);
		}
		this.selected = -1;
		this.redraw();
		this.ctx.setStatus(`Solved in ${formatDuration(ms)}! New puzzles tomorrow.`);
		this.ctx.share(`Momentum Sudoku ${dailyLabel()} (${this.diff.id}): ${formatDuration(ms)}`);
	}

	private tick() {
		if (!this.ctx.alive()) return;
		if (this.puzzle && !this.solved)
			this.ctx.setStatus(
				`${this.diff.label.toLowerCase()} · ${dailyLabel()} · ${formatDuration(this.elapsed())}`
			);
		$.Schedule(0.5, () => this.tick());
	}
}

export const sudokuGame: MinigameDef = {
	id: 'sudoku',
	name: 'Sudoku',
	category: 'daily',
	tagline: 'One sudoku per day, three difficulties',
	details:
		'Click a cell, then a number. Notes mode pencils in candidates; hints fill a cell for +30 s. The same three puzzles for everyone each day, and your progress is saved.',
	source: 'Local',
	create: (ctx) => new SudokuGame(ctx),
	summary: (store: MinigameStore) => {
		const best = store.get<Record<string, number>>('best', {});
		const parts = DIFFS.filter((d) => best[d.id]).map(
			(d) => `Best ${d.label.toLowerCase()}: ${formatDuration(best[d.id])}`
		);
		const streak = store.get<number>('streak', 0);
		if (streak) parts.push(`Streak ${streak} days`);
		return parts.join('<br>');
	}
};
