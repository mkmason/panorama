import {
	MinigameContext,
	MinigameDef,
	MinigameInstance,
	MinigameStore,
	formatDuration,
	layoutSize,
	makeButton,
	makeLabel,
	whenLaidOut
} from 'pages/minigames/framework';

/**
 * Minesweeper (arcade, local)
 * Left click reveals (empty cells flood-fill), right click toggles a flag, clicking a number whose flags are all
 * placed reveals its neighbours. Mines are placed after the first click, away from it, so the first click is safe.
 */

interface SizeDef {
	id: string;
	label: string;
	cols: number;
	rows: number;
	mines: number;
}

const SIZES: SizeDef[] = [
	{ id: 'beginner', label: 'BEGINNER', cols: 9, rows: 9, mines: 10 },
	{ id: 'intermediate', label: 'INTERMEDIATE', cols: 16, rows: 16, mines: 40 },
	{ id: 'expert', label: 'EXPERT', cols: 30, rows: 16, mines: 99 }
];

const MIN_CELL = 16; // px
const MAX_CELL = 44;

type State = 'ready' | 'playing' | 'won' | 'lost';

class MinesweeperGame implements MinigameInstance {
	private readonly root: Panel;
	private readonly boardHost: Panel;
	private readonly minesLabel: Label;
	private readonly timeLabel: Label;
	private board: Panel | null = null;

	private size: SizeDef = SIZES[0];
	private state: State = 'ready';
	private mine: boolean[] = [];
	private adj: number[] = [];
	private revealed: boolean[] = [];
	private flagged: boolean[] = [];
	private cells: Button[] = [];
	private revealedCount = 0;
	private flags = 0;
	private startTime = 0;
	private endTime = 0;
	private token = 0;
	private lastW = 0; // board host size at the last cell fit
	private lastH = 0;

	constructor(private readonly ctx: MinigameContext) {
		this.size = SIZES.find((s) => s.id === ctx.store.get<string>('lastSize', 'beginner')) ?? SIZES[0];
		this.root = $.CreatePanel('Panel', ctx.stage, '', { class: 'ms' });
		const bar = $.CreatePanel('Panel', this.root, '', { class: 'minigames__toolbar' });
		for (const s of SIZES) makeButton(bar, s.label, () => this.newGame(s), `ms__size ms__size--${s.id}`);
		makeButton(bar, 'RESTART', () => this.newGame(this.size), 'minigames__btn--primary');
		this.minesLabel = makeLabel(bar, '', 'ms__counter');
		this.timeLabel = makeLabel(bar, '', 'ms__counter');
		this.boardHost = $.CreatePanel('Panel', this.root, '', { class: 'ms__host' });
		this.newGame(this.size);
		this.tick();
	}

	unmount() {
		this.token++;
	}

	private idx(x: number, y: number) {
		return y * this.size.cols + x;
	}

	private neighbours(i: number): number[] {
		const { cols, rows } = this.size;
		const x = i % cols;
		const y = Math.floor(i / cols);
		const out: number[] = [];
		for (let dy = -1; dy <= 1; dy++)
			for (let dx = -1; dx <= 1; dx++) {
				if (dx === 0 && dy === 0) continue;
				const nx = x + dx;
				const ny = y + dy;
				if (nx >= 0 && ny >= 0 && nx < cols && ny < rows) out.push(this.idx(nx, ny));
			}
		return out;
	}

	private newGame(size: SizeDef) {
		this.token++;
		this.size = size;
		this.ctx.store.set('lastSize', size.id);
		for (const b of this.root.FindChildrenWithClassTraverse('ms__size'))
			b.SetHasClass('minigames__btn--active', b.HasClass(`ms__size--${size.id}`));

		const n = size.cols * size.rows;
		this.state = 'ready';
		this.mine = Array.from({ length: n }, () => false);
		this.adj = Array.from({ length: n }, () => 0);
		this.revealed = Array.from({ length: n }, () => false);
		this.flagged = Array.from({ length: n }, () => false);
		this.revealedCount = 0;
		this.flags = 0;
		this.startTime = 0;
		this.endTime = 0;
		this.ctx.share('');
		this.ctx.setStatus('Left click to reveal, right click to flag. The first click is always safe.');
		this.updateCounters();
		this.buildBoard();
	}

