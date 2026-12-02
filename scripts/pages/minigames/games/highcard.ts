import {
	MinigameContext,
	MinigameDef,
	MinigameInstance,
	MinigameStore,
	makeButton,
	makeLabel,
	shuffle
} from 'pages/minigames/framework';

/**
 * High Card (arcade, local deck + deckofcardsapi.com card images)
 * Guess whether the next card is higher or lower (aces high; a tie loses). Each right guess adds the current streak
 * to the pot (1, then 2, then 3…). Cash out to bank the pot; a wrong guess loses it. Best bank is saved.
 * Card faces are PNGs from deckofcardsapi.com (images, so no whitelist needed), with a text fallback.
 */

const SUITS = ['S', 'H', 'D', 'C'] as const;
const SUIT_GLYPH: Record<string, string> = { S: '♠', H: '♥', D: '♦', C: '♣' };
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '0', 'J', 'Q', 'K', 'A']; // '0' = ten (the API's code)
const IMG = 'https://deckofcardsapi.com/static/img/';
const HISTORY = 8;

interface Card {
	rank: number; // 2..14
	code: string; // e.g. "0H"
}

function newDeck(): Card[] {
	const deck: Card[] = [];
	for (const s of SUITS) RANKS.forEach((r, i) => deck.push({ rank: i + 2, code: r + s }));
	return shuffle(deck);
}

function cardText(c: Card): string {
	const r = c.code[0] === '0' ? '10' : c.code[0];
	return `${r}${SUIT_GLYPH[c.code[1]]}`;
}

class HighCardGame implements MinigameInstance {
	private readonly root: Panel;
	private readonly table: Panel;
	private readonly history: Panel;
	private readonly pot: Label;
	private readonly info: Label;
	private readonly controls: Panel;
	private deck: Card[] = [];
	private current: Card | null = null;
	private streak = 0;
	private potValue = 0;
	private over = false;

	constructor(private readonly ctx: MinigameContext) {
		this.root = $.CreatePanel('Panel', ctx.stage, '', { class: 'hc' });
		const bar = $.CreatePanel('Panel', this.root, '', { class: 'minigames__toolbar' });
		makeButton(bar, 'NEW GAME', () => this.newGame(), 'minigames__btn--primary');
		makeLabel(bar, 'Aces high. A tie loses. Each right guess adds your streak to the pot.', 'minigames__hint');

		this.history = $.CreatePanel('Panel', this.root, '', { class: 'hc__history' });
		this.table = $.CreatePanel('Panel', this.root, '', { class: 'hc__table' });
		this.pot = makeLabel(this.root, '', 'hc__pot');
		this.info = makeLabel(this.root, '', 'hc__info');
		this.controls = $.CreatePanel('Panel', this.root, '', { class: 'hc__controls' });
		this.newGame();
	}

	unmount() {
		this.over = true;
	}

	private draw(): Card {
		if (this.deck.length === 0) this.deck = newDeck();
		return this.deck.pop()!;
	}

	private makeCard(parent: GenericPanel, card: Card, cls: string): Panel {
		const p = $.CreatePanel('Panel', parent, '', { class: `hc__card ${cls}` });
		const text = makeLabel(p, cardText(card), 'hc__cardtext');
		text.SetHasClass('hc__cardtext--red', card.code[1] === 'H' || card.code[1] === 'D');
		const img = $.CreatePanel('Image', p, '', { class: 'hc__cardimg', scaling: 'stretch-to-fit-preserve-aspect' });
		// Text shows until the image loads (and stays if it fails)
		$.RegisterEventHandler('PanelLoaded', img, () => text.IsValid() && (text.visible = false));
		img.SetImage(`${IMG}${card.code}.png`);
		return p;
	}

	private newGame() {
		this.deck = newDeck();
		this.streak = 0;
		this.potValue = 0;
		this.over = false;
		this.history.RemoveAndDeleteChildren();
		this.ctx.share('');
		this.current = this.draw();
		this.show();
	}

	private show() {
		this.table.RemoveAndDeleteChildren();
		if (this.current) this.makeCard(this.table, this.current, 'hc__card--big');
		this.pot.text = `Pot ${this.potValue}`;
		this.info.text = `Streak ${this.streak} · ${this.deck.length} cards left in the deck · best bank ${this.best()}`;
		this.controls.RemoveAndDeleteChildren();
		if (this.over) {
			makeButton(this.controls, 'PLAY AGAIN', () => this.newGame(), 'minigames__btn--primary hc__btn');
			return;
		}
		makeButton(this.controls, '▲ HIGHER', () => this.guess(true), 'minigames__btn--primary hc__btn');
		makeButton(this.controls, '▼ LOWER', () => this.guess(false), 'minigames__btn--primary hc__btn');
		if (this.potValue > 0) makeButton(this.controls, `CASH OUT ${this.potValue}`, () => this.cashOut(), 'hc__btn');
	}

	private best(): number {
		return this.ctx.store.get<number>('best', 0);
	}

	private guess(higher: boolean) {
		if (this.over || !this.current) return;
		const prev = this.current;
		const next = this.draw();
		const right = higher ? next.rank > prev.rank : next.rank < prev.rank;

		this.makeCard(this.history, prev, 'hc__card--small');
		// (DeleteAsync doesn't remove the child right away, so don't loop on the child count)
		const kids = this.history.Children();
		for (const k of kids.slice(0, Math.max(0, kids.length - HISTORY))) k.DeleteAsync(0);
		this.current = next;

		if (right) {
			this.streak++;
			this.potValue += this.streak;
			this.ctx.setStatus(`${cardText(next)}: right! +${this.streak}`);
		} else {
			this.ctx.setStatus(
				`${cardText(next)}: ${next.rank === prev.rank ? 'a tie' : 'wrong'}. The pot of ${this.potValue} is lost.`
			);
			this.endRun(0);
		}
		this.show();
	}

	private cashOut() {
		if (this.over || this.potValue === 0) return;
		this.ctx.setStatus(`Banked ${this.potValue}`);
		this.endRun(this.potValue);
		this.show();
	}

	private endRun(banked: number) {
		this.over = true;
		const store = this.ctx.store;
		store.set('runs', store.get<number>('runs', 0) + 1);
		const isBest = banked > this.best();
		if (isBest) store.set('best', banked);
		if (banked > 0) {
			if (isBest) this.ctx.setStatus(`Banked ${banked}: new best!`);
			this.ctx.share(`Momentum High Card: banked ${banked} on a streak of ${this.streak}`);
		}
	}
}

export const highCardGame: MinigameDef = {
	id: 'cards',
	name: 'High Card',
	category: 'arcade',
	tagline: 'Higher or lower with a deck of cards',
	details:
		'Guess whether the next card is higher or lower (aces high, a tie loses). Each right guess adds your streak to the pot; cash out to bank it, or keep going and risk it.',
	source: 'Local deck + deckofcardsapi.com images',
	create: (ctx) => new HighCardGame(ctx),
	summary: (store: MinigameStore) => {
		const runs = store.get<number>('runs', 0);
		return runs ? `Best bank: ${store.get<number>('best', 0)} · ${runs} runs` : '';
	}
};
