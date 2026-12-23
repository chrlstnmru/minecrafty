import { desc, eq, sum } from 'drizzle-orm';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, statfsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';

import { nextRun, parseCron } from '#lib/cron.js';
import { can, visibleInstanceIds, type Actor } from '#lib/roles/server/access.js';

import { dataDir } from './config';
import { db } from './db';
import { backups, instances, schedules } from './db/schema';
import { listInstances, serverDir } from './instances';
import { onlinePlayers } from './players';

// Dashboard telemetry and overview: host CPU/memory/storage, per-instance process/player/disk
// stats, and backup/schedule overview, all filtered per actor behind one narrow interface.

type CpuTimes = { idle: number; total: number };
type ProcessUse = { cpuSeconds: number | null; rss: number | null };

function readCpuTimes(): CpuTimes {
	let idle = 0;
	let total = 0;
	for (const { times } of os.cpus()) {
		idle += times.idle;
		total += times.user + times.nice + times.sys + times.idle + times.irq;
	}
	return { idle, total };
}

function cpuPercent(before: CpuTimes, after: CpuTimes) {
	const total = after.total - before.total;
	if (total <= 0) return null;
	return Math.min(100, Math.max(0, (1 - (after.idle - before.idle) / total) * 100));
}

function parseMeminfo(text: string) {
	const kb = (key: string) => {
		const match = text.match(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm'));
		return match ? Number(match[1]) * 1024 : null;
	};
	const total = kb('MemTotal');
	const available = kb('MemAvailable') ?? kb('MemFree');
	return total !== null && available !== null ? { total, available } : null;
}

function readMemory() {
	try {
		const parsed = parseMeminfo(readFileSync('/proc/meminfo', 'utf8'));
		if (parsed) return parsed;
	} catch {
		// not Linux
	}
	return { total: os.totalmem(), available: os.freemem() };
}

function parseProcStat(text: string, ticksPerSecond = 100) {
	// the name in parentheses may hold spaces and parentheses, so count from the last one
	const rest = text.slice(text.lastIndexOf(')') + 2).split(' ');
	const utime = Number(rest[11]);
	const stime = Number(rest[12]);
	return Number.isFinite(utime) && Number.isFinite(stime) ? (utime + stime) / ticksPerSecond : null;
}

function parseVmRss(text: string) {
	const match = text.match(/^VmRSS:\s+(\d+) kB/m);
	return match ? Number(match[1]) * 1024 : null;
}

function parsePsTime(text: string) {
	const match = text.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
	if (!match) return null;
	const [, days, hours, minutes, seconds] = match;
	return (
		Number(days ?? 0) * 86400 + Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds)
	);
}

function readProcess(pid: number): ProcessUse {
	if (process.platform === 'linux') {
		try {
			return {
				cpuSeconds: parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8')),
				rss: parseVmRss(readFileSync(`/proc/${pid}/status`, 'utf8'))
			};
		} catch {
			return { cpuSeconds: null, rss: null };
		}
	}
	if (process.platform === 'win32') return { cpuSeconds: null, rss: null };
	try {
		const [rss, time] = execFileSync('ps', ['-o', 'rss=,cputime=', '-p', String(pid)], {
			encoding: 'utf8',
			timeout: 2000
		})
			.trim()
			.split(/\s+/);
		return { cpuSeconds: parsePsTime(time ?? ''), rss: Number(rss) * 1024 || null };
	} catch {
		return { cpuSeconds: null, rss: null };
	}
}

function processCpuPercent(
	before: { cpuSeconds: number; at: number },
	after: { cpuSeconds: number; at: number },
	cores: number
) {
	const wall = (after.at - before.at) / 1000;
	if (wall <= 0 || cores <= 0) return null;
	return Math.min(100, Math.max(0, ((after.cpuSeconds - before.cpuSeconds) / wall / cores) * 100));
}

