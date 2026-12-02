import {
	MinigameContext,
	MinigameDef,
	MinigameInstance,
	MinigameStore,
	dailyLabel,
	makeButton,
	makeLabel,
	recordDaily
} from 'pages/minigames/framework';
import {
	Move,
	Position,
	colorOf,
	findMove,
	inCheck,
	isCheckmate,
	kingSquare,
	legalMoves,
	makeMove,
	parseFen,
	parseUci,
	toUci
} from 'pages/minigames/data/chess';
import { parseLeadingJson } from 'common/parse-leading-json';

/**
 * Chess Puzzle (daily, Lichess)
 * Lichess's puzzle of the day (`/api/puzzle/daily`), or random puzzles (`/api/puzzle/next`) in practice mode. The
 * puzzle gives the starting FEN (after the opponent's last move), that move, and the solution in UCI: the player's
 * moves at even indices, the opponent's replies at odd ones. A move that matches the solution, or any move that
 * mates, counts as right; a wrong move counts a mistake and is taken back. Needs lichess.org in the whitelist.
 */

const DAILY_URL = 'https://lichess.org/api/puzzle/daily';
const NEXT_URL = 'https://lichess.org/api/puzzle/next';
const REPLY_DELAY = 0.5; // s before the opponent's reply
const GLYPHS: Record<string, string> = {
	K: '♔',
	Q: '♕',
	R: '♖',
	B: '♗',
	N: '♘',
	P: '♙',
	k: '♚',
	q: '♛',
	r: '♜',
	b: '♝',
	n: '♞',
	p: '♟'
};

interface PuzzleData {
	id: string;
	rating: number;
	themes: string[];
	fen: string;
	lastMove: string;
	solution: string[];
}

interface DailySave {
	id: string;
	ply: number; // solution moves played
	mistakes: number;
	done: boolean;
}

function fetchPuzzle(url: string): Promise<PuzzleData> {
	return new Promise((resolve, reject) => {
		try {
			$.AsyncWebRequest(url, {
				type: 'GET',
				complete: (d) => {
					const json = d.statusText === 'success' ? parseLeadingJson<any>(d.responseText) : null;
					const p = json?.puzzle;
					if (p?.fen && Array.isArray(p.solution)) resolve(p as PuzzleData);
					else reject(d.statusText || 'bad response');
				}
			});
		} catch (e) {
			reject(String(e)); // lichess.org not whitelisted yet (needs a restart)
		}
	});
}

class ChessGame implements MinigameInstance {
	private readonly root: Panel;
	private readonly boardPanel: Panel;
	private readonly squares: Button[] = [];
	private readonly pieces: Label[] = [];
	private readonly info: Label;
	private readonly feedback: Label;
	private readonly actions: Panel;
	private readonly glyphToggle: Button;
	private puzzle: PuzzleData | null = null;
	private daily = true;
	private pos: Position | null = null;
	private ply = 0;
	private mistakes = 0;
	private done = false;
	private selected = -1;
	private targets: Move[] = [];
	private lastMove: [number, number] | null = null;
	private flipped = false; // black at the bottom
	private letters: boolean;
	private token = 0;
	private busy = false;

	constructor(private readonly ctx: MinigameContext) {
		this.letters = ctx.store.get<boolean>('letters', false);
		this.root = $.CreatePanel('Panel', ctx.stage, '', { class: 'cz' });
		const bar = $.CreatePanel('Panel', this.root, '', { class: 'minigames__toolbar' });
		makeButton(bar, 'DAILY', () => void this.load(true), 'cz__mode cz__mode--daily');
		makeButton(bar, 'RANDOM PUZZLE', () => void this.load(false), 'cz__mode cz__mode--random');
		this.glyphToggle = makeButton(bar, '', () => this.toggleGlyphs());
		makeLabel(bar, 'Click a piece, then where it goes.', 'minigames__hint');

		const body = $.CreatePanel('Panel', this.root, '', { class: 'cz__body' });
		this.boardPanel = $.CreatePanel('Panel', body, '', { class: 'cz__board' });
		for (let row = 0; row < 8; row++) {
			const r = $.CreatePanel('Panel', this.boardPanel, '', { class: 'cz__row' });
			for (let col = 0; col < 8; col++) {
				const view = row * 8 + col;
				const sq = $.CreatePanel('Button', r, '', { class: 'cz__sq' });
				sq.SetHasClass('cz__sq--dark', (row + col) % 2 === 1);
				this.pieces.push(makeLabel(sq, '', 'cz__piece'));
				sq.SetPanelEvent('onactivate', () => this.onSquare(this.toSquare(view)));
				this.squares.push(sq);
			}
		}

		const side = $.CreatePanel('Panel', body, '', { class: 'cz__side' });
		this.info = makeLabel(side, '', 'cz__info');
		this.feedback = makeLabel(side, '', 'cz__feedback');
		this.actions = $.CreatePanel('Panel', side, '', { class: 'cz__actions' });
		this.updateGlyphToggle();
		void this.load(true);
	}

