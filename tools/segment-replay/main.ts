/**
 * Makes replays of runs stitched together with savestates, for watching in the game. Runs beside Momentum: the
 * tab menu saves the recording to cfg/hud/segrec_export.kv3, this writes a replay and answers in
 * cfg/hud/segrec_status.kv3, and the game plays it. A finished run goes to the map's saved replays (momtv/local/<map>), its
 * name without a style, as only written ones have now; one with a part missing goes to momtv/pano_segments.
 *
 *   npm run segment-replay              (wait for recordings; Ctrl+C ends it)
 *   npm run segment-replay -- --once    (only one that is there already)
 *   npm run segment-replay -- --with-game   (ends when the game does: what with-game.cmd starts, see there)
 *
 * It builds on a real replay of the map, or, where there is none that can be used, on a plain one of another map.
 *
 * The game's folder: MOMENTUM_DIR, else the one this is in (momentum/custom/<any>/panorama/tools/segment-replay).
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { readMtv } from './mtv';
import { layoutOf, layoutOfRun, mtvHead, readSegments, segmentReplay, type SegmentRun } from './segment-run';

const GAME = process.env.MOMENTUM_DIR ?? path.resolve(import.meta.dirname, '../../../../..');
const HUD = path.join(GAME, 'cfg/hud'),
	EXPORT = path.join(HUD, 'segrec_export.kv3'),
	STATUS = path.join(HUD, 'segrec_status.kv3');
const OUT = 'momtv/pano_segments',
	TRIES = 12,
	BASES = 150,
	BIGGEST = 20e6,
	STEAM = 0x0110000100000000n;
const KV3 =
	'<!-- kv3 encoding:text:version{e21c7f3c-8a33-41c5-9977-a76d3a32aa0d} format:generic:version{7412167c-06e9-4698-aff2-e63eb59037e7} -->';

function answer(id: string, ok: boolean, more: { file?: string; path?: string; message?: string }) {
	const all = { id, ok: ok ? 'yes' : 'no', ...more },
		tmp = `${STATUS}.tmp`;
	// (never half a file for the game to read)
	fs.writeFileSync(
		tmp,
		`${KV3}\n{\n${Object.entries(all)
			.map(([k, v]) => `\t${k} = "${v.replace(/["\\\n]/g, ' ')}"`)
			.join('\n')}\n}\n`
	);
	fs.renameSync(tmp, STATUS);
}

function headOf(file: string) {
	const b = new Uint8Array(200),
		f = fs.openSync(file, 'r');
	try {
		fs.readSync(f, b, 0, 200, 0);
	} finally {
		fs.closeSync(f);
	}
	return mtvHead(b);
}
const mtvs = (dir: string) =>
	fs.existsSync(dir)
		? fs
				.readdirSync(dir)
				.filter((x) => x.endsWith('.mtv'))
				.map((x) => path.join(dir, x))
		: [];

/** The checksum of the map as it is installed. */
function checksum(map: string): string | undefined {
	const bsp = path.join(GAME, 'maps', `${map}.bsp`);
	return fs.existsSync(bsp)
		? crypto.createHash('sha1').update(fs.readFileSync(bsp)).digest('hex').toUpperCase()
		: undefined;
}

/**
 * Real main-track replays of the run's gamemode, the best first. `here`: of the map as it is installed, one's own, then those of
 * about the run's length. `bases`: of other maps, one's own and new, of about the run's length.
 */
function templates(seg: SegmentRun, ticks: number, sha: string | undefined) {
	const dirs = (x: string) =>
		fs.existsSync(path.join(GAME, x))
			? fs.readdirSync(path.join(GAME, x)).flatMap((d) => mtvs(path.join(GAME, x, d)))
			: [];
	const all = [...dirs('momtv/local'), ...dirs('momtv/online')].flatMap((file) => {
		const h = headOf(file),
			own = /^(\d+)-/.exec(path.basename(file))?.[1];
		if (!h || h.gamemode !== seg.gamemode || h.track[0] !== 0) return [];
		const { size, mtimeMs } = fs.statSync(file);
		if (size > BIGGEST) return [];
		// (a name without a style is one that was written, not recorded)
		const written = own !== undefined && !/-main-[a-z]\w*-[\d.]+\.mtv$/.test(file);
		const rank = (written ? 2 : own ? 0 : 1) * 1e9 + Math.abs(h.ticks - ticks);
		return [{ file, h, written, own: own !== undefined, rank, mtimeMs }];
	});
	const best = (x: typeof all) => x.sort((a, b) => a.rank - b.rank).map(({ file }) => file);
	const others = all
		.filter((x) => x.h.map !== seg.map && !x.written)
		.sort((a, b) => Number(b.own) - Number(a.own) || b.mtimeMs - a.mtimeMs)
		.slice(0, BASES);
	return { here: best(all.filter((x) => x.h.map === seg.map && (!sha || x.h.sha === sha))), bases: best(others) };
}

/** What to build on, in turn; `base` where it is of another map. (Those are only read when it comes to them.) */
function* choices(seg: SegmentRun, here: string[], bases: string[], sha: string | undefined) {
	for (const file of here.slice(0, TRIES)) yield { file, base: undefined };
	if (!sha) return;
	const base = { map: seg.map, sha },
		want = layoutOfRun(seg),
		plain: string[] = [];
	// (those with the run's stages and checkpoints, then those with none: these show no splits)
	for (const file of bases) {
		let layout: string;
		try {
			layout = layoutOf(readMtv(new Uint8Array(fs.readFileSync(file))));
		} catch {
			continue;
		}
		if (layout === want) yield { file, base };
		else if (!layout) plain.push(file);
	}
	if (want) console.log(`  no other map's replay with its checkpoints (${want}) could be used`);
	for (const file of plain) yield { file, base };
}

