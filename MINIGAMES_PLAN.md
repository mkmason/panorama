# Minigames page: plan

Main-menu page next to Stats (`layout/pages/minigames/minigames.xml`, `scripts/pages/minigames/minigames.ts`,
`styles/pages/minigames.scss`, icon `images/minigames.svg`). It's reachable from the top nav and the CS:S menu.
Right now it is a scaffold: cards for every planned game plus a details panel, and each game will mount into
`#MinigamesStage`.

## Constraints (from Panorama)
- **JSON** comes from `$.AsyncWebRequest`.
  - The host must be in `domain_whitelist.kv3`, which is read at startup only, so changes need a full restart.
  - The response text has a trailing NUL byte, so parse it with `parseLeadingJson`.
  - Only GET with query strings is confirmed to work.
- **Images** load through `Image.SetImage(url)`.
  - This isn't whitelist-gated.
  - Only **JPEG and PNG** decode (no SVG, GIF, WebP or AVIF from a URL).
- **Daily puzzles** need no server. Seed them from the UTC date (`dailySeed()` + `seededRandom()`, already in
  `minigames.ts`), so everyone gets the same puzzle.
- **Progress** (streaks, best times, today's result) goes in `$.persistentStorage` under `minigames.<id>.*`.
- **Sharing** works by putting a result string (for example an emoji grid) in a read-only `TextEntry` with
  `SelectAll()`, the same way the settings import/export popup does it. There is no clipboard API.
- **Input** comes from Buttons, TextEntry and mouse clicks on panels. Typing a word works through a TextEntry plus
  `ontextentrysubmit`, or an on-screen keyboard made of Buttons (more reliable).

## External sources (checked 2026-12-02)

| Source | Endpoint | Auth | Result | Use |
|---|---|---|---|---|
| **Momentum API** (already whitelisted) | `api.momentum-mod.org/v1/maps?take=…&skip=…` | none | 200 JSON, 1271 maps, screenshot JPGs on `cdn.momentum-mod.org` | Map Guess, Higher or Lower, Tier Guess |
| **Lichess daily puzzle** | `lichess.org/api/puzzle/daily` | none | 200 JSON: game PGN, `initialPly`, solution in UCI moves | Chess Puzzle (official API) |
| Lichess puzzle by id / next | `lichess.org/api/puzzle/{id}`, `/api/puzzle/next` | none (next: optional) | JSON | Endless chess puzzles |
| **Dosuku sudoku** | `sudoku-api.vercel.app/api/dosuku` | none | 200 JSON: board, solution, difficulty | Random (not daily) sudoku; local generation is better for a daily |
| **Open Trivia DB** | `opentdb.com/api.php?amount=10&category=15&type=multiple` | none | 200 JSON (HTML-entity encoded; use `&encode=url3986`) | Trivia (category 15 = video games) |
| **The Trivia API** | `the-trivia-api.com/v2/questions?limit=10` | none | 200 JSON | Trivia (alternative / fallback) |
| **Free Dictionary** | `api.dictionaryapi.dev/api/v2/entries/en/{word}` | none | 200 JSON, or 404 for unknown words | Validate Five Letters guesses |
| Random word | `random-word-api.herokuapp.com/word?length=5` | none | 200 JSON | Not needed (the daily word is local) |
| **Deck of Cards** | `deckofcardsapi.com/api/deck/new/draw/?count=1` | none | 200 JSON, PNG card faces | High Card |
| Flags | `flagcdn.com/w320/{cc}.png` | none | 200 PNG | A possible flag quiz (no JSON needed) |
| ~~Chess.com puzzle~~ | `api.chess.com/pub/puzzle` | – | 403 (Cloudflare challenge) | Not usable |
| ~~REST Countries v3.1~~ | – | – | deprecated | Not usable |

Avoid scraping other games' daily answers (for example a newspaper's word-game solution endpoints). Make our own
dailies from a seed.

Whitelist additions needed when the games are built: `lichess.org`, `opentdb.com`, `the-trivia-api.com`,
`api.dictionaryapi.dev`, `sudoku-api.vercel.app`, `deckofcardsapi.com`. Images from `cdn.momentum-mod.org`,
`deckofcardsapi.com` and `flagcdn.com` don't need whitelisting.

## Games

### Daily (same for everyone each UTC day; one attempt; streak saved)
1. **Map Guess** (Momentum API): one of the day's maps is shown as a tight crop of a screenshot, made with an Image
   inside a clipping panel and scaled up. Each wrong guess zooms out a step, with 6 guesses. The guess box
   autocompletes from the cached map list. Share line: 🟥🟥🟩.
