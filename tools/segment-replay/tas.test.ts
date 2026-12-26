import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { exportTake, SegmentRecorder, ZONE_END, ZONE_NONE } from '../../scripts/common/segment-recording';
import { SegmentTas } from '../../scripts/common/segment-tas';
import { cutTake, Timeline } from '../../scripts/common/segment-timeline';

const TICK = 0.01;
const GRAVITY = 800;

/**
 * A made-up game that does what was seen in the real one: ticks at multiples of the interval, console commands a frame
 * later, commands to the server only in a tick, noclip where the player doesn't fit.
 */
class Game {
	clock = 50;
	real = 1000;
	scale = 1;
	ticks = 0;
	pos = [0, 0, 1000];
	vel = [250, 0, 300];
	ang = [0, 0];
	noclip = false;
	ducked = false;
	/** Where nothing fits, along x */
	solid: [number, number] | null = null;
	end = Number.POSITIVE_INFINITY;
	cvars: Record<string, string> = { sv_cheats: '0' };
	private aliases: Record<string, string> = {};
	private queue: string[] = [];
	private server: string[] = [];

	time = 0;
	private running = true;
	rec = new SegmentRecorder();
	tas: SegmentTas;

	constructor(private fps: number) {
		this.rec.start();
		this.tas = new SegmentTas(
			{
				command: (text) => this.type(text),
				cvar: (name) => this.cvars[name],
				clock: () => this.clock,
				real: () => this.real,
				tick: () => TICK,
				pos: () => this.pos.map((v) => Number(v.toFixed(2))),
				noclip: () => this.noclip,
				watching: () => false
			},
			{
				recorder: this.rec,
				time: () => this.time,
				hold: (time) => {
					this.running = false;
					this.time = time;
				},
				release: () => (this.running = true)
			}
		);
		this.frames(3);
	}

	type(text: string) {
		this.queue.push(...(text.match(/(?:"[^"]*"|[^;"])+/g) ?? []).map((c) => c.trim()));
	}

	private run(command: string) {
		const [name, ...args] = (command.match(/"[^"]*"|\S+/g) ?? []).map((a) => a.replace(/"/g, ''));
		if (name === 'alias') this.aliases[args[0]] = args[1];
		else if (this.aliases[name]) this.run(this.aliases[name]);
		else if (name === 'setinfo') this.cvars[args[0]] = args[1];
		else if (name === 'incrementvar')
			this.cvars[args[0]] = `${Number(this.cvars[args[0]]) + Number(args[3])}.000000`;
		else if (name === 'sv_cheats') this.cvars.sv_cheats = args[0];
		else if (name === 'host_timescale') this.scale = Number(args[0]) || 1;
		else this.server.push(command);
	}

	private serve(command: string) {
		const [name, ...args] = (command.match(/"[^"]*"|\S+/g) ?? []).map((a) => a.replace(/"/g, ''));
		assert.equal(this.cvars.sv_cheats === '1' || name.endsWith('duck'), true, `${command} without cheats`);
		if (name === 'setpos_exact') {
			this.pos = args.map(Number);
			if (this.solid && this.pos[0] > this.solid[0] && this.pos[0] < this.solid[1]) this.noclip = true;
		} else if (name === 'setang_exact') this.ang = args.slice(0, 2).map(Number);
		else if (name === 'ent_fire') this.vel = args[2].split(' ').map(Number);
		else if (name === 'noclip') this.noclip = !this.noclip;
		else if (name === '+duck') this.ducked = true;
		else if (name === '-duck') this.ducked = false;
		else assert.fail(`unknown command ${command}`);
		assert.ok([...this.pos, ...this.vel, ...this.ang].every(Number.isFinite), command);
	}

	frames(count: number) {
		for (let i = 0; i < count; i++) {
			this.real += 1 / this.fps;
			for (const c of this.queue.splice(0)) this.run(c);
			const before = Math.floor(this.clock / TICK + 1e-6);
			const passed = this.scale / this.fps;
			this.clock += passed;
			if (this.running) this.time += passed;
			for (let t = before; t < Math.floor(this.clock / TICK + 1e-6); t++) this.tickOnce();
			this.tas.update();
			if (this.tas.replaying) this.rec.pause();
			else
				this.rec.sample(this.clock, TICK, {
					pos: this.pos.map((v) => Number(v.toFixed(2))),
					vel: this.vel,
					pitch: this.ang[0],
					yaw: this.ang[1],
					ground: false,
					ducked: this.ducked,
					buttons: 0,
					zone: this.pos[0] >= this.end ? ZONE_END : ZONE_NONE
				});
		}
	}

	private tickOnce() {
		this.ticks++;
		for (const c of this.server.splice(0)) this.serve(c);
		this.vel = [this.vel[0], this.vel[1], this.vel[2] - GRAVITY * TICK];
		this.pos = this.pos.map((v, i) => v + this.vel[i] * TICK);
	}

	seconds(s: number) {
		this.frames(Math.round(s * this.fps));
	}

	press(name: string) {
		this.type(`pano_tas_${name}`);
		this.seconds(0.6);
	}

	/** The recording is one flight: no jumps in place, time going forward */
	check(): Timeline {
		const line = new Timeline(this.rec.current()!);
		const rows = exportTake(this.rec.current()!, { id: '', map: '', gamemode: 1, finished: false })
			.chunks.join(';')
			.split(';')
			.map((r) => r.split(',').map(Number));
		for (let i = 1; i < rows.length; i++) {
			const passed = rows[i][0] - rows[i - 1][0];
			assert.ok(passed >= 0, `time goes back at ${i}`);
			const moved = Math.hypot(...[1, 2, 3].map((k) => rows[i][k] - rows[i - 1][k]));
			const most = Math.hypot(...rows[i].slice(4, 7)) * (passed + TICK * 2.1) + 0.1;
			assert.ok(moved <= most, `moved ${moved} in ${passed} at ${i}`);
		}
		return line;
	}
}

