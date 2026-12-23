import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as A from '#lib/roles/server/access.js';
import { makeInstance } from '#test/instance.js';
import { makeRole } from '#test/roles.js';

import { db } from './db';
import { backups, instances, roles, schedules, users } from './db/schema';
import { overviewFor, setStatsProbes, statsFor, type StatsProbes } from './stats';
import { createAccount } from './user-admin';

const owner: A.Actor = { id: 1, role: 'owner' };

type RunningRow = {
	id: number;
	state: string;
	pid: number | null;
	startedAt: number | null;
};

function rig(overrides: Partial<StatsProbes> = {}) {
	const clock = { now: 1_000_000, idle: 0, total: 0, mem: { total: 8e9, available: 6e9 } };
	const list: RunningRow[] = [];
	const proc = new Map<number, { cpuSeconds: number | null; rss: number | null }>();
	const playerCalls: number[] = [];
	setStatsProbes({
		now: () => clock.now,
		cpuTimes: () => ({ idle: clock.idle, total: clock.total }),
		memory: () => clock.mem,
		cores: 4,
		uptime: () => 5000,
		instances: async () => list,
		process: (pid) => proc.get(pid) ?? { cpuSeconds: null, rss: null },
		players: async (id) => {
			playerCalls.push(id);
			return { count: 2, max: 20 };
		},
		diskBytes: (id) => (id === 1 ? 5000 : null),
		storage: () => ({ total: 100e9, free: 40e9, backups: 3000 }),
		...overrides
	});
	return { clock, instances: list, proc, playerCalls };
}

const running = (id: number, pid: number, startedAt = 1_000_000 - 90_000): RunningRow => ({
	id,
	state: 'running',
	pid,
	startedAt
});

afterEach(() => {
	setStatsProbes(null);
});

describe('statsFor: host, instances, and storage', () => {
	it('reports host CPU, memory, and keeps a 60-reading trend oldest first', async () => {
		const { clock } = rig();
		await statsFor(owner);
		clock.now += 3000;
		clock.total += 1000;
		clock.idle += 750;
		const first = await statsFor(owner);
		expect(first.host).toMatchObject({
			cpu: 25,
			cores: 4,
			memTotal: 8e9,
			memUsed: 2e9,
			uptime: 5000
		});

		let last = first;
		for (let i = 1; i <= 70; i++) {
			clock.now += 3000;
			clock.total += 100;
			clock.idle += 100 - i;
			last = await statsFor(owner);
		}
		expect(last.history.cpu).toHaveLength(60);
		expect(last.history.mem).toHaveLength(60);
		expect(last.history.cpu.at(-1)).toBe(70);
		expect(last.history.cpu[0]).toBeCloseTo(11);
	});

	it('tracks running and stopping servers, resets CPU on stop, and throttles player polling to 10s', async () => {
		const { clock, instances: list, proc, playerCalls } = rig();
		list.push(running(1, 4242), { id: 2, state: 'stopped', pid: null, startedAt: null });
		proc.set(4242, { cpuSeconds: 10, rss: 2e9 });

		const first = await statsFor(owner);
		expect(first.instances[1]).toMatchObject({
			cpu: null,
			rss: 2e9,
			uptimeMs: 90_000,
			diskBytes: 5000,
			players: { count: 2, max: 20 }
		});
		expect(first.instances[2]).toMatchObject({
			cpu: null,
			rss: null,
			uptimeMs: null,
			players: null,
			diskBytes: null
		});

		clock.now += 3000;
		proc.set(4242, { cpuSeconds: 13, rss: 2.1e9 });
		const second = await statsFor(owner);
		expect(second.instances[1]).toMatchObject({ cpu: 25, rss: 2.1e9, uptimeMs: 93_000 });
		expect(playerCalls).toHaveLength(1);

		// stopping still counts as running
		list[0] = { id: 1, state: 'stopping', pid: 4242, startedAt: 1_000_000 - 90_000 };
		clock.now += 9000;
		const third = await statsFor(owner);
		expect(third.instances[1].rss).toBe(2.1e9);
		expect(playerCalls).toHaveLength(2);

		// stopped clears previous CPU baseline so restarting begins fresh
		list[0] = { id: 1, state: 'stopped', pid: null, startedAt: null };
		clock.now += 3000;
		await statsFor(owner);
		list[0] = running(1, 5000);
		proc.set(5000, { cpuSeconds: 2, rss: 1e9 });
		clock.now += 3000;
		expect((await statsFor(owner)).instances[1].cpu).toBeNull();
	});

	it('sums measured server folder sizes into storage', async () => {
		const { instances: list } = rig({ diskBytes: (id) => id * 1000 });
		list.push(running(1, 1), running(2, 2), {
			id: 3,
			state: 'stopped',
			pid: null,
			startedAt: null
		});
		const { storage } = await statsFor(owner);
		expect(storage).toEqual({ total: 100e9, free: 40e9, backups: 3000, instances: 6000 });
	});

	it('filters host telemetry and instances by actor permissions', async () => {
		db.delete(users).run();
		db.delete(roles).run();
		db.delete(instances).run();

		const a = makeInstance({ name: 'Alpha' }).id;
		const b = makeInstance({ name: 'Beta' }).id;
		const viewer = await createAccount('viewer', 'a-long-password', 'user');
		const viewerActor: A.Actor = { id: viewer.id, role: 'user' };
		const logRole = makeRole('Viewer', 20, ['logs']);
		A.setAssignments(viewer.id, a, [logRole]);

		const { instances: list } = rig({ diskBytes: () => 1000 });
		list.push(running(a, 1), running(b, 2));

		const restricted = await statsFor(viewerActor);
		expect(Object.keys(restricted.instances)).toEqual([String(a)]);
		expect(restricted.host).toEqual({ cpu: null, cores: 0, memTotal: 0, memUsed: 0, uptime: 0 });
		expect(restricted.history).toEqual({ cpu: [], mem: [] });
		expect(restricted.storage).toEqual({ total: 0, free: 0, instances: 0, backups: 0 });

		const hostRole = makeRole('Monitor', 30, ['host.view']);
		A.setAssignments(viewer.id, null, [hostRole]);
		const withHost = await statsFor(viewerActor);
		expect(withHost.host.cores).toBe(4);
		expect(withHost.storage.total).toBe(100e9);
		expect(Object.keys(withHost.instances)).toEqual([String(a)]);
	});

	it('reads real host metrics with default probes', async () => {
		setStatsProbes(null);
		const snap = await statsFor(owner);
		expect(snap.host.cores).toBeGreaterThan(0);
		expect(snap.host.memTotal).toBeGreaterThan(0);
	});
});

