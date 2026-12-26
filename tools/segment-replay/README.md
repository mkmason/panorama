# Segment replays

Turns a run you stitched together with savestates into one continuous replay you can watch in the game, as if you had
done it in one go.

The game's UI can't write replay files itself, so a small helper program runs beside the game and does it. You can start
it together with the game through a Steam launch option (step 3).

## What you need

- **Windows**, for the launch option. Everything else is plain Node.js.
- **This repository as your custom UI**, in `momentum/custom/<any name>/panorama`. See
  [Basic Setup](../../README.md#basic-setup). The helper finds the game by its own place in that folder.
- **[Node.js](https://nodejs.org/en/download/) 20.11 or newer** (the LTS version is fine). npm comes with it.
- **At least one finished main track run of your own**, on any map, with its replay still in the game. The helper gets
  your Steam ID from it.

## Setup

### 1. Install Node.js

Get it from the link above and keep the default options. If Steam was open, **quit it completely and start it again**,
or it won't find Node.js.

### 2. Install the packages

Open a Command Prompt in the `panorama` folder (type `cmd` in the address bar of the folder's window and press Enter)
and run this once:

```bat
npm install
```

### 3. Start it with the game

In Steam: right-click the game > **Properties** > **General** > **Launch Options**, and enter the full path to
`with-game.cmd` in this folder, in quotes, followed by `%command%`:

```
"C:\Program Files (x86)\Steam\steamapps\common\Momentum Mod Playtest\momentum\custom\PanoramaDev\panorama\tools\segment-replay\with-game.cmd" %command%
```

Change the path to where yours is. Launch options you already have go after `%command%`.

The helper opens in a minimized window named "Segment replays" and closes by itself a few seconds after the game does.

**Without the launch option**, run this in the `panorama` folder while you play, and end it with Ctrl+C:

```bat
npm run segment-replay
```

## Making a replay

1. Bind the savestate keys, if you haven't:

    ```
    bind "mouse5" "mom_savestate_create"
    bind "mouse4" "+mom_savestate_load"
    ```

2. Play from the start zone. Make a savestate where you want to keep your progress, and load it to try again from there.
   Only the attempts you kept end up in the replay.
3. Open the tab menu and press **Watch segment replay**.

A finished run is also added to the map's **Saved Replays**. One that isn't finished, or whose start wasn't recorded,
only goes to `momentum/momtv/pano_segments`.

## TAS mode

Tools to build a run bit by bit: slow motion, pausing, single ticks, and rewinding. It works without the helper; that is
only needed to watch the result as a replay. The Segment Timer has to be on in the HUD customizer.

Bind the keys under **Settings > Input > TAS Tools**, or in the console:

```
bind "KP_INS" "pano_tas_toggle"
bind "KP_5" "pano_tas_pause"
bind "KP_END" "pano_tas_back"
bind "KP_PGDN" "pano_tas_step"
bind "KP_LEFTARROW" "+pano_tas_rewind"
bind "KP_RIGHTARROW" "+pano_tas_forward"
bind "KP_MINUS" "pano_tas_slower"
bind "KP_PLUS" "pano_tas_faster"
```

- **Toggle** turns on `sv_cheats` and ends your run, so it can never count. Turning it off puts everything back.
- **Pause** stops time. Aim and hold the keys you want, then **step** to play one tick with them, or pause again to go on.
- **Back** goes back one tick. **Rewind** goes back for as long as you hold it, faster after a while; **forward** plays
  what you rewound again. Then pause (or step) to play on from there, which replaces what came after it.
- To play on by itself as soon as you let go of rewind or forward, turn on **TAS: Resume After Rewinding** in the Segment
  Timer's settings in the HUD customizer. Back and step still leave time stopped.
- **Decrease** and **increase timescale** (`pano_tas_slower`, `pano_tas_faster`) go from 1x down to 0.05x, also for rewinding.
- Savestates work as usual, but only load one while time isn't stopped.

Rewinding puts back your position, speed, angles and ducking. It doesn't put back moving parts of the map, or what a
trigger did to you (gravity, filters).

## Good to know

- The replays are for watching only and can't be submitted.
- On maps without an online leaderboard the game works out your personal best from Saved Replays, so a segment replay
  can show up as your best time there. Deleting the replay should undo that.
- The helper builds on a real replay of the map if you have one (your own or a downloaded one), else on one of another
  map in the same gamemode. If none of those has the same checkpoints as your run, the replay shows no splits.
- Reloading the UI or changing the map clears the recording.

## When something doesn't work

| What you see                                        | What to do                                                                                                                                                            |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No **Watch segment replay** button in the tab menu  | Nothing is recorded yet: start again from the start zone. If that does not help, enter `cl_showpos 2` in the console, as the recording reads your position from there |
| "No answer from the replay helper. Is it running?"  | Look for the "Segment replays" window. If it isn't there, run `npm run segment-replay` by hand to see why                                                             |
| The game starts, but no helper window               | Node.js or the packages are missing (steps 1 and 2), or Steam wasn't restarted after installing Node.js                                                               |
| `npm` is not recognized                             | Install Node.js, then open a new Command Prompt                                                                                                                       |
| PowerShell says running scripts is disabled         | Use the Command Prompt instead                                                                                                                                        |
| "No game here"                                      | The repository isn't in `momentum/custom/<any name>/panorama`. Move it there, or set `MOMENTUM_DIR` to the game's `momentum` folder                                   |
| "No replay of your own found"                       | Finish the main track of any map once                                                                                                                                 |
| "No main track replay of this gamemode to build on" | Finish any map in that gamemode once                                                                                                                                  |
| "Already running"                                   | Another helper is running, which is fine: only one is needed                                                                                                          |

If a recording can't be made into a replay, it is kept as `momentum/momtv/pano_segments/last-failed.kv3` (only the last
one). The helper's window says why it failed.

## For developers

No packages are used at run time besides `tsx`, which runs the TypeScript files. Tests: `npm run segment-replay:test`.

| File             | What it does                                                            |
| ---------------- | ----------------------------------------------------------------------- |
| `main.ts`        | Waits for recordings, chooses the replay to build on, writes the result |
| `segment-run.ts` | Reads a recording and turns it into one state per tick                  |
| `mtv.ts`         | Reads and writes the game's `.mtv` replays                              |
| `lzma.ts`        | Unpacks and packs their contents                                        |
| `with-game.cmd`  | Starts the helper and the game, for Steam                               |

The in-game side is in `scripts/common/segment-*.ts` and `scripts/hud/segment-timer.ts`. How it all works is described
in [PANORAMA_NOTES.md](../../PANORAMA_NOTES.md), section 6n.