	unmount() {
		this.token++;
	}

	/** View index (0 = top-left as drawn) -> board square */
	private toSquare(view: number): number {
		const row = Math.floor(view / 8);
		const col = view % 8;
		return this.flipped ? row * 8 + (7 - col) : (7 - row) * 8 + col;
	}

	private toggleGlyphs() {
		this.letters = !this.letters;
		this.ctx.store.set('letters', this.letters);
		this.updateGlyphToggle();
		this.draw();
	}

	private updateGlyphToggle() {
		(this.glyphToggle.GetChild(0) as Label).text = this.letters ? 'PIECES: LETTERS' : 'PIECES: SYMBOLS';
	}

	private async load(daily: boolean) {
		const token = ++this.token;
		this.daily = daily;
		for (const b of this.root.FindChildrenWithClassTraverse('cz__mode'))
			b.SetHasClass('minigames__btn--active', b.HasClass(daily ? 'cz__mode--daily' : 'cz__mode--random'));
		this.ctx.share('');
		this.actions.RemoveAndDeleteChildren();
		this.feedback.text = '';
		this.info.text = 'Loading puzzle…';
		this.ctx.setStatus('');
		let p: PuzzleData;
		try {
			p = await fetchPuzzle(daily ? DAILY_URL : NEXT_URL);
		} catch (e) {
			if (token !== this.token || !this.ctx.alive()) return;
			this.info.text =
				"Couldn't load the puzzle from lichess.org. If you just updated, restart the game (the web whitelist loads at startup).";
			$.Msg(`[Chess] ${String(e)}`);
			return;
		}
		if (token !== this.token || !this.ctx.alive()) return;

		this.puzzle = p;
		this.pos = parseFen(p.fen);
		this.flipped = this.pos.turn === 'b';
		this.ply = 0;
		this.mistakes = 0;
		this.done = false;
		this.busy = false;
		this.selected = -1;
		this.targets = [];
		const lm = parseUci(p.lastMove ?? '');
		this.lastMove = lm ? [lm.from, lm.to] : null;

		// Resume today's daily
		if (daily) {
			const save = this.ctx.store.get<DailySave | null>('daily', null);
			if (save?.id === p.id) {
				for (let i = 0; i < save.ply && i < p.solution.length; i++) this.playUci(p.solution[i]);
				this.ply = Math.min(save.ply, p.solution.length);
				this.mistakes = save.mistakes;
				this.done = save.done;
			}
		}
		const side = this.pos.turn === 'w' ? 'White' : 'Black';
		this.info.text = `Puzzle ${p.id} · rating ${p.rating}\nYou play ${this.flipped ? 'Black' : 'White'}${this.done ? '' : ` · ${side} to move`}`;
		this.draw();
		if (this.done) this.finish(false);
		else
			this.ctx.setStatus(
				`${daily ? `Daily puzzle · ${dailyLabel()}` : 'Random puzzle (not recorded)'} · find the best move`
			);
	}

	private playUci(uci: string): Move | null {
		if (!this.pos) return null;
		const m = findMove(this.pos, uci);
		if (!m) return null;
		this.pos = makeMove(this.pos, m);
		this.lastMove = [m.from, m.to];
		return m;
	}

	private save() {
		if (!this.daily || !this.puzzle) return;
		this.ctx.store.set('daily', {
			id: this.puzzle.id,
			ply: this.ply,
			mistakes: this.mistakes,
			done: this.done
		} as DailySave);
	}

	private onSquare(sq: number) {
		const pos = this.pos;
		const p = this.puzzle;
		if (!pos || !p || this.done || this.busy) return;
		const piece = pos.board[sq];

		if (this.selected >= 0) {
			const options = this.targets.filter((m) => m.to === sq);
			if (options.length > 0) {
				// Promotion: take the solution's piece if it promotes here, else a queen
				const want = parseUci(p.solution[this.ply] ?? '');
				const move =
					options.find((m) => want && m.from === want.from && m.to === want.to && m.promo === want.promo) ??
					options.find((m) => !m.promo || m.promo === 'q')!;
				this.tryMove(move);
				return;
			}
		}
		if (piece && colorOf(piece) === pos.turn) {
			this.selected = sq;
			this.targets = legalMoves(pos).filter((m) => m.from === sq);
		} else {
			this.selected = -1;
			this.targets = [];
		}
		this.draw();
	}

