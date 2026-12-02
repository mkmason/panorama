import {
	MinigameContext,
	MinigameDef,
	MinigameInstance,
	MinigameStore,
	layoutSize,
	makeButton,
	makeLabel
} from 'pages/minigames/framework';

/**
 * Reaction Test (arcade, local)
 *  - Reflex: wait for the pad to turn green, then click. 5 tries, scored by the average. Clicking early is a false
 *    start (the try is redone).
 *  - Targets: 20 targets appear one at a time at random spots, each for TARGET_LIFE s. Scored by hits and the
 *    average time to hit.
 * Times are Date.now() deltas measured from the frame the change was made, so they include ~1 frame of display lag.
 */

const REFLEX_TRIES = 5;
const REFLEX_MIN_WAIT = 1.5; // s
const REFLEX_MAX_WAIT = 4.5; // s
const TARGET_COUNT = 20;
const TARGET_LIFE = 1.2; // s
const TARGET_SIZE = 64; // px
const TARGET_GAP_MIN = 0.25; // s between targets
const TARGET_GAP_MAX = 0.6;

type Mode = 'reflex' | 'targets';
type ReflexState = 'idle' | 'waiting' | 'go' | 'early' | 'result' | 'done';

class ReactionGame implements MinigameInstance {
	private readonly root: Panel;
	private readonly area: Panel;
	private mode: Mode = 'reflex';
	private token = 0; // bumped on every mode change / restart: scheduled callbacks with an old token do nothing

	// Reflex
	private pad: Button | null = null;
	private padText: Label | null = null;
	private reflexState: ReflexState = 'idle';
	private goTime = 0;
	private times: number[] = [];

	// Targets
	private hits: number[] = [];
	private spawned = 0;

	constructor(private readonly ctx: MinigameContext) {
		this.root = $.CreatePanel('Panel', ctx.stage, '', { class: 'rx' });
		const modes = $.CreatePanel('Panel', this.root, '', { class: 'minigames__toolbar' });
		makeButton(modes, 'REFLEX', () => this.setMode('reflex'), 'rx__mode rx__mode--reflex');
		makeButton(modes, 'TARGETS', () => this.setMode('targets'), 'rx__mode rx__mode--targets');
		makeLabel(modes, 'Times include about one frame of display lag.', 'minigames__hint');
		this.area = $.CreatePanel('Panel', this.root, '', { class: 'rx__area' });
		this.setMode('reflex');
	}

	unmount() {
		this.token++;
	}

	private setMode(mode: Mode) {
		this.mode = mode;
		this.token++;
		for (const b of this.root.FindChildrenWithClassTraverse('rx__mode'))
			b.SetHasClass('minigames__btn--active', b.HasClass(`rx__mode--${mode}`));
		this.area.RemoveAndDeleteChildren();
		this.ctx.share('');
		if (mode === 'reflex') this.initReflex();
		else this.initTargets();
	}

	// --- Reflex ------------------------------------------------------------------------------------------------

	private initReflex() {
		this.pad = $.CreatePanel('Button', this.area, '', { class: 'rx__pad' });
		this.padText = $.CreatePanel('Label', this.pad, '', { class: 'rx__padtext', text: '' });
		this.pad.SetPanelEvent('onactivate', () => this.onPadClick());
		this.times = [];
		this.setReflex('idle', 'Click to start');
		this.ctx.setStatus(`Reflex: ${REFLEX_TRIES} tries, wait for green`);
	}

	private setReflex(state: ReflexState, text: string) {
		this.reflexState = state;
		if (!this.pad || !this.padText) return;
		for (const s of ['idle', 'waiting', 'go', 'early', 'result', 'done'])
			this.pad.SetHasClass(`rx__pad--${s}`, s === state);
		this.padText.text = text;
	}

	private onPadClick() {
		const now = Date.now();
		switch (this.reflexState) {
			case 'idle':
			case 'early':
			case 'result':
				this.startWait();
				break;
			case 'waiting':
				this.token++; // cancel the pending "go"
				this.setReflex('early', 'Too soon! Click to try again');
				break;
			case 'go': {
				const t = now - this.goTime;
				this.times.push(t);
				if (this.times.length >= REFLEX_TRIES) this.finishReflex();
				else
					this.setReflex('result', `${t} ms\nTry ${this.times.length} / ${REFLEX_TRIES}, click for the next`);
				break;
			}
			case 'done':
				this.times = [];
				this.startWait();
				break;
		}
	}

	private startWait() {
		const token = ++this.token;
		this.setReflex('waiting', 'Wait for green…');
		const delay = REFLEX_MIN_WAIT + Math.random() * (REFLEX_MAX_WAIT - REFLEX_MIN_WAIT);
		$.Schedule(delay, () => {
			if (token !== this.token || !this.ctx.alive() || this.reflexState !== 'waiting') return;
			this.setReflex('go', 'CLICK!');
			this.goTime = Date.now();
		});
	}

