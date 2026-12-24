import { describe, it } from 'node:test';
import { expect } from './expect';
import { layoutOf, layoutOfRun, notPlain, onMap } from './segment-run';

const text = (s: string) => [...s].map((x) => x.charCodeAt(0)).concat(0);
const table = (...names: string[]) => Uint8Array.from(names.flatMap((n) => [0, ...text(n), 1, ...text('m_fEffects')]));
const marks = [
	{ tick: 5, kind: 3 },
	{ tick: 9, kind: 0 },
	{ tick: 90, kind: 1 }
];

describe('a base replay of another map', () => {
	it('is one with nothing but what every map has', () => {
		const m = { raw: table('CMomentumPlayer', 'CMomentumZoneRegion'), classesAt: 0 };
		expect(notPlain(m, 2)).toBe(undefined);
		expect(notPlain({ ...m, raw: table('CMomentumPlayer', 'CFuncBrush') }, 2)).toBe(
			'it has a CFuncBrush of its map'
		);
	});
	it('has the stages and checkpoints of the run, in its order', () => {
		const more = [...marks, { tick: 40, kind: 2, more: [1, 2] }, { tick: 60, kind: 2, more: [2, 1] }];
		const run = (...zones: number[]) => layoutOfRun({ samples: zones.map((zone) => ({ zone })) as never });
		expect(layoutOf({ marks: more })).toBe('1.2 2.1');
		expect(run(1001, 0, 1002, 1002, 0, 2001, 0, -1)).toBe('1.2 2.1');
		expect(run(1001, 0, 2001, 1002, -1)).toBe('2.1 1.2');
		expect(run(1001, 0, -1)).toBe('');
	});
	it('gets the name and checksum of the map, and nothing of the old name is left', () => {
		const old = new Uint8Array(200).fill(7),
			sha = 'AB'.repeat(20),
			b = onMap(old, 'bhop_x', sha),
			at = (a: number, n: number) => String.fromCharCode(...b.subarray(a, a + n));
		expect(at(16, 64)).toBe('bhop_x' + '\0'.repeat(58));
		expect(at(80, 40)).toBe(sha);
		expect(b[15]! + b[120]!).toBe(14);
		expect(old[16]).toBe(7);
	});
});
