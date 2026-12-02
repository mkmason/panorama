import { PanelHandler } from 'util/module-helpers';
import { MinigameDef, MinigameInfo, MinigameInstance, MinigameStore, dailyLabel } from 'pages/minigames/framework';
import { reactionGame } from 'pages/minigames/games/reaction';
import { minesweeperGame } from 'pages/minigames/games/minesweeper';
import { mapGuessGame } from 'pages/minigames/games/mapguess';
import { higherLowerGame } from 'pages/minigames/games/higherlower';
import { tierGuessGame } from 'pages/minigames/games/tierguess';
import { fiveLettersGame } from 'pages/minigames/games/fiveletters';
import { sudokuGame } from 'pages/minigames/games/sudoku';
import { triviaGame } from 'pages/minigames/games/trivia';
import { highCardGame } from 'pages/minigames/games/highcard';
import { chessGame } from 'pages/minigames/games/chess';

/**
 * Minigames page (main menu, next to Stats). Browse view: game cards (Daily / Arcade) and a details panel with Play.
 * Game view: Back, title, status line and the stage the game builds into. Plan and per-game specs: MINIGAMES_PLAN.md.
 * Shared game interface and helpers: pages/minigames/framework.ts. Each built game is a module in games/.
 */

/** Built games */
const BUILT: MinigameDef[] = [
	mapGuessGame,
	sudokuGame,
	chessGame,
	fiveLettersGame,
	higherLowerGame,
	tierGuessGame,
	reactionGame,
	minesweeperGame,
	triviaGame,
	highCardGame
];

/** Planned games, shown as SOON until their module exists */
const PLANNED: MinigameInfo[] = [
	{
		id: 'mapguess',
		name: 'Map Guess',
		category: 'daily',
		tagline: 'Name the Momentum map from a zoomed-in screenshot',
		details: 'A tight crop of a map screenshot that zooms out after each wrong guess. Six guesses.',
		source: 'Momentum API'
	},
	{
		id: 'chess',
		name: 'Chess Puzzle',
		category: 'daily',
		tagline: "Lichess's puzzle of the day",
		details: 'The official Lichess daily puzzle: find the winning line.',
		source: 'lichess.org'
	},
	{
		id: 'sudoku',
		name: 'Sudoku',
		category: 'daily',
		tagline: 'One sudoku per day, three difficulties',
		details: 'Generated from the date, so everyone gets the same grid.',
		source: 'Local'
	},
	{
		id: 'fiveletters',
		name: 'Five Letters',
		category: 'daily',
		tagline: 'Guess the five-letter word in six tries',
		details: 'Word guessing with per-letter hints. One word per day.',
		source: 'Local'
	},
	{
		id: 'higherlower',
		name: 'Higher or Lower',
		category: 'arcade',
		tagline: 'Which map has more completions?',
		details: 'Two maps side by side; pick the one with the higher stat. One miss ends the run.',
		source: 'Momentum API'
	},
	{
		id: 'tierguess',
		name: 'Tier Guess',
		category: 'arcade',
		tagline: 'Guess a map’s tier from its screenshots',
		details: 'Ten maps a round: 3 points for the exact tier, 1 for one off.',
		source: 'Momentum API'
	},
	{
		id: 'trivia',
		name: 'Trivia',
		category: 'arcade',
		tagline: 'Video game and general trivia',
		details: 'Ten multiple-choice questions, 15 seconds each.',
		source: 'opentdb.com / the-trivia-api.com'
	},
	{
		id: 'cards',
		name: 'High Card',
		category: 'arcade',
		tagline: 'Higher or lower with a deck of cards',
		details: 'Keep the streak going, or cash out.',
		source: 'deckofcardsapi.com'
	}
];

type Entry = { info: MinigameInfo; def: MinigameDef | null };

@PanelHandler()
class MinigamesHandler {
	readonly panels = {
		subtitle: $<Label>('#MinigamesSubtitle')!,
		browse: $<Panel>('#MinigamesBrowse')!,
		daily: $<Panel>('#MinigamesDaily')!,
		arcade: $<Panel>('#MinigamesArcade')!,
		detailTitle: $<Label>('#MinigamesDetailTitle')!,
		detailBlurb: $<Label>('#MinigamesDetailBlurb')!,
		detailStats: $<Label>('#MinigamesDetailStats')!,
		play: $<Button>('#MinigamesPlay')!,
		game: $<Panel>('#MinigamesGame')!,
		gameTitle: $<Label>('#MinigamesGameTitle')!,
		gameStatus: $<Label>('#MinigamesGameStatus')!,
		stage: $<Panel>('#MinigamesStage')!,
		share: $<Panel>('#MinigamesShare')!,
		shareText: $<TextEntry>('#MinigamesShareText')!
	};

