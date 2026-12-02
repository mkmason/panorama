import {
	MinigameContext,
	MinigameDef,
	MinigameInstance,
	MinigameStore,
	makeButton,
	makeLabel,
	shuffle
} from 'pages/minigames/framework';
import { parseLeadingJson } from 'common/parse-leading-json';

/**
 * Trivia (arcade, Open Trivia DB, fallback The Trivia API)
 * Rounds of 10 multiple-choice questions, 15 s each. Score: 100 per right answer + 10 per second left.
 * Open Trivia DB is asked with a session token (no repeats within a session) and url3986 encoding (decoded here).
 * If it fails (rate limit: one request per 5 s per IP, or down), The Trivia API is used for general categories.
 * Both hosts must be in domain_whitelist.kv3 (startup-only: needs a full restart).
 */

const QUESTIONS = 10;
const TIME = 15; // s per question
const OPENTDB = 'https://opentdb.com';
const TRIVIA_API = 'https://the-trivia-api.com/v2/questions';

interface Category {
	id: string;
	label: string;
	/** Open Trivia DB category id, 0 = any */
	opentdb: number;
	/** The Trivia API category, '' = any; null = no fallback (no matching category there) */
	fallback: string | null;
}

const CATEGORIES: Category[] = [
	{ id: 'games', label: 'VIDEO GAMES', opentdb: 15, fallback: null },
	{ id: 'general', label: 'GENERAL', opentdb: 9, fallback: 'general_knowledge' },
	{ id: 'computers', label: 'COMPUTERS', opentdb: 18, fallback: 'science' },
	{ id: 'any', label: 'ANYTHING', opentdb: 0, fallback: '' }
];

interface Question {
	text: string;
	answers: string[];
	correct: number;
	difficulty: string;
}

let sessionToken = '';

function get(url: string): Promise<any> {
	return new Promise((resolve, reject) => {
		try {
			$.AsyncWebRequest(url, {
				type: 'GET',
				complete: (d) => {
					const json = d.statusText === 'success' ? parseLeadingJson(d.responseText) : null;
					if (json == null) reject(d.statusText || 'request failed');
					else resolve(json);
				}
			});
		} catch (e) {
			reject(String(e)); // host not whitelisted (needs a restart after adding it)
		}
	});
}

function decode(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}

function makeQuestion(text: string, correct: string, wrong: string[], difficulty: string): Question {
	const answers = shuffle([correct, ...wrong]);
	return { text, answers, correct: answers.indexOf(correct), difficulty };
}

async function fromOpenTdb(cat: Category): Promise<Question[]> {
	if (!sessionToken) sessionToken = (await get(`${OPENTDB}/api_token.php?command=request`))?.token ?? '';
	const url =
		`${OPENTDB}/api.php?amount=${QUESTIONS}&type=multiple&encode=url3986` +
		(cat.opentdb ? `&category=${cat.opentdb}` : '') +
		(sessionToken ? `&token=${sessionToken}` : '');
	const res = await get(url);
	const code = Number(res?.response_code);
	if (code === 3 || code === 4) {
		// Token missing / used up: reset it and ask again once
		if (code === 4 && sessionToken) await get(`${OPENTDB}/api_token.php?command=reset&token=${sessionToken}`);
		else sessionToken = '';
		throw new Error(`opentdb token ${code}`);
	}
	if (code !== 0 || !Array.isArray(res?.results)) throw new Error(`opentdb code ${code}`);
	return res.results.map((r: any) =>
		makeQuestion(
			decode(r.question),
			decode(r.correct_answer),
			(r.incorrect_answers ?? []).map(decode),
			decode(r.difficulty ?? '')
		)
	);
}

async function fromTriviaApi(cat: Category): Promise<Question[]> {
	if (cat.fallback === null) throw new Error('no fallback category');
	const res = await get(`${TRIVIA_API}?limit=${QUESTIONS}${cat.fallback ? `&categories=${cat.fallback}` : ''}`);
	if (!Array.isArray(res)) throw new Error('bad response');
	return res.map((r: any) =>
		makeQuestion(r.question?.text ?? '', r.correctAnswer, r.incorrectAnswers ?? [], r.difficulty ?? '')
	);
}

