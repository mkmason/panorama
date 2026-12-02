import {
	MinigameContext,
	MinigameDef,
	MinigameInstance,
	MinigameStore,
	makeButton,
	makeLabel
} from 'pages/minigames/framework';
import { MgMap, loadMaps } from 'pages/minigames/data/maps';

/**
 * Higher or Lower (arcade, Momentum API)
 * Two maps: the left shows its stat, guess whether the right one's is higher or lower (ties count as right).
 * A right guess moves the right map over and draws a new one; one miss ends the run. Best run saved per stat.
 */

interface StatDef {
	id: 'uniqueCompletions' | 'completions' | 'favorites';
	label: string;
	/** Noun shown under the value */
	unit: string;
}

const STATS: StatDef[] = [
	{ id: 'uniqueCompletions', label: 'PLAYERS FINISHED', unit: 'players have finished it' },
	{ id: 'completions', label: 'COMPLETIONS', unit: 'total completions' },
	{ id: 'favorites', label: 'FAVORITES', unit: 'favorites' }
];

const REVEAL_DELAY = 1.1; // s to show the revealed value before moving on

interface Side {
	root: Panel;
	img: Image;
	name: Label;
	value: Label;
	unit: Label;
	buttons: Panel;
	again: Button | null;
}

class HigherLowerGame implements MinigameInstance {
	private readonly root: Panel;
	private readonly left: Side;
	private readonly right: Side;
	private readonly vs: Label;
	private maps: MgMap[] = [];
	private stat: StatDef = STATS[0];
	private a: MgMap | null = null;
	private b: MgMap | null = null;
	private score = 0;
	private busy = false;
	private token = 0;

	constructor(private readonly ctx: MinigameContext) {
		this.stat = STATS.find((s) => s.id === ctx.store.get<string>('lastStat', '')) ?? STATS[0];
		this.root = $.CreatePanel('Panel', ctx.stage, '', { class: 'hl' });
		const bar = $.CreatePanel('Panel', this.root, '', { class: 'minigames__toolbar' });
		for (const s of STATS) makeButton(bar, s.label, () => this.newRun(s), `hl__stat hl__stat--${s.id}`);

		const arena = $.CreatePanel('Panel', this.root, '', { class: 'hl__arena' });
		this.left = this.makeSide(arena, false);
		this.vs = makeLabel(arena, 'VS', 'hl__vs');
		this.right = this.makeSide(arena, true);

		ctx.setStatus('Loading maps…');
		loadMaps((n, total) => ctx.alive() && ctx.setStatus(`Loading maps… ${n} / ${total}`))
			.then((maps) => {
				if (!ctx.alive()) return;
				this.maps = maps;
				this.newRun(this.stat);
			})
			.catch((e) => ctx.alive() && ctx.setStatus(`Couldn't load the map list (${String(e)})`));
	}

	unmount() {
		this.token++;
	}

	private makeSide(parent: Panel, guessing: boolean): Side {
		const root = $.CreatePanel('Panel', parent, '', { class: 'hl__side' });
		const img = $.CreatePanel('Image', root, '', {
			class: 'hl__img',
			scaling: 'stretch-to-cover-preserve-aspect'
		});
		const shade = $.CreatePanel('Panel', root, '', { class: 'hl__shade' });
		const name = makeLabel(shade, '', 'hl__name');
		const value = makeLabel(shade, '', 'hl__value');
		const unit = makeLabel(shade, '', 'hl__unit');
		const buttons = $.CreatePanel('Panel', shade, '', { class: 'hl__buttons' });
		let again: Button | null = null;
		if (guessing) {
			makeButton(buttons, '▲ HIGHER', () => this.guess(true), 'minigames__btn--primary hl__btn');
			makeButton(buttons, '▼ LOWER', () => this.guess(false), 'minigames__btn--primary hl__btn');
			again = makeButton(shade, 'PLAY AGAIN', () => this.newRun(this.stat), 'minigames__btn--primary hl__btn');
			again.visible = false;
		}
		return { root, img, name, value, unit, buttons, again };
	}

	private value(m: MgMap): number {
		return m[this.stat.id];
	}