	private readonly entries: Entry[] = [
		...BUILT.map((def) => ({ info: def as MinigameInfo, def })),
		...PLANNED.filter((p) => !BUILT.some((b) => b.id === p.id)).map((info) => ({ info, def: null }))
	];
	private built = false;
	private selected: Entry | null = null;
	private running: MinigameInstance | null = null;
	private runId = 0; // bumped when a game closes: its ctx.alive() turns false

	// Called from the page root's onload
	onLoad() {
		this.panels.subtitle.text = `Daily puzzles reset at 00:00 UTC · today is ${dailyLabel()}`;
		if (this.built) return;
		this.built = true;
		for (const e of this.entries) this.buildCard(e);
		this.panels.play.visible = false;
		// Keep the share text read-only but selectable (same trick as the settings export box)
		this.panels.shareText.SetPanelEvent('ontextentrychange', () => {
			const want = this.panels.shareText.GetAttributeString('data-text', '');
			if (this.panels.shareText.text !== want) this.panels.shareText.text = want;
		});
	}

	private buildCard(e: Entry) {
		const { info, def } = e;
		const parent = info.category === 'daily' ? this.panels.daily : this.panels.arcade;
		const card = $.CreatePanel('Button', parent, `Minigame_${info.id}`, { class: 'minigames__card' });
		card.SetPanelEvent('onactivate', () => this.select(e));
		card.SetPanelEvent('ondblclick', () => {
			this.select(e);
			this.playSelected();
		});

		const top = $.CreatePanel('Panel', card, '', { class: 'minigames__card-top' });
		$.CreatePanel('Label', top, '', { class: 'minigames__card-name', text: info.name });
		$.CreatePanel('Label', top, '', {
			class: `minigames__badge minigames__badge--${def ? 'playable' : 'planned'}`,
			text: def ? 'PLAY' : 'SOON'
		});
		$.CreatePanel('Label', card, '', { class: 'minigames__card-tagline', text: info.tagline });
		$.CreatePanel('Label', card, '', { class: 'minigames__card-source', text: info.source });
	}

	private select(e: Entry) {
		if (this.selected) $(`#Minigame_${this.selected.info.id}`)?.RemoveClass('minigames__card--selected');
		this.selected = e;
		$(`#Minigame_${e.info.id}`)?.AddClass('minigames__card--selected');

		this.panels.detailTitle.text = e.info.name;
		this.panels.detailBlurb.text = `${e.info.details}<br><br><font color="#8a93a0">Data: ${e.info.source}</font>`;
		const summary = e.def?.summary?.(new MinigameStore(e.info.id)) ?? '';
		this.panels.detailStats.text = e.def
			? summary || '<font color="#8a93a0">Not played yet.</font>'
			: '<font color="#d4a84a">Not built yet.</font>';
		this.panels.play.visible = !!e.def;
	}

	playSelected() {
		const def = this.selected?.def;
		if (!def) return;
		this.closeGame();

		const runId = ++this.runId;
		this.panels.gameTitle.text = def.name;
		this.panels.gameStatus.text = '';
		this.showShare('');
		this.panels.browse.AddClass('minigames__view--hidden');
		this.panels.game.RemoveClass('minigames__view--hidden');

		try {
			this.running = def.create({
				stage: this.panels.stage,
				store: new MinigameStore(def.id),
				setStatus: (text) => {
					if (runId === this.runId) this.panels.gameStatus.text = text;
				},
				share: (text) => {
					if (runId === this.runId) this.showShare(text);
				},
				alive: () => runId === this.runId && this.panels.stage.IsValid()
			});
		} catch (e) {
			$.Msg(`[Minigames] ${def.id} failed to start: ${String(e)}`);
			this.panels.gameStatus.text = 'This game failed to start (see the console).';
		}
	}

	closeGame() {
		if (this.running) {
			try {
				this.running.unmount();
			} catch (e) {
				$.Msg(`[Minigames] unmount failed: ${String(e)}`);
			}
			this.running = null;
		}
		this.runId++;
		this.panels.stage.RemoveAndDeleteChildren();
		this.showShare('');
		this.panels.game.AddClass('minigames__view--hidden');
		this.panels.browse.RemoveClass('minigames__view--hidden');
		if (this.selected) this.select(this.selected); // refresh the saved stats line
	}

	selectShare() {
		this.panels.shareText.SetFocus();
		this.panels.shareText.SelectAll();
	}

	private showShare(text: string) {
		this.panels.share.SetHasClass('minigames__view--hidden', !text);
		this.panels.shareText.SetAttributeString('data-text', text);
		this.panels.shareText.text = text;
	}
}
