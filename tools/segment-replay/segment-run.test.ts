import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { perTick, readSegments, zonesFor, type SegmentSample } from './segment-run';

const file = (rows: string[], more = '') => `<!-- kv3 encoding:text:version{e21c7f3c} -->
{
	format = "segment-1"
	id = "1797113987123"
	map = "bhop_test"
	gamemode = 2
	time = "0.03"
	partial = "no"
	finished = "yes"
	columns = "time,x,y,z,vx,vy,vz,pitch,yaw,flags,buttons,zone"
	count = "${rows.length}"
	chunks = 
	[
		"${rows.slice(0, 2).join(';')}",
		"${rows.slice(2).join(';')}",
	]${more}
}`;
const at = (time: number, x: number, more: Partial<SegmentSample['state']> = {}, zone = 0): SegmentSample => ({
	time,
	zone,
	state: { pos: [x, 0, 0], vel: [100, 0, 0], pitch: 0, yaw: 0, ground: false, ducked: false, buttons: 0, ...more }
});

describe('segment recordings', () => {
	const rows = ['0,1,2,3,4,5,6,7,8,1,512,0', '0.01,1.5,2,3,4,5,6,-7,8,2,0,1002', '0.03,2,2,3,4,5,6,7,8,3,0,-1'];
	it('reads what the game saved', () => {
		const s = readSegments(file(rows));
		const { samples, ...rest } = s;
		assert.deepEqual(rest, { id: '1797113987123', map: 'bhop_test', gamemode: 2, partial: false, finished: true });
		assert.deepEqual(s.samples[1], {
			time: 0.01,
			zone: 1002,
			state: { pos: [1.5, 2, 3], vel: [4, 5, 6], pitch: -7, yaw: 8, ground: false, ducked: true, buttons: 0 }
		});
		assert.ok(samples[2]!.state.ground && samples[2]!.state.ducked);
	});
	it('refuses one that is cut short or does not read', () => {
		assert.throws(() => readSegments(file(rows).replace('"3"', '"4"')), /3 samples, not 4/);
		assert.throws(() => readSegments(file([rows[0]!, '0.01,oops', rows[2]!])), /sample 1/);
		assert.throws(() => readSegments(file([rows[1]!, rows[0]!, rows[2]!])), /go back/);
	});
	it('gives a state a tick, straight between two samples, the short way round', () => {
		const { run } = perTick([at(5, 0, { yaw: 170 }), at(5.02, 2, { yaw: -170 }), at(5.03, 3, { yaw: -170 })], 0.01);
		assert.deepEqual(
			run.map((s) => Math.round(s.pos[0] * 1000) / 1000),
			[0, 1, 2, 3]
		);
		assert.ok(Math.abs(Math.abs(run[1]!.yaw) - 180) < 0.001);
	});
	it('does not go through what is between the ends of a teleport', () => {
		const { run } = perTick([at(0, 0), at(0.04, 5000), at(0.05, 5001)], 0.01);
		assert.deepEqual(
			run.map((s) => Math.round(s.pos[0])),
			[0, 0, 5000, 5000, 5000, 5001].slice(0, run.length)
		);
	});
	it("tells which of the template's checkpoints are passed when, and until when the player is in them", () => {
		const m = {
			marks: [
				{ tick: 9, kind: 0 },
				{ tick: 20, kind: 2, more: [1, 2] as [number, number] },
				{ tick: 40, kind: 2, more: [2, 1] as [number, number] },
				{ tick: 60, kind: 1 }
			]
		};
		const zone = [0, 0, 1002, 1002, 0, 2001, 0, 1002, -1];
		assert.deepEqual(zonesFor(m, zone), {
			zones: [0, 0, 1, 1, 1, 2, 2, 2, 3],
			inside: [false, false, true, true, false, true, false, false, false]
		});
		assert.equal(zonesFor(m, [0, 1002, 0, -1]), undefined);
	});
});