/** The player's own account, from the names of their replays. */
function account(): bigint | undefined {
	const local = path.join(GAME, 'momtv/local'),
		count = new Map<string, number>();
	for (const map of fs.existsSync(local) ? fs.readdirSync(local) : [])
		for (const f of mtvs(path.join(local, map))) {
			const id = /^(\d+)-/.exec(path.basename(f))?.[1];
			if (id) count.set(id, (count.get(id) ?? 0) + 1);
		}
	const id = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
	return id ? STEAM + BigInt(id) : undefined;
}

function make(text: string): boolean {
	let id = /(?:^|\s)id\s*=\s*"?(\d+)/.exec(text)?.[1] ?? '';
	try {
		const seg = readSegments(text),
			took = seg.samples.at(-1)!.time - seg.samples[0]!.time;
		id = seg.id;
		console.log(
			`${seg.map}: ${seg.samples.length} samples, ${took.toFixed(2)} s${seg.finished ? '' : ', not finished'}${seg.partial ? ', its start not recorded' : ''}`
		);
		const dt = 0.01,
			sha = checksum(seg.map),
			{ here, bases } = templates(seg, took / dt, sha),
			steam = account(),
			why: string[] = [];
		if (!steam) throw new Error('No replay of your own found, so your Steam ID is not known');
		let tried = 0;
		for (const { file, base } of choices(seg, here, bases, sha)) {
			tried++;
			try {
				const now = Date.now(),
					made = segmentReplay(new Uint8Array(fs.readFileSync(file)), seg, now, steam, base);
				const whole = seg.finished && !seg.partial,
					stamp = Math.floor(now / 1000),
					time = made.time.toFixed(3);
				const rel = whole
						? `momtv/local/${seg.map}/${steam - STEAM}-${seg.map}-${stamp}-main-${time}.mtv`
						: `${OUT}/${seg.map}-segmented-${stamp}-${time}.mtv`,
					full = path.join(GAME, rel);
				fs.mkdirSync(path.dirname(full), { recursive: true });
				fs.writeFileSync(full, made.file, { flag: 'wx' });
				console.log(`  built on ${path.basename(file)}${base ? ' (of another map)' : ''}\n  wrote ${rel}`);
				answer(id, true, { file: rel, path: full.replaceAll('\\', '/') });
				return true;
			} catch (e) {
				why.push((e as Error).message);
				if (!base) console.log(`  ${path.basename(file)} can't be used: ${(e as Error).message}`);
			}
		}
		if (!tried)
			throw new Error(
				sha
					? 'No main track replay of this gamemode to build on. Finish any map once first.'
					: `${seg.map}.bsp is not in the maps folder`
			);
		throw new Error(`None of ${why.length} replays could be built on: ${why[0]}`);
	} catch (e) {
		console.error(`  ${(e as Error).message}`);
		answer(id, false, { message: (e as Error).message });
		return false;
	}
}

/** Takes the recording once the game has written all of it. */
function take(): boolean {
	if (!fs.existsSync(EXPORT)) return false;
	let text: string;
	try {
		text = fs.readFileSync(EXPORT, 'utf8');
	} catch {
		return false;
	}
	if (!/\}\s*$/.test(text)) return false;
	const made = make(text);
	// (it is large, and cfg may go to the Steam Cloud. One that failed is kept to find out why, only the last)
	if (!made) {
		fs.mkdirSync(path.join(GAME, OUT), { recursive: true });
		fs.writeFileSync(path.join(GAME, OUT, 'last-failed.kv3'), text);
	}
	fs.rmSync(EXPORT, { force: true });
	return true;
}

if (!fs.existsSync(HUD)) {
	console.error(`No game here: ${HUD} is not there. Set MOMENTUM_DIR to the momentum folder.`);
	process.exitCode = 1;
} else if (process.argv.includes('--once')) {
	if (!take()) console.log('no recording there');
} else {
	// (two of them would take the same recording: the pipe is there as long as the first one runs)
	const only = net.createServer();
	only.on('error', () => {
		console.log('Already running');
		process.exit(0);
	});
	only.listen(process.platform === 'win32' ? '\\\\.\\pipe\\momentum-segment-replay' : 47653, () => {
		console.log(`Waiting for segment recordings in ${HUD} (Ctrl+C ends it)`);
		setInterval(take, 300);
		if (process.argv.includes('--with-game')) withGame();
	});
}

/** Ends this once the game has been there and is gone, or has not come in three minutes. */
function withGame() {
	const since = Date.now();
	let seen = false,
		gone = 0;
	const look = () =>
		execFile(
			'tasklist',
			['/FI', 'IMAGENAME eq momentum.exe', '/NH', '/FO', 'CSV'],
			{ windowsHide: true },
			(e, out) => {
				// (when it can't be told, it is as before)
				if (!e) {
					const there = /momentum\.exe/i.test(out);
					seen ||= there;
					gone = there ? 0 : gone + 1;
				}
				if ((seen && gone >= 2) || (!seen && Date.now() - since > 180e3)) {
					take();
					process.exit(0);
				}
				setTimeout(look, 3000);
			}
		);
	look();
}
