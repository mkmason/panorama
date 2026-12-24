import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { exportTake, SegmentRecorder, ZONE_END } from '../../scripts/common/segment-recording';
import { SavestateSlots } from '../../scripts/common/segment-savestates';
import { readSegments } from './segment-run';

const TICK = 0.01;
const SPEED = 300;

/**
 * A made-up game: the player runs along x, `insert` says where it puts a new savestate (after the current one, or last).
 * The timer's side does what segment-timer.ts does with the events.
 */
class Game {
	x = 0;
	clock = 100;
	time = 0;
	saves: number[] = [];
	current = 0;
	slots = new SavestateSlots();
	rec = new SegmentRecorder();
	constructor(
		private insert: 'after' | 'last',
		/** Says the wrong current slot after a removal */
		private wrong = false
	) {
		this.rec.start();
		this.run(1);
	}
	private event(count = this.saves.length) {
		return this.slots.update(count, this.current, this.time === 0, () => ({
			time: this.time,
			jumps: 0,
			pos: [this.x, 0, 0],
			take: this.rec.mark()
		}));
	}
	/** Run for some ticks, off the way when `astray` */
	run(ticks: number, astray = 0, end = false) {
		for (let i = 0; i < ticks; i++) {
			this.clock += TICK;
			this.time += TICK;
			this.x += SPEED * TICK;
			this.rec.sample(this.clock, TICK, {
				pos: [this.x, astray, 0],
				vel: [SPEED, 0, 0],
				pitch: 0,
				yaw: 0,
				ground: false,
				ducked: false,
				buttons: 0,
				zone: end && i === ticks - 1 ? ZONE_END : 0
			});
		}
	}
	create() {
		const at = this.saves.length && this.insert === 'after' ? this.current + 1 : this.saves.length;
		this.saves.splice(at, 0, this.x);
		this.current = at;
		assert.equal(this.event(), 'created');
	}
	remove() {
		this.saves.splice(this.current, 1);
		this.current = Math.max(0, Math.min(this.current, this.saves.length - 1));
		const real = this.current;
		if (this.wrong) this.current = 0;
		this.event();
		this.current = real;
	}
	load(slot: number) {
		this.current = slot;
		this.x = this.saves[slot];
		this.event();
		const s = this.slots.find([this.x, 0, 0]);
		this.rec.rewind(s?.take);
		this.rec.pause();
		this.time = s?.time ?? 0;
		this.clock += 2;
	}
	/** The recording has to be the straight way from the start to here, a sample a tick */
	check() {
		const take = this.rec.current()!;
		const xs = take && exportTake(take, { id: '1', map: 'm', gamemode: 2, finished: true });
		const rows = xs.chunks.flatMap((c) => c.split(';')).map((r) => r.split(',').map(Number));
		assert.equal(xs.partial, 'no');
		for (const [t, x, y] of rows) {
			assert.equal(y, 0, 'a failed attempt is in it');
			assert.ok(Math.abs(x - SPEED * (t + TICK)) < SPEED * TICK * 6, `at ${t} s the player is at ${x}`);
		}
		assert.ok(Math.abs(rows.at(-1)![1] - this.x) < 0.01);
	}
}

for (const insert of ['after', 'last'] as const) {
	for (const wrong of [false, true]) {
		describe(`savestates, a new one put ${insert}${wrong ? ', the wrong slot told after a removal' : ''}`, () => {
			const three = () => {
				const g = new Game(insert, wrong);
				for (let i = 0; i < 3; i++) {
					g.run(100);
					g.create();
				}
				return g;
			};
			it('goes on after failed attempts', () => {
				const g = three();
				g.run(50, 40);
				g.load(2);
				g.run(100, 0, true);
				g.check();
			});
			it('goes back one after creating a new one', () => {
				const g = three();
				g.run(30, 40);
				g.load(1);
				g.run(250, 0, true);
				g.check();
			});
			it('goes back, creates a new one there, and loads each', () => {
				const g = three();
				g.load(0);
				g.run(50);
				g.create();
				g.run(20, 40);
				for (const slot of [3, 0, 2, 1]) {
					g.load(slot);
					g.run(5);
					g.check();
				}
			});
			it('removes the last, the first and one between', () => {
				for (const slot of [2, 0, 1]) {
					const g = three();
					g.load(slot);
					g.remove();
					for (const left of [1, 0]) {
						g.load(left);
						g.run(60);
						g.check();
					}
					g.create();
					g.run(10, 40);
					g.load(g.current);
					g.run(60, 0, true);
					g.check();
				}
			});
		});
	}
}

describe('savestates kept from before', () => {
	const old = { time: 9, jumps: 1, pos: [500, 0, 0] };
	it('stay when the game announces them, one by one or together, and when nothing is there yet', () => {
		const s = new SavestateSlots();
		s.restore([
			[0, old],
			[1, { ...old, pos: [900, 0, 0] }]
		]);
		const fresh = () => assert.fail('not a new one');
		assert.equal(s.update(0, 0, true, fresh), 'cleared');
		assert.equal(s.update(1, 0, true, fresh), 'restored');
		assert.equal(s.update(2, 1, true, fresh), 'restored');
		assert.equal(s.find([900, 1, 0])!.time, 9);
		assert.equal(s.store().length, 2);
	});
	it('are not taken for a new one in their place', () => {
		const s = new SavestateSlots();
		s.restore([
			[0, old],
			[1, old]
		]);
		assert.equal(
			s.update(1, 0, false, () => ({ time: 3, jumps: 0, pos: [0, 0, 0], take: null })),
			'created'
		);
		assert.deepEqual(s.store(), [[0, { time: 3, jumps: 0, pos: [0, 0, 0] }]]);
	});
	it('are not used where the player is not', () => {
		const s = new SavestateSlots();
		s.restore([[0, old]]);
		s.update(1, 0, true, () => assert.fail());
		assert.equal(s.find([5000, 0, 0]), undefined);
		s.restore([[0, 7]]);
		assert.equal(s.find([5000, 0, 0])!.time, 7);
	});
});