2. **Chess Puzzle** (Lichess daily): replay the PGN to `initialPly` to get the position, then the player clicks
   squares to play the solution moves (UCI). Needs a SAN replayer (or a minimal move generator) and an 8×8 board
   of Buttons with piece images. Lichess's piece-set SVGs won't decode, so ship PNG pieces or use Unicode glyphs in
   Labels. This is the biggest build.
3. **Sudoku** (local): seeded generator (fill a solved grid by backtracking, then remove cells while the solution
   stays unique), with easy, medium and hard. Number-pad Buttons, notes mode and a timer.
4. **Five Letters** (local): word guessing with per-letter hints (right spot / in word / not in word). The answer
   comes from a bundled list of answers picked by the seed. Guesses are checked against a bundled list, with
   dictionaryapi.dev as a fallback.

### Arcade (any time; best score saved)
5. **Higher or Lower** (Momentum API): two maps; which has more completions, or the longer WR or tier?
   Endless, ends on the first miss.
6. **Tier Guess** (Momentum API): show screenshots and guess the tier (1–10). Ten maps a round, with points for an
   exact guess and partial points for one off.
7. **Trivia** (Open Trivia DB / The Trivia API): rounds of 10 multiple-choice questions with a 15 s timer each.
8. **Reaction Test** (local): "click when it turns green", plus a target-clicking mode (targets appear at random
   positions on the stage). Saves average and best times.
9. **High Card** (Deck of Cards API, or a local deck): higher or lower for the next card.
10. **Minesweeper** (local): three sizes; right-click flags (`oncontextmenu`); best times saved.

Later ideas:
- Flag quiz (flagcdn PNGs).
- "Guess the WR holder".
- A typing test.
- Endless Lichess puzzles by rating.

## Framework (shared by every game)
- **Page flow:** browse view (cards, details, Play button) → game view (full width: Back, title, status line,
  stage). Back unmounts the game.
- **Game module** (`scripts/pages/minigames/games/<id>.ts`) exports a `MinigameDef`: `id` plus
  `create(ctx) → { unmount() }`. Games build their panels under `ctx.stage` and stop every `$.Schedule` loop once
  `ctx.alive()` is false.
- **`ctx`** (`framework.ts`):
  - `stage`: the panel to build into.
  - `setStatus(text)`: the status line in the game header.
  - `store`: per-game JSON in `$.persistentStorage` (`minigames.<id>`), with `get(key, fallback)` / `set(key, value)`.
  - `share(text)`: a read-only, pre-selected TextEntry so the player can copy a result.
  - `alive()`: false once the game is unmounted.
- **Daily helpers:**
  - `dailySeed()`: YYYYMMDD in UTC.
  - `seededRandom(seed)`: mulberry32.
  - `msUntilNextDaily()`, `formatDuration(ms)`.
  - `recordDaily(store, won)`: today's result plus the streak. The streak continues only if yesterday was played.
- **Cards:** a game with a module shows PLAY, others SOON. The details panel shows the game's saved summary line.

## Games in detail
Storage keys live inside each game's own `minigames.<id>` object.

### Reaction Test (arcade, local), step 2
- **Reflex mode:**
  - The pad turns red ("wait"), then green after a random 1.5–4.5 s.
  - Click on green; the time counts from the frame it turned green. Clicking early is a false start.
  - 5 tries per round; the score is the average.
- **Targets mode:**
  - 20 targets appear one at a time at random spots. Each lives 1.2 s.
  - Score = hits and the average time to hit.
- **Accuracy:** times are only as precise as Date.now() and include about one frame of display lag. Say so in the
  UI.
- **Store:** `bestReflexAvg`, `bestTargets` ({hits, avg}), `rounds`.

### Minesweeper (arcade, local), step 2
- **Sizes:** Beginner 9×9 with 10 mines, Intermediate 16×16 with 40, Expert 30×16 with 99. Cell size is fitted to
  the stage.
- **Rules:**
  - The first click is always safe: mines are placed after it, away from that cell and its neighbours.
  - Left click reveals a cell; an empty cell flood-fills.
  - Right click (`oncontextmenu`) toggles a flag.
  - Clicking a number whose flags are all placed reveals its neighbours ("chord").
- **HUD:** mines left, timer, restart, size buttons.
- **Store:** `best.<size>` (ms), `wins.<size>`, `played.<size>`.

### Map Guess (daily, Momentum API), step 3
- **Data:** the full map list (paged `/v1/maps?take=100&skip=…`), cached for the session.
  - Today's map: maps with images sorted by id, then a seeded pick. The image is picked by the same seed.
- **View:** a 640×360 clip panel holds the screenshot scaled ×6 / 4 / 3 / 2 / 1.5 / 1, stepping down after each
  wrong guess, centred on a seeded focus point.
- **Guessing:** a TextEntry with up to 6 suggestion Buttons (prefix and substring matches); 6 guesses.
- **End:** reveal the full image, name and tier; share line "Momentum Map Guess 2026-12-02 🟥🟥🟩 3/6"; a countdown
  to the next map.