	private buildBoard() {
		this.boardHost.RemoveAndDeleteChildren();
		this.cells = [];
		const { cols, rows } = this.size;
		const board = $.CreatePanel('Panel', this.boardHost, '', { class: 'ms__board' });
		this.board = board;
		for (let y = 0; y < rows; y++) {
			const row = $.CreatePanel('Panel', board, '', { class: 'ms__row' });
			for (let x = 0; x < cols; x++) {
				const i = this.idx(x, y);
				const cell = $.CreatePanel('Button', row, '', { class: 'ms__cell' });
				$.CreatePanel('Label', cell, '', { class: 'ms__num', text: '' });
				cell.SetPanelEvent('onactivate', () => this.onLeft(i));
				cell.SetPanelEvent('oncontextmenu', () => this.onRight(i));
				this.cells.push(cell);
			}
		}
		// Fit the cell size to the space available
		whenLaidOut(this.boardHost, this.ctx.alive, (w, h) => this.fitCells(w, h));
	}

	private fitCells(w: number, h: number) {
		const { cols, rows } = this.size;
		const cell = Math.max(MIN_CELL, Math.min(MAX_CELL, Math.floor(Math.min(w / cols, h / rows))));
		for (const c of this.cells) {
			c.style.width = `${cell}px`;
			c.style.height = `${cell}px`;
		}
		for (const l of this.board?.FindChildrenWithClassTraverse('ms__num') ?? [])
			l.style.fontSize = `${Math.round(cell * 0.6)}px`;
	}

	private placeMines(safe: number) {
		const n = this.mine.length;
		const forbidden = new Set([safe, ...this.neighbours(safe)]);
		const pool: number[] = [];
		for (let i = 0; i < n; i++) if (!forbidden.has(i)) pool.push(i);
		for (let k = 0; k < this.size.mines && pool.length > 0; k++) {
			const j = Math.floor(Math.random() * pool.length);
			this.mine[pool[j]] = true;
			pool[j] = pool.at(-1)!;
			pool.pop();
		}
		for (let i = 0; i < n; i++) this.adj[i] = this.neighbours(i).filter((j) => this.mine[j]).length;
	}

	private onLeft(i: number) {
		if (this.state === 'won' || this.state === 'lost' || this.flagged[i]) return;
		if (this.state === 'ready') {
			this.placeMines(i);
			this.state = 'playing';
			this.startTime = Date.now();
		}
		if (this.revealed[i]) {
			this.chord(i);
			return;
		}
		this.reveal(i);
		this.checkEnd();
	}

	private onRight(i: number) {
		if (this.state === 'won' || this.state === 'lost' || this.revealed[i]) return;
		this.flagged[i] = !this.flagged[i];
		this.flags += this.flagged[i] ? 1 : -1;
		this.drawCell(i);
		this.updateCounters();
	}

	/** Reveal a cell; empty cells flood-fill. Revealing a mine loses. */
	private reveal(start: number) {
		const stack = [start];
		while (stack.length > 0) {
			const i = stack.pop()!;
			if (this.revealed[i] || this.flagged[i]) continue;
			this.revealed[i] = true;
			this.revealedCount++;
			if (this.mine[i]) {
				this.lose(i);
				return;
			}
			this.drawCell(i);
			if (this.adj[i] === 0) for (const j of this.neighbours(i)) if (!this.revealed[j]) stack.push(j);
		}
	}

	/** Clicking a revealed number whose flags are all placed reveals its other neighbours. */
	private chord(i: number) {
		if (this.adj[i] === 0) return;
		const around = this.neighbours(i);
		if (around.filter((j) => this.flagged[j]).length !== this.adj[i]) return;
		for (const j of around) {
			if (this.state !== 'playing') return;
			if (!this.revealed[j] && !this.flagged[j]) this.reveal(j);
		}
		this.checkEnd();
	}

