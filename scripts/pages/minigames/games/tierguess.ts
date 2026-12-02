import {
	MinigameContext,
	MinigameDef,
	MinigameInstance,
	MinigameStore,
	makeButton,
	makeLabel
} from 'pages/minigames/framework';
import { MapTier, MgMap, gamemodeName, getMainTier, loadMaps } from 'pages/minigames/data/maps';

/**
 * Tier Guess (arcade, Momentum API)
 * Ten maps a round: look at the screenshots (they cycle) and guess the main track's tier. 3 points for exact,
 * 1 for one off. The map name can be shown or hidden (saved). Maps without a tier are skipped.
 */

const ROUND = 10;
const MAX_TIER = 10;
const CYCLE = 3; // s per screenshot
const PICK_TRIES = 8; // maps tried for one without a tier before giving up

interface Result {
	map: MgMap;
	tier: number;
	guess: number;
	points: number;
}

class TierGuessGame implements MinigameInstance {
	private readonly root: Panel;
	private readonly img: Image;
	private readonly name: Label;
	private readonly mode: Label;
	private readonly pad: Panel;
	private readonly feedback: Label;
	private readonly next: Button;
	private readonly summary: Panel;
	private readonly nameToggle: Button;
	private maps: MgMap[] = [];
	private used = new Set<number>();
	private results: Result[] = [];
	private current: { map: MgMap; tier: MapTier } | null = null;
	private imageIndex = 0;
	private showName: boolean;
	private token = 0;
	private answered = false;

	constructor(private readonly ctx: MinigameContext) {
		this.showName = ctx.store.get<boolean>('showName', false);
		this.root = $.CreatePanel('Panel', ctx.stage, '', { class: 'tg' });

		const bar = $.CreatePanel('Panel', this.root, '', { class: 'minigames__toolbar' });
		makeButton(bar, 'NEW ROUND', () => this.newRound(), 'minigames__btn--primary');
		this.nameToggle = makeButton(bar, '', () => this.toggleName());
		makeLabel(bar, 'Exact tier = 3 points, one off = 1.', 'minigames__hint');

		const body = $.CreatePanel('Panel', this.root, '', { class: 'tg__body' });
		const view = $.CreatePanel('Panel', body, '', { class: 'tg__view' });
		this.img = $.CreatePanel('Image', view, '', { class: 'tg__img', scaling: 'stretch-to-fit-preserve-aspect' });

		const side = $.CreatePanel('Panel', body, '', { class: 'tg__side' });
		this.name = makeLabel(side, '', 'tg__name');
		this.mode = makeLabel(side, '', 'tg__mode');
		this.pad = $.CreatePanel('Panel', side, '', { class: 'tg__pad' });
		for (let t = 1; t <= MAX_TIER; t++) makeButton(this.pad, String(t), () => this.guess(t), 'tg__tier');
		this.feedback = makeLabel(side, '', 'tg__feedback');
		this.next = makeButton(side, 'NEXT', () => void this.nextMap(), 'minigames__btn--primary');
		this.summary = $.CreatePanel('Panel', side, '', { class: 'tg__summary' });
		this.updateNameToggle();

		ctx.setStatus('Loading maps…');
		loadMaps((n, total) => ctx.alive() && ctx.setStatus(`Loading maps… ${n} / ${total}`))
			.then((maps) => {
				if (!ctx.alive()) return;
				this.maps = maps;
				this.newRound();
			})
			.catch((e) => ctx.alive() && ctx.setStatus(`Couldn't load the map list (${String(e)})`));
		this.cycle();
	}

	unmount() {
		this.token++;
	}

	private toggleName() {
		this.showName = !this.showName;
		this.ctx.store.set('showName', this.showName);
		this.updateNameToggle();
		this.updateName();
	}

	private updateNameToggle() {
		(this.nameToggle.GetChild(0) as Label).text = this.showName ? 'NAME: SHOWN' : 'NAME: HIDDEN';
	}

	private updateName() {
		if (!this.current) return;
		this.name.text = this.showName || this.answered ? this.current.map.name : '???';
	}

	/** Cycle the current map's screenshots */
	private cycle() {
		if (!this.ctx.alive()) return;
		const m = this.current?.map;
		if (m && m.images.length > 1) {
			this.imageIndex = (this.imageIndex + 1) % m.images.length;
			this.img.SetImage(m.images[this.imageIndex]);
		}
		$.Schedule(CYCLE, () => this.cycle());
	}