- **Store:** `daily` ({date, guesses, solved}) to resume or lock today, plus `streak`, `bestStreak`, `played`,
  `wins`, `dist[1..6]`.
- **Practice button:** a random map, not counted. A row of gamemode buttons limits it to maps with a leaderboard in that mode (API `gamemode` filter); the choice is saved.

### Higher or Lower (arcade, Momentum API), step 3
- **Play:** the left map shows its value; the right one asks higher or lower.
  - Stats: unique completions or tier.
  - Correct = shift left and draw a new map. One miss ends the run.
- **Store:** `best`, `runs`.

### Tier Guess (arcade, Momentum API), step 3
- **Play:** 10 maps per round showing screenshots (cycle through them), with the name hidden or shown (toggle).
  Buttons 1–10.
- **Scoring:** exact = 3, ±1 = 1. Maps without a tier are skipped.
- **Store:** `best`, `rounds`.

### Five Letters (daily, local word lists), step 4
- **Word lists:** `scripts/pages/minigames/data/words.ts` holds 677 hand-written common answer words (not another
  game's list). There's no bundled allowed-guess list yet; a public-domain list (for example ENABLE) could be added.
- **Daily answer:** a fixed seeded shuffle of the answers, one per UTC day in order (no repeats for ~22 months).
- **Play:**
  - 6 rows × 5 tiles; an on-screen keyboard of Buttons plus a TextEntry (Enter submits).
  - Per-letter feedback (right spot / in word / absent), with duplicate letters handled correctly.
  - Keyboard keys are coloured.
- **Guess check:** answers list, else dictionaryapi.dev (whitelisted); if the dictionary can't be reached, any
  five letters are accepted.
- **Store:** `daily`, `streak`, `bestStreak`, `dist`. **Share:** an emoji grid.

### Sudoku (daily, local), step 4
- **Generator:** seeded. Fill a solved grid by randomised backtracking, then remove cells while a solver confirms
  the solution is still unique.
- **Daily:** easy / medium / hard (40 / 32 / 26 givens), each with seed = dailySeed × 10 + difficulty.
- **Play:** a grid of Buttons; number pad, erase, notes, undo; conflicts highlighted; timer (+30 s per hint).
- **Store:** `daily.<diff>` ({date, cells, notes, ms, solved}) to resume, plus `best.<diff>` and `streak`.
- If generation is slow, split it across `$.Schedule` steps.

### Trivia (arcade, Open Trivia DB / The Trivia API), step 5
- **Whitelist:** `opentdb.com`, `the-trivia-api.com`.
- **Data:** `opentdb.com/api.php?amount=10&type=multiple&encode=url3986[&category=15]`, with a session token
  (`api_token.php?command=request`) to avoid repeats. Fall back to The Trivia API.
- **Play:** 10 questions, a 15 s timer each, 4 shuffled answers. Show the correct answer after each. Score =
  correct + a time bonus.
- **Store:** `best.<category>`, `answered`, `correct`.

### High Card (arcade), step 5
- **Data:** a local 52-card deck. Faces are PNGs from `deckofcardsapi.com/static/img/<code>.png` (images, so no
  whitelist needed), with a text fallback (rank + suit).
- **Play:** guess whether the next card is higher or lower (ties lose). The streak multiplies the score; cash out
  any time.
- **Store:** `best`, `runs`.

### Chess Puzzle (daily, Lichess), step 6
- **Whitelist:** `lichess.org`.
- **Data:** `/api/puzzle/daily` returns `game.pgn` (SAN), `puzzle.initialPly` and `puzzle.solution` (UCI,
  alternating player and opponent).
- **Chess module:** board state, SAN → move (disambiguation, castling, promotion, en passant) and a "leaves king in
  check" test.
- **Play:**
  - Replay to `initialPly + 1` and highlight the last move.
  - The player clicks from-square, then to-square. Wrong = fail; right = the opponent's reply plays automatically.
  - Orientation = the side to move.
- **Pieces:** Unicode glyphs (♔♕♖♗♘♙) in Labels first; PNG pieces later.
- **Store:** `daily`, `streak`. **Later:** endless mode via `/api/puzzle/next`.

## Steps
1. ✅ Page scaffold + plan.
2. ✅ Framework + **Reaction Test** + **Minesweeper** (local only). Test in-game before going on; input, timing and
   layout quirks show up here.
3. ✅ Shared map-list cache + **Map Guess**, **Higher or Lower**, **Tier Guess**.
4. ✅ Word lists + **Five Letters**; seeded generator + **Sudoku**.
5. ✅ Whitelist (needs a restart) + **Trivia**, **High Card**.
6. ✅ Chess module + **Chess Puzzle**.
