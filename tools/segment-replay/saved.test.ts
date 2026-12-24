import { describe, it } from 'node:test';
import { expect } from './expect';
import { withMadeReplays, type MadeReplay } from '../../scripts/common/segment-saved';

const real = (rank: number, runTime: number, date = 100) =>
	({ rank, runTime, date: `${date}`, playerName: 'me' }) as never;
const made = (time: number, date = 5000): MadeReplay => ({
	map: 'bhop_x',
	gamemode: 2,
	file: `${time}.mtv`,
	time,
	date,
	steamID: '1'
});
const seen = (rows: ReturnType<typeof withMadeReplays>) =>
	rows.map((r) => `${r.record.rank}:${r.record.runTime}:${r.file ?? r.index}`).join(' ');

describe('new segment replays among the saved ones', () => {
	it('stand by time, and the others keep their place in the engine’s page', () => {
		const rows = withMadeReplays([real(1, 10), real(2, 20)], [made(25), made(15)], true, true);
		expect(seen(rows)).toBe('1:10:0 2:15:15.mtv 3:20:1 4:25:25.mtv');
	});
	it('are the whole list when there is nothing else', () => {
		expect(seen(withMadeReplays([], [made(15)], true, true))).toBe('1:15:15.mtv');
	});
	it('are not there twice once the game has them', () => {
		const same = withMadeReplays([real(1, 15.0004, 5001)], [made(15)], true, true);
		expect(seen(same)).toBe('1:15.0004:0');
		// (another run of the same time is another run)
		expect(withMadeReplays([real(1, 15, 100)], [made(15)], true, true).length).toBe(2);
	});
	it('are on the page of their time', () => {
		const page = [real(21, 30), real(22, 40)];
		expect(withMadeReplays(page, [made(5), made(50)], false, false).length).toBe(2);
		expect(seen(withMadeReplays(page, [made(35)], false, false))).toBe('21:30:0 22:35:35.mtv 23:40:1');
		expect(withMadeReplays(page, [made(50)], false, true).length).toBe(3);
	});
});