	private drawCell(i: number) {
		const cell = this.cells[i];
		if (!cell?.IsValid()) return;
		const label = cell.GetChild(0) as Label;
		const revealed = this.revealed[i];
		cell.SetHasClass('ms__cell--revealed', revealed);
		cell.SetHasClass('ms__cell--flag', !revealed && this.flagged[i]);
		for (let k = 1; k <= 8; k++) cell.SetHasClass(`ms__cell--n${k}`, revealed && this.adj[i] === k);
		if (revealed && this.mine[i]) label.text = '*';
		else if (revealed) label.text = this.adj[i] > 0 ? String(this.adj[i]) : '';
		else label.text = this.flagged[i] ? '!' : '';
	}

	private checkEnd() {
		if (this.state !== 'playing') return;
		const safe = this.mine.length - this.size.mines;
		if (this.revealedCount < safe) return;
		this.state = 'won';
		this.endTime = Date.now();
		// Flag every mine
		for (let i = 0; i < this.mine.length; i++)
			if (this.mine[i] && !this.flagged[i]) {
				this.flagged[i] = true;
				this.drawCell(i);
			}
		this.flags = this.size.mines;
		this.updateCounters();

		const ms = this.endTime - this.startTime;
		const store = this.ctx.store;
		const id = this.size.id;
		const best = store.get<Record<string, number>>('best', {});
		const isBest = !best[id] || ms < best[id];
		if (isBest) {
			best[id] = ms;
			store.set('best', best);
		}
		this.bump('wins');
		this.bump('played');
		this.ctx.setStatus(`Cleared in ${formatDuration(ms, true)}${isBest ? ' (new best!)' : ''}`);
		this.ctx.share(
			`Momentum Minesweeper (${this.size.label.toLowerCase()}): cleared in ${formatDuration(ms, true)}`
		);
	}

	private lose(boom: number) {
		this.state = 'lost';
		this.endTime = Date.now();
		for (let i = 0; i < this.mine.length; i++) {
			if (this.mine[i]) this.revealed[i] = true;
			this.drawCell(i);
			if (!this.mine[i] && this.flagged[i]) this.cells[i].AddClass('ms__cell--wrongflag');
		}
		this.cells[boom]?.AddClass('ms__cell--boom');
		this.bump('played');
		this.ctx.setStatus('Boom! Press RESTART or pick a size to play again.');
	}

	private bump(stat: 'wins' | 'played') {
		const all = this.ctx.store.get<Record<string, number>>(stat, {});
		all[this.size.id] = (all[this.size.id] ?? 0) + 1;
		this.ctx.store.set(stat, all);
	}

	private updateCounters() {
		this.minesLabel.text = `Mines ${this.size.mines - this.flags}`;
	}

	/** Timer display, while the game is open */
	private tick() {
		if (!this.ctx.alive()) return;
		let ms = 0;
		if (this.state === 'playing') ms = Date.now() - this.startTime;
		else if (this.state === 'won' || this.state === 'lost') ms = this.endTime - this.startTime;
		this.timeLabel.text = `Time ${formatDuration(ms)}`;
		// Refit if the stage was resized (cheap: only when the host size changed)
		const { w, h } = layoutSize(this.boardHost);
		if (w > 0 && h > 0 && (w !== this.lastW || h !== this.lastH)) {
			this.lastW = w;
			this.lastH = h;
			this.fitCells(w, h);
		}
		$.Schedule(0.1, () => this.tick());
	}
}

export const minesweeperGame: MinigameDef = {
	id: 'minesweeper',
	name: 'Minesweeper',
	category: 'arcade',
	tagline: 'Classic mine-clearing grid, three sizes',
	details:
		'Left click reveals, right click flags, clicking a number with all its flags placed reveals the rest around it. The first click is always safe.',
	source: 'Local',
	create: (ctx) => new MinesweeperGame(ctx),
	summary: (store: MinigameStore) => {
		const best = store.get<Record<string, number>>('best', {});
		const wins = store.get<Record<string, number>>('wins', {});
		const played = store.get<Record<string, number>>('played', {});
		return SIZES.filter((s) => played[s.id])
			.map(
				(s) =>
					`${s.label.charAt(0) + s.label.slice(1).toLowerCase()}: ${wins[s.id] ?? 0}/${played[s.id]} won` +
					(best[s.id] ? `, best ${formatDuration(best[s.id], true)}` : '')
			)
			.join('<br>');
	}
};
