import type { Take } from 'common/segment-recording';

/**
 * What the Segment Timer remembers for each savestate. The game only tells how many savestates there are and which one
 * is current, so a savestate is known by its slot, and slots move when one is removed or put in between. The player's
 * position when held at a savestate tells whether the slot is right: see `find`.
 *
 * No engine calls, so it can be tested outside the game.
 */
export interface Snapshot {
	/** Segment time and jumps when the savestate was created */
	time: number;
	jumps: number;
	pos?: number[];
	/** The recording up to there. Not saved, so missing for savestates from an earlier session */
	take?: Take | null;
}

/** As stored: older versions had only the time, or no position */
export type StoredSnapshots = [number, { time: number; jumps: number; pos?: number[] } | number][];

export type SlotChange = 'cleared' | 'created' | 'restored' | 'removed' | 'same';

/** Further from the savestate's place than this (units), it's another one. Creating it takes a tick or two at speed. */
const NEAR = 96;

export class SavestateSlots {
	private slots: (Snapshot | undefined)[] = [];
	private current = 0;
	count = 0;

	restore(stored: StoredSnapshots) {
		this.slots = [];
		for (const [slot, v] of stored) this.slots[slot] = typeof v === 'number' ? { time: v, jumps: 0 } : v;
	}

	store(): StoredSnapshots {
		const out: StoredSnapshots = [];
		this.slots.forEach((s, i) => {
			if (s) out.push([i, { time: s.time, jumps: s.jumps, pos: s.pos }]);
		});
		return out;
	}

	/**
	 * Follow a savestate event. `create` makes the snapshot of a new savestate; `starting`: the run hasn't begun, when
	 * the game announces a map's saved savestates the same way as new ones.
	 */
	update(count: number, current: number, starting: boolean, create: () => Snapshot): SlotChange {
		const before = this.count;
		const was = this.current;
		this.count = count;
		this.current = current;

		if (count === 0) {
			// Also sent when a map loads, when what was just restored has to stay
			if (before > 0) this.slots = [];
			return 'cleared';
		}
		if (count > before) {
			if (count > before + 1 || (starting && this.slots[current])) return 'restored';
			this.slots.length = before; // what's stored beyond the game's savestates is out of date
			this.slots.splice(current, 0, create()); // in between, the later ones move up
			return 'created';
		}
		if (count < before) {
			this.slots.length = before;
			// The current one is removed. If several are, there's no telling which
			if (count === before - 1) this.slots.splice(was, 1);
			this.slots.length = count;
			return 'removed';
		}
		return 'same';
	}

	/**
	 * The savestate the player is held at. Goes by the current slot, unless they're somewhere else: then it's the one
	 * at their place, or one that isn't known here.
	 */
	find(pos: number[] | null): Snapshot | undefined {
		const own = this.slots[this.current];
		if (!pos) return own;
		const away = (s: Snapshot | undefined) =>
			s?.pos ? Math.hypot(...s.pos.map((v, i) => v - pos[i])) : Number.POSITIVE_INFINITY;
		if (away(own) < NEAR) return own;
		const [near] = this.slots.filter((s) => away(s) < NEAR).sort((a, b) => away(a) - away(b));
		return near ?? (own?.pos ? undefined : own);
	}
}
