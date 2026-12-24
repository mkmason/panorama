import assert from 'node:assert/strict';

/** The few of vitest's checks that the replay tests use, so that they can stay the same as where they came from. */
export const expect = (a: any) => ({
	toBe: (b: unknown) => assert.equal(a, b),
	toEqual: (b: unknown) => assert.deepEqual(a, b),
	toBeCloseTo: (b: number, digits = 2) => assert.ok(Math.abs(a - b) < 0.5 / 10 ** digits, `${a} is not ${b}`),
	toThrow: (b: RegExp) => assert.throws(a, b),
	toMatchObject: (b: Record<string, unknown>) => {
		for (const [k, v] of Object.entries(b)) assert.deepEqual(a?.[k], v, k);
	},
	not: { toThrow: () => assert.doesNotThrow(a) }
});
