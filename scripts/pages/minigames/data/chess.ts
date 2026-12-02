/**
 * Minimal chess rules for the Chess Puzzle minigame: FEN parsing, legal move generation (castling, en passant,
 * promotion), making moves, check / checkmate, and UCI move strings. Squares are 0..63 = rank * 8 + file
 * (a1 = 0, h8 = 63). Pieces are FEN letters: uppercase white, lowercase black, '' empty.
 */

export type Color = 'w' | 'b';

export interface Position {
	board: string[];
	turn: Color;
	/** Remaining castling rights, any of "KQkq" */
	castling: string;
	/** En passant target square, or -1 */
	ep: number;
}

export interface Move {
	from: number;
	to: number;
	/** Promotion piece, lowercase (q, r, b, n) */
	promo?: string;
}

const KNIGHT = [
	[1, 2],
	[2, 1],
	[2, -1],
	[1, -2],
	[-1, -2],
	[-2, -1],
	[-2, 1],
	[-1, 2]
];
const KING = [
	[1, 0],
	[1, 1],
	[0, 1],
	[-1, 1],
	[-1, 0],
	[-1, -1],
	[0, -1],
	[1, -1]
];
const ROOK_DIRS = [
	[1, 0],
	[-1, 0],
	[0, 1],
	[0, -1]
];
const BISHOP_DIRS = [
	[1, 1],
	[1, -1],
	[-1, 1],
	[-1, -1]
];

export const file = (sq: number) => sq % 8;
export const rank = (sq: number) => Math.floor(sq / 8);
const at = (f: number, r: number) => (f >= 0 && f < 8 && r >= 0 && r < 8 ? r * 8 + f : -1);
export const colorOf = (p: string): Color | null => (p ? (p === p.toUpperCase() ? 'w' : 'b') : null);

export function squareName(sq: number): string {
	return 'abcdefgh'[file(sq)] + String(rank(sq) + 1);
}

export function parseSquare(s: string): number {
	const f = 'abcdefgh'.indexOf(s[0]);
	const r = Number(s[1]) - 1;
	return f !== -1 && r >= 0 && r < 8 ? r * 8 + f : -1;
}

export function parseFen(fen: string): Position {
	const [placement, turn, castling, ep] = fen.trim().split(/\s+/);
	const board = Array.from({ length: 64 }, () => '');
	const ranks = placement.split('/');
	for (let i = 0; i < 8; i++) {
		let f = 0;
		for (const ch of ranks[i] ?? '') {
			if (/\d/.test(ch)) f += Number(ch);
			else board[(7 - i) * 8 + f++] = ch;
		}
	}
	return {
		board,
		turn: turn === 'b' ? 'b' : 'w',
		castling: castling && castling !== '-' ? castling : '',
		ep: ep && ep !== '-' ? parseSquare(ep) : -1
	};
}

export function parseUci(uci: string): Move | null {
	const from = parseSquare(uci.slice(0, 2));
	const to = parseSquare(uci.slice(2, 4));
	if (from < 0 || to < 0) return null;
	const promo = uci[4]?.toLowerCase();
	return promo ? { from, to, promo } : { from, to };
}

export function toUci(m: Move): string {
	return squareName(m.from) + squareName(m.to) + (m.promo ?? '');
}

/** Is `sq` attacked by any piece of colour `by`? */
export function attacked(pos: Position, sq: number, by: Color): boolean {
	const b = pos.board;
	const f = file(sq);
	const r = rank(sq);
	const is = (s: number, type: string) => s >= 0 && b[s] === (by === 'w' ? type.toUpperCase() : type);
	// Pawns attack diagonally forwards, so look backwards from the target
	const pr = by === 'w' ? r - 1 : r + 1;
	if (is(at(f - 1, pr), 'p') || is(at(f + 1, pr), 'p')) return true;
	for (const [df, dr] of KNIGHT) if (is(at(f + df, r + dr), 'n')) return true;
	for (const [df, dr] of KING) if (is(at(f + df, r + dr), 'k')) return true;
	const slide = (dirs: number[][], types: string[]) => {
		for (const [df, dr] of dirs) {
			for (let k = 1; k < 8; k++) {
				const s = at(f + df * k, r + dr * k);
				if (s < 0) break;
				if (b[s]) {
					if (types.some((t) => is(s, t))) return true;
					break;
				}
			}
		}
		return false;
	};
	return slide(ROOK_DIRS, ['r', 'q']) || slide(BISHOP_DIRS, ['b', 'q']);
}

export function kingSquare(pos: Position, color: Color): number {
	return pos.board.indexOf(color === 'w' ? 'K' : 'k');
}

export function inCheck(pos: Position, color: Color = pos.turn): boolean {
	const k = kingSquare(pos, color);
	return k >= 0 && attacked(pos, k, color === 'w' ? 'b' : 'w');
}