for (const fps of [60, 144, 500])
	describe(`TAS mode at ${fps} fps`, () => {
		const flying = () => {
			const game = new Game(fps);
			game.press('toggle');
			game.seconds(2);
			assert.equal(game.cvars.sv_cheats, '1');
			return game;
		};

		it('stands still, and steps one tick at a time', () => {
			const game = flying();
			game.press('pause');
			const { ticks } = game;
			game.seconds(3);
			assert.equal(game.ticks, ticks);
			for (let i = 1; i <= 20; i++) {
				game.press('step');
				assert.equal(game.ticks, ticks + i);
			}
			game.check();
		});

		it('goes back a tick at a time to exactly what was recorded', () => {
			const game = flying();
			game.press('pause');
			const line = new Timeline(game.rec.current()!);
			let { time } = line.at(line.end);
			for (let i = 0; i < 6; i++) {
				game.press('back');
				const now = line.before(time, TICK);
				assert.ok(now.time < time);
				time = now.time;
				assert.ok(
					Math.hypot(...now.pos.map((v, k) => v - game.pos[k])) < Math.hypot(...now.vel) * TICK * 1.1 + 0.02
				);
				assert.ok(Math.abs(game.time - time) < 0.04, `${game.time} ${time}`);
			}
		});

		it("doesn't undo the player's aim after going back", () => {
			const game = flying();
			game.press('pause');
			game.press('back');
			game.ang = [12, 34];
			game.press('step');
			game.press('step');
			assert.deepEqual(game.ang, [12, 34]);
		});

		it('rewinds, plays forward and goes on from there', () => {
			const game = flying();
			const { end } = new Timeline(game.rec.current()!);
			const from = game.time;
			game.type('+pano_tas_rewind 17');
			game.seconds(0.9);
			game.type('-pano_tas_rewind 17');
			game.seconds(0.6);
			assert.ok(Math.abs(from - game.time - 0.9) < 0.1, `${from - game.time}`);
			const back = game.time;
			game.type('+pano_tas_forward');
			game.seconds(0.4);
			game.type('-pano_tas_forward');
			game.seconds(0.6);
			assert.ok(Math.abs(game.time - back - 0.4) < 0.1);
			assert.equal(new Timeline(game.rec.current()!).end >= end, true, 'nothing lost yet');
			const held = game.time;
			game.press('pause');
			assert.equal(game.tas.replaying, false);
			assert.ok(game.time > held + 0.5);
			assert.ok(Math.abs(game.check().end - game.time) < 0.05);
		});

		it('plays on by itself after rewinding if set to', () => {
			const game = flying();
			game.tas.autoResume = true;
			const rewind = (after: number) => {
				game.type('+pano_tas_rewind');
				game.seconds(0.6);
				game.type('-pano_tas_rewind');
				game.seconds(after);
			};
			const from = game.time;
			rewind(0.6);
			assert.equal(game.tas.replaying, false);
			assert.equal(game.scale, 1);
			assert.ok(game.time < from);
			game.check();

			// Back still stays paused, and so does pressing pause right after letting go
			game.press('back');
			assert.equal(game.tas.replaying, true);
			rewind(2.5 / fps);
			game.press('pause');
			assert.equal(game.tas.replaying, true);
			// Both keys at once isn't letting go
			game.type('+pano_tas_forward; +pano_tas_rewind');
			game.seconds(0.6);
			assert.equal(game.tas.replaying, true);
		});

		it('turns off noclip that a tight place turned on', () => {
			const game = flying();
			game.solid = [game.pos[0] - 80, game.pos[0] - 40];
			game.type('+pano_tas_rewind');
			game.seconds(0.8);
			game.type('-pano_tas_rewind');
			game.seconds(0.8);
			game.press('pause');
			assert.equal(game.noclip, false);
		});

		it('keeps a finished run unless something before its end is changed', () => {
			const game = flying();
			game.end = game.pos[0] + 50;
			game.seconds(1);
			const { finished } = game.rec;
			assert.ok(finished);
			const rewind = (s: number, way: string) => {
				game.type(`+pano_tas_${way}`);
				game.seconds(s);
				game.type(`-pano_tas_${way}`);
				game.seconds(0.6);
			};
			rewind(0.3, 'rewind');
			rewind(0.8, 'forward');
			game.press('pause');
			assert.equal(game.rec.finished, finished);
			rewind(0.5, 'rewind');
			game.press('step');
			assert.equal(game.rec.finished, null);
			game.press('pause');
			game.seconds(1);
			assert.ok(game.rec.finished);
			game.check();
		});

		it('leaves the game as it was', () => {
			const game = flying();
			game.press('slower');
			assert.ok(game.scale < 1);
			game.press('pause');
			game.press('back');
			game.press('toggle');
			assert.equal(game.scale, 1);
			assert.equal(game.cvars.sv_cheats, '0');
			assert.equal(game.tas.status(), null);
		});

		it('works with savestates in between', () => {
			const game = flying();
			game.rec.mark();
			game.seconds(0.2);
			game.rec.mark();
			game.seconds(0.2);
			game.type('+pano_tas_rewind');
			game.seconds(0.7);
			game.type('-pano_tas_rewind');
			game.seconds(0.6);
			game.press('pause');
			game.check();
		});
	});

describe('cutting a recording', () => {
	it('keeps what is before the time, across savestates', () => {
		const game = new Game(500);
		game.seconds(1);
		game.rec.mark();
		game.seconds(1);
		const take = game.rec.current()!;
		for (const time of [0.3, 0.9, 1.1, 1.7]) {
			const line = new Timeline(cutTake(take, time));
			assert.ok(Math.abs(line.end - time) < 0.011, `${line.end} ${time}`);
			assert.equal(cutTake(take, time).time, time);
		}
		assert.equal(new Timeline(take).at(0.5).time, 0.5);
	});
});