/** Bytes under a folder. Links are not followed, and a file that vanishes mid-walk counts as nothing. */
async function folderSize(path: string): Promise<number> {
	let total = 0;
	let entries;
	try {
		entries = await readdir(path, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const entry of entries) {
		const full = join(path, entry.name);
		if (entry.isSymbolicLink()) continue;
		if (entry.isDirectory()) total += await folderSize(full);
		else if (entry.isFile()) {
			try {
				total += lstatSync(full).size;
			} catch {
				// gone since it was listed
			}
		}
	}
	return total;
}

type InstanceStats = {
	id: number;
	/** share of the whole host's CPU, 0 to 100 */
	cpu: number | null;
	rss: number | null;
	uptimeMs: number | null;
	players: { count: number; max: number | null } | null;
	/** the server folder's size; null until it has been measured */
	diskBytes: number | null;
};

export type Snapshot = {
	at: number;
	host: { cpu: number | null; cores: number; memTotal: number; memUsed: number; uptime: number };
	/** the last few minutes, oldest first, for the trend lines */
	history: { cpu: (number | null)[]; mem: number[] };
	storage: { total: number; free: number; instances: number; backups: number };
	instances: Record<number, InstanceStats>;
};

export type Overview = {
	lastBackup: { at: number; instanceName: string } | null;
	/** servers that have never been backed up */
	withoutBackup: number;
	nextTask: { at: number; name: string; instanceId: number; instanceName: string } | null;
};

type RunningInstance = {
	id: number;
	state: string;
	pid: number | null;
	startedAt: number | null;
};

export type StatsProbes = {
	now(): number;
	cpuTimes(): CpuTimes;
	memory(): { total: number; available: number };
	cores: number;
	uptime(): number;
	instances(): Promise<RunningInstance[]>;
	process(pid: number): ProcessUse;
	players(id: number): Promise<{ count: number; max: number | null } | null>;
	diskBytes(id: number): number | null;
	storage(): { total: number; free: number; backups: number };
};

const HISTORY = 60;
const PLAYERS_EVERY_MS = 10_000;

function createSampler(probes: StatsProbes) {
	let cpuBefore = probes.cpuTimes();
	const cpuHistory: (number | null)[] = [];
	const memHistory: number[] = [];
	const processes = new Map<number, { cpuSeconds: number; at: number }>();
	const players = new Map<
		number,
		{ at: number; value: { count: number; max: number | null } | null }
	>();

	async function sample(): Promise<Snapshot> {
		const now = probes.now();
		const cpuNow = probes.cpuTimes();
		const hostCpu = cpuPercent(cpuBefore, cpuNow);
		cpuBefore = cpuNow;
		const memory = probes.memory();
		const used = memory.total - memory.available;
		cpuHistory.push(hostCpu);
		memHistory.push(used);
		if (cpuHistory.length > HISTORY) cpuHistory.shift();
		if (memHistory.length > HISTORY) memHistory.shift();

		const out: Record<number, InstanceStats> = {};
		const seen = new Set<number>();
		for (const inst of await probes.instances()) {
			const running = (inst.state === 'running' || inst.state === 'stopping') && inst.pid !== null;
			let cpu: number | null = null;
			let rss: number | null = null;
			let current: { count: number; max: number | null } | null = null;
			if (running) {
				seen.add(inst.id);
				const use = probes.process(inst.pid!);
				rss = use.rss;
				if (use.cpuSeconds !== null) {
					const before = processes.get(inst.id);
					if (before)
						cpu = processCpuPercent(before, { cpuSeconds: use.cpuSeconds, at: now }, probes.cores);
					processes.set(inst.id, { cpuSeconds: use.cpuSeconds, at: now });
				}
				const known = players.get(inst.id);
				if (!known || now - known.at >= PLAYERS_EVERY_MS) {
					players.set(inst.id, { at: now, value: await probes.players(inst.id) });
				}
				current = players.get(inst.id)?.value ?? null;
			}
			out[inst.id] = {
				id: inst.id,
				cpu,
				rss,
				uptimeMs: running && inst.startedAt ? Math.max(0, now - inst.startedAt) : null,
				players: current,
				diskBytes: probes.diskBytes(inst.id)
			};
		}
		// what a stopped server used to be doing is not worth remembering
		for (const id of [...processes.keys()]) if (!seen.has(id)) processes.delete(id);
		for (const id of [...players.keys()]) if (!seen.has(id)) players.delete(id);

		const storage = probes.storage();
		return {
			at: now,
			host: {
				cpu: hostCpu,
				cores: probes.cores,
				memTotal: memory.total,
				memUsed: used,
				uptime: probes.uptime()
			},
			history: { cpu: [...cpuHistory], mem: [...memHistory] },
			storage: {
				total: storage.total,
				free: storage.free,
				backups: storage.backups,
				instances: Object.values(out).reduce((n, i) => n + (i.diskBytes ?? 0), 0)
			},
			instances: out
		};
	}

	return { sample };
}

// folder sizes come from a slower loop, since walking a world is the costly part
const sizes = new Map<number, number>();
let latest: Snapshot | null = null;
let timers: ReturnType<typeof setInterval>[] = [];

const realProbes: StatsProbes = {
	now: Date.now,
	cpuTimes: readCpuTimes,
	memory: readMemory,
	cores: os.cpus().length || 1,
	uptime: () => os.uptime(),
	instances: async () =>
		(await listInstances()).map(({ id, state, pid, startedAt }) => ({ id, state, pid, startedAt })),
	process: readProcess,
	players: async (id) => {
		const online = await onlinePlayers(id);
		return online.state === 'online' ? { count: online.count, max: online.max } : null;
	},
	diskBytes: (id) => sizes.get(id) ?? null,
	storage: () => {
		const stats = statfsSync(dataDir);
		const total = stats.blocks * stats.bsize;
		const used = db
			.select({ total: sum(backups.size) })
			.from(backups)
			.get()?.total;
		return { total, free: stats.bavail * stats.bsize, backups: Number(used ?? 0) };
	}
};

let sampler = createSampler(realProbes);

/** Replaces OS probes for tests and resets sampler history; pass null to restore real host probes. */
export function setStatsProbes(overrides: Partial<StatsProbes> | null) {
	latest = null;
	sizes.clear();
	sampler = createSampler(overrides ? { ...realProbes, ...overrides } : realProbes);
}

/** Measures every server folder, one after the other so a big world does not hog the disk. */
async function refreshSizes() {
	for (const inst of await listInstances()) {
		try {
			sizes.set(inst.id, await folderSize(serverDir(inst.id)));
		} catch {
			// a folder being deleted under us
		}
	}
	const ids = new Set((await listInstances()).map((i) => i.id));
	for (const id of sizes.keys()) if (!ids.has(id)) sizes.delete(id);
}

/** Starts reading every few seconds, and measuring folders every few minutes; returns how to stop. */
export function startStats() {
	const stop = () => {
		for (const timer of timers) clearTimeout(timer);
		timers = [];
	};
	if (timers.length) return stop;
	const take = () =>
		sampler.sample().then(
			(snapshot) => (latest = snapshot),
			() => undefined
		);
	void take();
	// the first measure waits a moment so the panel's start is not slowed down by it
	timers = [
		setTimeout(() => void refreshSizes(), 5000),
		setInterval(take, 3000),
		setInterval(() => void refreshSizes(), 5 * 60_000)
	];
	return stop;
}

/** The snapshot as `user` may see it: host/disk require `host.view`, and only visible servers are listed. */
export async function statsFor(user: Actor): Promise<Snapshot> {
	const snapshot = timers.length && latest ? latest : await sampler.sample();
	const visible = visibleInstanceIds(user);
	const host = can(user, 'host.view');
	if (!visible && host) return snapshot;
	return {
		at: snapshot.at,
		host: host ? snapshot.host : { cpu: null, cores: 0, memTotal: 0, memUsed: 0, uptime: 0 },
		history: host ? snapshot.history : { cpu: [], mem: [] },
		storage: host ? snapshot.storage : { total: 0, free: 0, instances: 0, backups: 0 },
		instances: Object.fromEntries(
			Object.entries(snapshot.instances).filter(([id]) => !visible || visible.includes(Number(id)))
		)
	};
}

/** What the dashboard says about backups and scheduled tasks across the servers `user` may see. */
export function overviewFor(user: Actor, now = new Date()): Overview {
	const visible = visibleInstanceIds(user);
	const names = new Map(
		db
			.select({ id: instances.id, name: instances.name })
			.from(instances)
			.all()
			.filter((r) => !visible || visible.includes(r.id))
			.map((r) => [r.id, r.name])
	);

	const latestBackup = db
		.select()
		.from(backups)
		.orderBy(desc(backups.createdAt), desc(backups.id))
		.all()
		.find((b) => names.has(b.instanceId));
	const backedUp = new Set(
		db
			.select({ id: backups.instanceId })
			.from(backups)
			.all()
			.map((r) => r.id)
	);

	let nextTask: Overview['nextTask'] = null;
	for (const task of db.select().from(schedules).where(eq(schedules.enabled, true)).all()) {
		if (!names.has(task.instanceId)) continue;
		const parsed = parseCron(task.cron);
		if (!parsed.ok) continue;
		const at = nextRun(parsed.spec, now);
		if (at && (!nextTask || at.getTime() < nextTask.at))
			nextTask = {
				at: at.getTime(),
				name: task.name,
				instanceId: task.instanceId,
				instanceName: names.get(task.instanceId) ?? ''
			};
	}

	return {
		lastBackup: latestBackup
			? {
					at: latestBackup.createdAt.getTime(),
					instanceName: names.get(latestBackup.instanceId) ?? ''
				}
			: null,
		withoutBackup: [...names.keys()].filter((id) => !backedUp.has(id)).length,
		nextTask
	};
}