function pseudoMoves(pos: Position): Move[] {
	const moves: Move[] = [];
	const b = pos.board;
	const me = pos.turn;
	const them: Color = me === 'w' ? 'b' : 'w';
	const add = (from: number, to: number) => {
		const p = b[from].toLowerCase();
		if (p === 'p' && (rank(to) === 7 || rank(to) === 0))
			for (const promo of ['q', 'r', 'b', 'n']) moves.push({ from, to, promo });
		else moves.push({ from, to });
	};
	for (let sq = 0; sq < 64; sq++) {
		const p = b[sq];
		if (!p || colorOf(p) !== me) continue;
		const f = file(sq);
		const r = rank(sq);
		const type = p.toLowerCase();
		if (type === 'p') {
			const dir = me === 'w' ? 1 : -1;
			const one = at(f, r + dir);
			if (one >= 0 && !b[one]) {
				add(sq, one);
				const start = me === 'w' ? 1 : 6;
				const two = at(f, r + 2 * dir);
				if (r === start && !b[two]) add(sq, two);
			}
			for (const df of [-1, 1]) {
				const t = at(f + df, r + dir);
				if (t < 0) continue;
				if ((b[t] && colorOf(b[t]) === them) || t === pos.ep) add(sq, t);
			}
		} else if (type === 'n' || type === 'k') {
			for (const [df, dr] of type === 'n' ? KNIGHT : KING) {
				const t = at(f + df, r + dr);
				if (t >= 0 && colorOf(b[t]) !== me) add(sq, t);
			}
			if (type === 'k') {
				// Castling: rights left, squares between empty, king not in / passing through / landing in check
				const home = me === 'w' ? 4 : 60;
				const [kSide, qSide] = me === 'w' ? ['K', 'Q'] : ['k', 'q'];
				if (sq === home && !attacked(pos, home, them)) {
					if (
						pos.castling.includes(kSide) &&
						!b[home + 1] &&
						!b[home + 2] &&
						!attacked(pos, home + 1, them) &&
						!attacked(pos, home + 2, them)
					)
						moves.push({ from: home, to: home + 2 });
					if (
						pos.castling.includes(qSide) &&
						!b[home - 1] &&
						!b[home - 2] &&
						!b[home - 3] &&
						!attacked(pos, home - 1, them) &&
						!attacked(pos, home - 2, them)
					)
						moves.push({ from: home, to: home - 2 });
				}
			}
		} else {
			const dirs = type === 'r' ? ROOK_DIRS : type === 'b' ? BISHOP_DIRS : [...ROOK_DIRS, ...BISHOP_DIRS];
			for (const [df, dr] of dirs) {
				for (let k = 1; k < 8; k++) {
					const t = at(f + df * k, r + dr * k);
					if (t < 0) break;
					if (b[t]) {
						if (colorOf(b[t]) === them) add(sq, t);
						break;
					}
					add(sq, t);
				}
			}
		}
	}
	return moves;
}

/** The position after a move (no legality check). */
export function makeMove(pos: Position, m: Move): Position {
	const b = [...pos.board];
	const p = b[m.from];
	const type = p.toLowerCase();
	const me = pos.turn;
	let ep = -1;
	let castling = pos.castling;

	if (type === 'p') {
		// En passant capture removes the pawn behind the target
		if (m.to === pos.ep && file(m.from) !== file(m.to) && !b[m.to]) b[m.to + (me === 'w' ? -8 : 8)] = '';
		if (Math.abs(m.to - m.from) === 16) ep = (m.from + m.to) / 2;
	}
	if (type === 'k') {
		if (m.to - m.from === 2) {
			b[m.from + 1] = b[m.from + 3];
			b[m.from + 3] = '';
		} else if (m.from - m.to === 2) {
			b[m.from - 1] = b[m.from - 4];
			b[m.from - 4] = '';
		}
		castling = castling.replace(me === 'w' ? /[KQ]/g : /[kq]/g, '');
	}
	// A rook moving from, or being captured on, its corner loses that right
	const corners: Record<number, string> = { 0: 'Q', 7: 'K', 56: 'q', 63: 'k' };
	for (const sq of [m.from, m.to]) if (corners[sq]) castling = castling.replace(corners[sq], '');

	b[m.to] = m.promo ? (me === 'w' ? m.promo.toUpperCase() : m.promo) : p;
	b[m.from] = '';
	return { board: b, turn: me === 'w' ? 'b' : 'w', castling, ep };
}

export function legalMoves(pos: Position): Move[] {
	return pseudoMoves(pos).filter((m) => !inCheck(makeMove(pos, m), pos.turn));
}

export function isCheckmate(pos: Position): boolean {
	return inCheck(pos) && legalMoves(pos).length === 0;
}

/** Find the legal move matching a UCI string (promotion defaults to queen if missing). */
export function findMove(pos: Position, uci: string): Move | null {
	const m = parseUci(uci);
	if (!m) return null;
	return (
		legalMoves(pos).find(
			(l) => l.from === m.from && l.to === m.to && (l.promo ?? '') === (m.promo ?? (l.promo ? 'q' : ''))
		) ?? null
	);
}