describe('overviewFor', () => {
	const at = (h: number, m = 0) => new Date(2026, 9, 30, h, m, 0);
	const backup = (instanceId: number, createdAt: Date) =>
		db
			.insert(backups)
			.values({ instanceId, file: `${createdAt.getTime()}.zip`, size: 1, createdAt })
			.run();
	const task = (instanceId: number, name: string, cron: string, enabled = true) =>
		db.insert(schedules).values({ instanceId, name, cron, action: 'backup', enabled }).run();

	beforeEach(() => {
		db.delete(schedules).run();
		db.delete(backups).run();
		db.delete(instances).run();
		db.delete(users).run();
		db.delete(roles).run();
	});

	it('is empty on a fresh panel', () => {
		expect(overviewFor(owner, at(12))).toEqual({
			lastBackup: null,
			withoutBackup: 0,
			nextTask: null
		});
	});

	it('names the newest backup, counts servers without one, and finds the soonest enabled task', () => {
		const a = makeInstance({ name: 'Alpha' }).id;
		const b = makeInstance({ name: 'Beta' }).id;
		makeInstance({ name: 'Gamma' });
		backup(a, new Date(2026, 9, 28));
		backup(b, new Date(2026, 9, 29));
		task(a, 'Late', '0 22 * * *');
		task(b, 'Soon', '30 13 * * *');
		task(b, 'Off', '0 12 * * *', false);
		task(a, 'Broken', 'nonsense');

		const result = overviewFor(owner, at(12));
		expect(result.lastBackup).toEqual({
			at: new Date(2026, 9, 29).getTime(),
			instanceName: 'Beta'
		});
		expect(result.withoutBackup).toBe(1);
		expect(result.nextTask).toMatchObject({
			name: 'Soon',
			instanceId: b,
			instanceName: 'Beta',
			at: at(13, 30).getTime()
		});
	});

	it('scopes backups and tasks to instances the actor may see', async () => {
		const a = makeInstance({ name: 'Alpha' }).id;
		const b = makeInstance({ name: 'Beta' }).id;
		backup(a, new Date(2026, 9, 28));
		backup(b, new Date(2026, 9, 29));
		task(b, 'Hidden', '15 12 * * *');
		task(a, 'Visible', '30 14 * * *');

		const user = await createAccount('alice', 'a-long-password', 'user');
		const alice: A.Actor = { id: user.id, role: 'user' };
		const logRole = makeRole('Viewer', 20, ['logs']);
		A.setAssignments(user.id, a, [logRole]);

		const result = overviewFor(alice, at(12));
		expect(result.lastBackup?.instanceName).toBe('Alpha');
		expect(result.withoutBackup).toBe(0);
		expect(result.nextTask?.name).toBe('Visible');
	});
});