	private newRound() {
		if (this.maps.length === 0) return;
		this.token++;
		this.results = [];
		this.used.clear();
		this.summary.RemoveAndDeleteChildren();
		this.ctx.share('');
		void this.nextMap();
	}

	private async nextMap() {
		if (this.results.length >= ROUND) return;
		const token = ++this.token;
		this.current = null;
		this.answered = false;
		this.next.visible = false;
		this.pad.visible = false;
		this.feedback.text = '';
		this.name.text = '';
		this.mode.text = '';
		this.ctx.setStatus(`Map ${this.results.length + 1} / ${ROUND} · loading…`);

		for (let i = 0; i < PICK_TRIES; i++) {
			const m = this.maps[Math.floor(Math.random() * this.maps.length)];
			if (this.used.has(m.id)) continue;
			this.used.add(m.id);
			const tier = await getMainTier(m.id);
			if (token !== this.token || !this.ctx.alive()) return;
			if (!tier || tier.tier > MAX_TIER) continue;
			this.show(m, tier);
			return;
		}
		this.ctx.setStatus("Couldn't find a map with a tier. Try NEW ROUND.");
	}

	private show(map: MgMap, tier: MapTier) {
		this.current = { map, tier };
		this.imageIndex = 0;
		this.img.SetImage(map.images[0]);
		this.mode.text = gamemodeName(tier.gamemode);
		this.updateName();
		this.pad.visible = true;
		for (const b of this.pad.Children()) b.RemoveClass('tg__tier--answer');
		this.ctx.setStatus(`Map ${this.results.length + 1} / ${ROUND} · score ${this.score()}`);
	}

	private score(): number {
		return this.results.reduce((s, r) => s + r.points, 0);
	}

	private guess(t: number) {
		if (!this.current || this.answered) return;
		this.answered = true;
		const actual = this.current.tier.tier;
		const diff = Math.abs(t - actual);
		const points = diff === 0 ? 3 : diff === 1 ? 1 : 0;
		this.results.push({ map: this.current.map, tier: actual, guess: t, points });
		this.pad.Children()[actual - 1]?.AddClass('tg__tier--answer');
		this.feedback.text =
			diff === 0 ? `Exact! Tier ${actual} (+3)` : `Tier ${actual}, you said ${t} (${points ? '+1' : '+0'})`;
		this.feedback.SetHasClass('tg__feedback--good', points > 0);
		this.updateName();
		this.ctx.setStatus(`Map ${this.results.length} / ${ROUND} · score ${this.score()}`);
		if (this.results.length >= ROUND) this.finish();
		else this.next.visible = true;
	}

	private finish() {
		const score = this.score();
		const store = this.ctx.store;
		const best = store.get<number>('best', 0);
		const isBest = score > best;
		if (isBest) store.set('best', score);
		store.set('rounds', store.get<number>('rounds', 0) + 1);

		makeLabel(this.summary, `Round score ${score} / ${ROUND * 3}${isBest ? ' (new best!)' : ''}`, 'tg__sum-title');
		for (const r of this.results)
			makeLabel(
				this.summary,
				`${r.points === 3 ? '🟩' : r.points === 1 ? '🟨' : '🟥'} ${r.map.name}: tier ${r.tier} (you: ${r.guess})`,
				'tg__sum-row'
			);
		makeButton(this.summary, 'PLAY AGAIN', () => this.newRound(), 'minigames__btn--primary');
		this.ctx.setStatus(`Round over: ${score} / ${ROUND * 3} · best ${Math.max(best, score)}`);
		const grid = this.results.map((r) => (r.points === 3 ? '🟩' : r.points === 1 ? '🟨' : '🟥')).join('');
		this.ctx.share(`Momentum Tier Guess ${grid} ${score}/${ROUND * 3}`);
	}
}

export const tierGuessGame: MinigameDef = {
	id: 'tierguess',
	name: 'Tier Guess',
	category: 'arcade',
	tagline: 'Guess a map’s tier from its screenshots',
	details:
		'Ten maps a round. Look at the screenshots and guess the main track’s tier: 3 points for exact, 1 for one off. The map name can be hidden for a harder round.',
	source: 'Momentum API',
	create: (ctx) => new TierGuessGame(ctx),
	summary: (store: MinigameStore) => {
		const rounds = store.get<number>('rounds', 0);
		return rounds ? `Best round: ${store.get<number>('best', 0)} / ${ROUND * 3} · ${rounds} rounds played` : '';
	}
};