	private randomMap(except: MgMap | null): MgMap {
		// Skip maps nobody has finished for completion stats (lots of 0 vs 0 otherwise)
		for (let tries = 0; tries < 50; tries++) {
			const m = this.maps[Math.floor(Math.random() * this.maps.length)];
			if (m === except) continue;
			if (this.value(m) === 0 && tries < 40) continue;
			return m;
		}
		return this.maps[0];
	}

	private newRun(stat: StatDef) {
		if (this.maps.length < 2) return;
		this.token++;
		this.stat = stat;
		this.ctx.store.set('lastStat', stat.id);
		for (const b of this.root.FindChildrenWithClassTraverse('hl__stat'))
			b.SetHasClass('minigames__btn--active', b.HasClass(`hl__stat--${stat.id}`));
		this.score = 0;
		this.busy = false;
		this.ctx.share('');
		this.a = this.randomMap(null);
		this.b = this.randomMap(this.a);
		this.draw();
	}

	private fill(side: Side, m: MgMap, reveal: boolean) {
		side.img.SetImage(m.images[0]);
		side.name.text = m.name;
		side.value.text = reveal ? this.value(m).toLocaleString() : '?';
		side.unit.text = this.stat.unit;
	}

	private draw() {
		if (!this.a || !this.b) return;
		this.fill(this.left, this.a, true);
		this.fill(this.right, this.b, false);
		this.right.buttons.visible = true;
		if (this.right.again) this.right.again.visible = false;
		this.right.root.RemoveClass('hl__side--right');
		this.right.root.RemoveClass('hl__side--wrong');
		this.vs.text = 'VS';
		this.ctx.setStatus(`Score ${this.score} · best ${this.best()}`);
	}

	private best(): number {
		return this.ctx.store.get<Record<string, number>>('best', {})[this.stat.id] ?? 0;
	}

	private guess(higher: boolean) {
		if (this.busy || !this.a || !this.b) return;
		this.busy = true;
		const av = this.value(this.a);
		const bv = this.value(this.b);
		const right = higher ? bv >= av : bv <= av;
		this.right.value.text = bv.toLocaleString();
		this.right.buttons.visible = false;
		this.right.root.AddClass(right ? 'hl__side--right' : 'hl__side--wrong');
		this.vs.text = right ? '✓' : '✗';

		const token = this.token;
		if (right) {
			this.score++;
			this.ctx.setStatus(`Score ${this.score} · best ${Math.max(this.best(), this.score)}`);
			$.Schedule(REVEAL_DELAY, () => {
				if (token !== this.token || !this.ctx.alive()) return;
				this.a = this.b;
				this.b = this.randomMap(this.a);
				this.busy = false;
				this.draw();
			});
		} else {
			this.endRun();
		}
	}

	private endRun() {
		const store = this.ctx.store;
		const best = store.get<Record<string, number>>('best', {});
		const isBest = this.score > (best[this.stat.id] ?? 0);
		if (isBest) {
			best[this.stat.id] = this.score;
			store.set('best', best);
		}
		store.set('runs', store.get<number>('runs', 0) + 1);
		this.ctx.setStatus(`Run over: ${this.score}${isBest ? ' (new best!)' : ` · best ${best[this.stat.id] ?? 0}`}`);
		if (this.right.again) this.right.again.visible = true;
		this.ctx.share(`Momentum Higher or Lower (${this.stat.label.toLowerCase()}): ${this.score} in a row`);
	}
}

export const higherLowerGame: MinigameDef = {
	id: 'higherlower',
	name: 'Higher or Lower',
	category: 'arcade',
	tagline: 'Which map has more completions?',
	details:
		'Two maps side by side: is the right one’s stat higher or lower? Ties count as right. One miss ends the run. Stats: players finished, total completions, or favorites.',
	source: 'Momentum API',
	create: (ctx) => new HigherLowerGame(ctx),
	summary: (store: MinigameStore) => {
		const best = store.get<Record<string, number>>('best', {});
		return STATS.filter((s) => best[s.id])
			.map((s) => `Best (${s.label.toLowerCase()}): ${best[s.id]}`)
			.join('<br>');
	}
};