async function loadQuestions(cat: Category): Promise<{ questions: Question[]; source: string }> {
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			return { questions: await fromOpenTdb(cat), source: 'Open Trivia DB' };
		} catch (e) {
			$.Msg(`[Trivia] opentdb failed: ${String(e)}`);
			if (!String(e).includes('token')) break;
		}
	}
	return { questions: await fromTriviaApi(cat), source: 'The Trivia API' };
}

class TriviaGame implements MinigameInstance {
	private readonly root: Panel;
	private readonly question: Label;
	private readonly meta: Label;
	private readonly timerBar: Panel;
	private readonly answers: Panel;
	private readonly footer: Panel;
	private cat: Category = CATEGORIES[0];
	private questions: Question[] = [];
	private index = 0;
	private score = 0;
	private right = 0;
	private askedAt = 0;
	private answered = false;
	private token = 0;
	private source = '';

	constructor(private readonly ctx: MinigameContext) {
		this.cat = CATEGORIES.find((c) => c.id === ctx.store.get<string>('lastCat', '')) ?? CATEGORIES[0];
		this.root = $.CreatePanel('Panel', ctx.stage, '', { class: 'tv' });
		const bar = $.CreatePanel('Panel', this.root, '', { class: 'minigames__toolbar' });
		for (const c of CATEGORIES) makeButton(bar, c.label, () => void this.newRound(c), `tv__cat tv__cat--${c.id}`);

		const card = $.CreatePanel('Panel', this.root, '', { class: 'tv__card' });
		this.meta = makeLabel(card, '', 'tv__meta');
		this.question = makeLabel(card, '', 'tv__question');
		const track = $.CreatePanel('Panel', card, '', { class: 'tv__timer' });
		this.timerBar = $.CreatePanel('Panel', track, '', { class: 'tv__timer-fill' });
		this.answers = $.CreatePanel('Panel', card, '', { class: 'tv__answers' });
		this.footer = $.CreatePanel('Panel', card, '', { class: 'tv__footer' });

		void this.newRound(this.cat);
		this.tick();
	}

	unmount() {
		this.token++;
	}

	private async newRound(cat: Category) {
		const token = ++this.token;
		this.cat = cat;
		this.ctx.store.set('lastCat', cat.id);
		for (const b of this.root.FindChildrenWithClassTraverse('tv__cat'))
			b.SetHasClass('minigames__btn--active', b.HasClass(`tv__cat--${cat.id}`));
		this.ctx.share('');
		this.questions = [];
		this.index = 0;
		this.score = 0;
		this.right = 0;
		this.answers.RemoveAndDeleteChildren();
		this.footer.RemoveAndDeleteChildren();
		this.meta.text = '';
		this.question.text = 'Loading questions…';
		this.ctx.setStatus('');
		try {
			const { questions, source } = await loadQuestions(cat);
			if (token !== this.token || !this.ctx.alive()) return;
			this.questions = questions.slice(0, QUESTIONS);
			this.source = source;
			this.ask();
		} catch (e) {
			if (token !== this.token || !this.ctx.alive()) return;
			this.question.text =
				"Couldn't load questions. If you just updated, restart the game (the web whitelist loads at startup); otherwise wait a few seconds and pick a category again.";
			$.Msg(`[Trivia] loading failed: ${String(e)}`);
		}
	}

	private ask() {
		const q = this.questions[this.index];
		this.answered = false;
		this.askedAt = Date.now();
		this.meta.text = `Question ${this.index + 1} / ${this.questions.length} · ${q.difficulty} · ${this.source}`;
		this.question.text = q.text;
		this.answers.RemoveAndDeleteChildren();
		this.footer.RemoveAndDeleteChildren();
		q.answers.forEach((a, i) => makeButton(this.answers, a, () => this.answer(i), 'tv__answer'));
		this.ctx.setStatus(`Score ${this.score}`);
	}