	private finishReflex() {
		const avg = Math.round(this.times.reduce((a, b) => a + b, 0) / this.times.length);
		const best = Math.min(...this.times);
		const store = this.ctx.store;
		const prevBest = store.get<number>('bestReflexAvg', 0);
		const isBest = !prevBest || avg < prevBest;
		if (isBest) store.set('bestReflexAvg', avg);
		store.set('rounds', store.get<number>('rounds', 0) + 1);
		this.setReflex(
			'done',
			`Average ${avg} ms${isBest ? ' (new best!)' : ''}\nFastest ${best} ms · ${this.times.join(' / ')}\nClick to play again`
		);
		this.ctx.setStatus(`Best average: ${isBest ? avg : prevBest} ms`);
		this.ctx.share(`Momentum Reaction Test: ${avg} ms average (fastest ${best} ms)`);
	}

	// --- Targets -----------------------------------------------------------------------------------------------

	private initTargets() {
		this.hits = [];
		this.spawned = 0;
		makeButton(this.area, 'START', () => this.startTargets(), 'minigames__btn--primary rx__start');
		this.ctx.setStatus(`Targets: ${TARGET_COUNT} targets, ${TARGET_LIFE} s each`);
	}

	private startTargets() {
		this.token++;
		this.area.RemoveAndDeleteChildren();
		this.ctx.share('');
		this.hits = [];
		this.spawned = 0;
		this.scheduleTarget(0.5);
	}

	private scheduleTarget(delay: number) {
		const token = this.token;
		$.Schedule(delay, () => {
			if (token !== this.token || !this.ctx.alive()) return;
			if (this.spawned >= TARGET_COUNT) this.finishTargets();
			else this.spawnTarget();
		});
	}

	private spawnTarget() {
		const token = this.token;
		const { w, h } = layoutSize(this.area);
		const x = Math.random() * Math.max(0, w - TARGET_SIZE);
		const y = Math.random() * Math.max(0, h - TARGET_SIZE);
		const target = $.CreatePanel('Button', this.area, '', { class: 'rx__target' });
		target.style.position = `${Math.round(x)}px ${Math.round(y)}px 0px`;
		const born = Date.now();
		this.spawned++;
		this.ctx.setStatus(`Target ${this.spawned} / ${TARGET_COUNT} · hits ${this.hits.length}`);
		let done = false;
		const gap = () => TARGET_GAP_MIN + Math.random() * (TARGET_GAP_MAX - TARGET_GAP_MIN);
		target.SetPanelEvent('onactivate', () => {
			if (done || token !== this.token) return;
			done = true;
			this.hits.push(Date.now() - born);
			target.DeleteAsync(0);
			this.scheduleTarget(gap());
		});
		$.Schedule(TARGET_LIFE, () => {
			if (done || token !== this.token || !this.ctx.alive()) return;
			done = true;
			if (target.IsValid()) target.DeleteAsync(0);
			this.scheduleTarget(gap());
		});
	}

	private finishTargets() {
		const n = this.hits.length;
		const avg = n > 0 ? Math.round(this.hits.reduce((a, b) => a + b, 0) / n) : 0;
		const store = this.ctx.store;
		const prev = store.get<{ hits: number; avg: number } | null>('bestTargets', null);
		const isBest = !prev || n > prev.hits || (n === prev.hits && avg < prev.avg);
		if (isBest) store.set('bestTargets', { hits: n, avg });
		store.set('rounds', store.get<number>('rounds', 0) + 1);

		const box = $.CreatePanel('Panel', this.area, '', { class: 'rx__result' });
		makeLabel(
			box,
			`${n} / ${TARGET_COUNT} hit${n > 0 ? ` · ${avg} ms average` : ''}${isBest ? ' (new best!)' : ''}`,
			'rx__result-text'
		);
		makeButton(box, 'PLAY AGAIN', () => this.startTargets(), 'minigames__btn--primary');
		this.ctx.setStatus(isBest ? 'New best!' : `Best: ${prev!.hits} / ${TARGET_COUNT} · ${prev!.avg} ms`);
		this.ctx.share(`Momentum Reaction Targets: ${n}/${TARGET_COUNT} hit, ${avg} ms average`);
	}
}

export const reactionGame: MinigameDef = {
	id: 'reaction',
	name: 'Reaction Test',
	category: 'arcade',
	tagline: 'Click when it turns green, or hit targets as they appear',
	details:
		'<b>Reflex:</b> wait for green, then click. Five tries, scored by the average.<br><b>Targets:</b> twenty targets, each on screen for 1.2 s.',
	source: 'Local',
	create: (ctx) => new ReactionGame(ctx),
	summary: (store: MinigameStore) => {
		const reflex = store.get<number>('bestReflexAvg', 0);
		const targets = store.get<{ hits: number; avg: number } | null>('bestTargets', null);
		const parts: string[] = [];
		if (reflex) parts.push(`Best reflex average: ${reflex} ms`);
		if (targets) parts.push(`Best targets: ${targets.hits}/${TARGET_COUNT} at ${targets.avg} ms`);
		return parts.join('<br>');
	}
};