	private tryMove(move: Move) {
		const pos = this.pos!;
		const p = this.puzzle!;
		const uci = toUci(move);
		const after = makeMove(pos, move);
		this.selected = -1;
		this.targets = [];
		const right = uci === p.solution[this.ply] || isCheckmate(after);

		if (!right) {
			this.mistakes++;
			this.save();
			// Show the wrong move briefly, then take it back
			const before = this.pos;
			const beforeLast = this.lastMove;
			this.pos = after;
			this.lastMove = [move.from, move.to];
			this.draw();
			this.feedback.text = 'Not the move. Try again.';
			this.feedback.SetHasClass('cz__feedback--good', false);
			this.busy = true;
			const token = this.token;
			$.Schedule(0.7, () => {
				if (token !== this.token || !this.ctx.alive()) return;
				this.busy = false;
				this.pos = before;
				this.lastMove = beforeLast;
				this.draw();
			});
			return;
		}

		this.pos = after;
		this.lastMove = [move.from, move.to];
		this.ply++;
		const solved = this.ply >= p.solution.length || isCheckmate(after);
		this.feedback.text = solved ? '' : 'Best move! Keep going.';
		this.feedback.SetHasClass('cz__feedback--good', true);
		if (solved) {
			this.ply = p.solution.length;
			this.done = true;
			this.save();
			this.draw();
			this.finish(true);
			return;
		}
		this.save();
		this.draw();

		// Opponent's reply
		this.busy = true;
		const token = this.token;
		$.Schedule(REPLY_DELAY, () => {
			if (token !== this.token || !this.ctx.alive()) return;
			this.busy = false;
			this.playUci(p.solution[this.ply]);
			this.ply++;
			this.save();
			this.draw();
		});
	}

	private draw() {
		const pos = this.pos;
		if (!pos) return;
		const checkSq = inCheck(pos) ? kingSquare(pos, pos.turn) : -1;
		for (let view = 0; view < 64; view++) {
			const sq = this.toSquare(view);
			const piece = pos.board[sq];
			const label = this.pieces[view];
			label.text = piece ? (this.letters ? piece.toUpperCase() : GLYPHS[piece]) : '';
			label.SetHasClass('cz__piece--white', colorOf(piece) === 'w');
			label.SetHasClass('cz__piece--black', colorOf(piece) === 'b');
			const cell = this.squares[view];
			cell.SetHasClass('cz__sq--selected', sq === this.selected);
			cell.SetHasClass(
				'cz__sq--target',
				this.targets.some((m) => m.to === sq)
			);
			cell.SetHasClass('cz__sq--last', !!this.lastMove && (this.lastMove[0] === sq || this.lastMove[1] === sq));
			cell.SetHasClass('cz__sq--check', sq === checkSq);
		}
	}

	private finish(fresh: boolean) {
		const clean = this.mistakes === 0;
		this.feedback.text = clean ? 'Solved!' : `Solved, with ${this.mistakes} mistake${this.mistakes > 1 ? 's' : ''}`;
		this.feedback.SetHasClass('cz__feedback--good', clean);
		const p = this.puzzle!;
		makeLabel(this.actions, `Themes: ${p.themes.join(', ')}`, 'cz__themes');
		if (!this.daily) {
			makeButton(this.actions, 'NEXT PUZZLE', () => void this.load(false), 'minigames__btn--primary');
			this.ctx.setStatus('Random puzzle solved');
			return;
		}
		const store = this.ctx.store;
		if (fresh) {
			recordDaily(store, clean);
			if (clean) store.set('clean', store.get<number>('clean', 0) + 1);
		}
		makeButton(this.actions, 'RANDOM PUZZLE', () => void this.load(false), 'minigames__btn--primary');
		this.ctx.setStatus(`Daily solved · streak ${store.get<number>('streak', 0)} (no-mistake days count)`);
		this.ctx.share(
			`Momentum Chess Puzzle ${dailyLabel()} (lichess ${p.id}, ${p.rating}): ${clean ? 'solved clean' : `solved with ${this.mistakes} mistake${this.mistakes > 1 ? 's' : ''}`}`
		);
	}
}

export const chessGame: MinigameDef = {
	id: 'chess',
	name: 'Chess Puzzle',
	category: 'daily',
	tagline: "Lichess's puzzle of the day",
	details:
		'The Lichess daily puzzle: find the best moves (any mate also counts). Solving without mistakes keeps your streak. Random puzzles for practice. Puzzles from lichess.org (CC0).',
	source: 'lichess.org',
	create: (ctx) => new ChessGame(ctx),
	summary: (store: MinigameStore) => {
		const played = store.get<number>('played', 0);
		if (!played) return '';
		return `Dailies solved ${played} · clean ${store.get<number>('clean', 0)} · streak ${store.get<number>('streak', 0)} (best ${store.get<number>('bestStreak', 0)})`;
	}
};