	private timeLeft(): number {
		return Math.max(0, TIME - (Date.now() - this.askedAt) / 1000);
	}

	/** Timer bar, and time-outs */
	private tick() {
		if (!this.ctx.alive()) return;
		if (this.questions.length > 0 && !this.answered) {
			const left = this.timeLeft();
			this.timerBar.style.width = `${(left / TIME) * 100}%`;
			this.timerBar.SetHasClass('tv__timer-fill--low', left < 5);
			if (left <= 0) this.answer(-1);
		}
		$.Schedule(0.05, () => this.tick());
	}

	private answer(i: number) {
		if (this.answered || this.questions.length === 0) return;
		this.answered = true;
		const q = this.questions[this.index];
		const left = this.timeLeft();
		const ok = i === q.correct;
		if (ok) {
			this.right++;
			this.score += 100 + Math.round(left) * 10;
		}
		const buttons = this.answers.Children();
		buttons[q.correct]?.AddClass('tv__answer--correct');
		if (i >= 0 && !ok) buttons[i]?.AddClass('tv__answer--wrong');
		makeLabel(
			this.footer,
			ok ? `Right! +${100 + Math.round(left) * 10}` : i < 0 ? "Time's up" : 'Wrong',
			ok ? 'tv__result tv__result--good' : 'tv__result'
		);
		const last = this.index + 1 >= this.questions.length;
		makeButton(this.footer, last ? 'RESULTS' : 'NEXT', () => this.next(), 'minigames__btn--primary');
		this.ctx.setStatus(`Score ${this.score}`);
	}

	private next() {
		this.index++;
		if (this.index < this.questions.length) this.ask();
		else this.finish();
	}

	private finish() {
		const store = this.ctx.store;
		const best = store.get<Record<string, number>>('best', {});
		const isBest = this.score > (best[this.cat.id] ?? 0);
		if (isBest) {
			best[this.cat.id] = this.score;
			store.set('best', best);
		}
		store.set('answered', store.get<number>('answered', 0) + this.questions.length);
		store.set('correct', store.get<number>('correct', 0) + this.right);

		this.answers.RemoveAndDeleteChildren();
		this.footer.RemoveAndDeleteChildren();
		this.meta.text = `${this.cat.label.toLowerCase()} · ${this.source}`;
		this.question.text = `${this.right} / ${this.questions.length} right · ${this.score} points${isBest ? ' (new best!)' : ''}`;
		makeButton(this.footer, 'PLAY AGAIN', () => void this.newRound(this.cat), 'minigames__btn--primary');
		this.timerBar.style.width = '0%';
		this.ctx.setStatus(`Best (${this.cat.label.toLowerCase()}): ${Math.max(best[this.cat.id] ?? 0, this.score)}`);
		this.ctx.share(
			`Momentum Trivia (${this.cat.label.toLowerCase()}): ${this.right}/${this.questions.length}, ${this.score} points`
		);
	}
}

export const triviaGame: MinigameDef = {
	id: 'trivia',
	name: 'Trivia',
	category: 'arcade',
	tagline: 'Video game and general trivia',
	details:
		'Ten multiple-choice questions, 15 seconds each: 100 points per right answer plus 10 per second left. Questions from the Open Trivia DB (CC BY-SA 4.0), with The Trivia API as a fallback.',
	source: 'opentdb.com / the-trivia-api.com',
	create: (ctx) => new TriviaGame(ctx),
	summary: (store: MinigameStore) => {
		const answered = store.get<number>('answered', 0);
		if (!answered) return '';
		const best = store.get<Record<string, number>>('best', {});
		const lines = CATEGORIES.filter((c) => best[c.id]).map((c) => `Best ${c.label.toLowerCase()}: ${best[c.id]}`);
		lines.push(`${store.get<number>('correct', 0)} / ${answered} answered right`);
		return lines.join('<br>');
	}
};
