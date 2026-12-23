import { eq } from 'drizzle-orm';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import type { ClientMessage, RunnerStatus, ServerMessage } from '#runner/protocol.js';

import { socketPath } from '#runner/protocol.js';

import { instanceDir } from './config';
import { db } from './db';
import { instances } from './db/schema';
import { closeAllRcon, rconCommand, RconError } from './rcon';

// What the panel can do to an instance's running server, by instance id. The runner socket
// transport, the rule for "running", RCON and the waits on the server's own timing all stay
// behind this file.

type Subscription = {
	/**
	 * Waits for output, gives a burst a moment to arrive, then returns it all at once.
	 * Returns null once the runner has closed the connection and everything was read.
	 */
	nextBatch(coalesceMs?: number): Promise<ServerMessage[] | null>;
	close(): void;
};

/** Port between the live-server module and a runner process (Unix socket in prod, fake in tests). */
export type RunnerTransport = {
	status(dir: string, id: number): Promise<RunnerStatus | null>;
	send(dir: string, id: number, msg: ClientMessage): Promise<boolean>;
	subscribe(
		dir: string,
		id: number,
		resume?: { after?: number; run?: number }
	): Promise<Subscription | null>;
};

export type LiveServerTiming = {
	stopTimeoutMs?: number;
	stopPollMs?: number;
	saveQuietMs?: number;
	saveOffMs?: number;
	saveAllMs?: number;
};

type MessageHandler = (msg: ServerMessage) => void;

/** Opens a local socket to the instance's runner; null when no runner is listening. */
async function connectSocket(
	dir: string,
	id: number,
	onMessage: MessageHandler,
	onClose?: () => void
) {
	let buf = '';
	try {
		return await Bun.connect({
			unix: socketPath(dir, id),
			socket: {
				data(_s, chunk) {
					buf += chunk.toString();
					const lines = buf.split('\n');
					buf = lines.pop() ?? '';
					for (const line of lines) if (line) onMessage(JSON.parse(line));
				},
				close: onClose,
				error() {}
			}
		});
	} catch {
		// a leftover pid file without a listening socket means the runner died
		rmSync(join(dir, 'runner.pid'), { force: true });
		return null;
	}
}

const socketRunner: RunnerTransport = {
	async send(dir, id, msg) {
		const socket = await connectSocket(dir, id, () => {});
		if (!socket) return false;
		socket.write(JSON.stringify(msg) + '\n');
		socket.flush();
		socket.end();
		return true;
	},

	async status(dir, id) {
		if (!existsSync(join(dir, 'runner.pid'))) return null;
		return new Promise((resolve) => {
			const timer = setTimeout(() => resolve(null), 2000);
			connectSocket(dir, id, (msg) => {
				if (msg.type !== 'status') return;
				clearTimeout(timer);
				resolve(msg);
			}).then((socket) => {
				if (!socket) return resolve(null);
				socket.write(JSON.stringify({ type: 'status' } satisfies ClientMessage) + '\n');
				socket.flush();
				setTimeout(() => socket.end(), 100);
			});
		});
	},

	async subscribe(dir, id, resume = {}) {
		const queue: ServerMessage[] = [];
		let closed = false;
		let wake: (() => void) | null = null;
		const notify = () => wake?.();

		const socket = await connectSocket(
			dir,
			id,
			(msg) => {
				queue.push(msg);
				notify();
			},
			() => {
				closed = true;
				notify();
			}
		);
		if (!socket) return null;
		socket.write(JSON.stringify({ type: 'subscribe', ...resume } satisfies ClientMessage) + '\n');
		socket.flush();

		return {
			async nextBatch(coalesceMs = 100) {
				while (!queue.length) {
					if (closed) return null;
					await new Promise<void>((resolve) => (wake = resolve));
					wake = null;
				}
				await Bun.sleep(coalesceMs);
				return queue.splice(0);
			},
			close() {
				closed = true;
				socket.end();
				notify();
			}
		};
	}
};

const DEFAULT_TIMING: Required<LiveServerTiming> = {
	stopTimeoutMs: 3 * 60_000,
	stopPollMs: 500,
	saveQuietMs: 300,
	saveOffMs: 15_000,
	saveAllMs: 120_000
};

let transport: RunnerTransport = socketRunner;
let timing: Required<LiveServerTiming> = { ...DEFAULT_TIMING };

/** Swaps the runner transport adapter (and optional wait timings) for tests; null restores defaults. */
export function setRunnerTransport(next: RunnerTransport | null, overrides?: LiveServerTiming) {
	transport = next ?? socketRunner;
	timing = next ? { ...DEFAULT_TIMING, ...overrides } : { ...DEFAULT_TIMING };
}

/** Closes every kept RCON connection; for test teardown. */
export const closeRcon = () => closeAllRcon();

/** The runner's report on the instance's server, or null when it has no runner. */
export const status = (id: number): Promise<RunnerStatus | null> =>
	transport.status(instanceDir(id), id);

/** Whether a server process is up (starting, running or stopping). */
export async function isRunning(id: number) {
	const live = await status(id);
	return !!live && live.state !== 'exited';
}

/** Types a line into the server's console. False when there is no runner to receive it. */
export const sendLine = (id: number, line: string) =>
	transport.send(instanceDir(id), id, { type: 'stdin', line });

export const stop = (id: number) => transport.send(instanceDir(id), id, { type: 'stop' });

export const kill = (id: number) => transport.send(instanceDir(id), id, { type: 'kill' });

/** Streams the console and status; null when no runner is listening. */
export const subscribe = (id: number, resume: { after?: number; run?: number } = {}) =>
	transport.subscribe(instanceDir(id), id, resume);

/** Resolves true once the server has exited, false if it still runs after the timeout. */
export async function waitForExit(id: number) {
	const deadline = Date.now() + timing.stopTimeoutMs;
	for (;;) {
		const live = await status(id);
		if (!live || live.state === 'exited') return true;
		if (Date.now() >= deadline) return false;
		await Bun.sleep(timing.stopPollMs);
	}
}

/** A failure with RCON, worded to show to the user. `no-rcon`: it was never switched on. */
export class LiveServerError extends Error {
	constructor(
		message: string,
		readonly kind: 'no-rcon' | 'rcon'
	) {
		super(message);
	}
}

function rconTarget(id: number) {
	const row = db
		.select({ port: instances.rconPort, password: instances.rconPassword })
		.from(instances)
		.where(eq(instances.id, id))
		.get();
	return row?.port && row.password ? { port: row.port, password: row.password } : null;
}

const rconProblem = (e: unknown) =>
	e instanceof RconError && (e.kind === 'refused' || e.kind === 'timeout')
		? 'RCON is not answering yet. It is switched on when the server starts, so a server that was already running needs a restart; a server that is still starting needs a moment.'
		: e instanceof Error
			? e.message
			: 'Could not reach the server';

/** Runs a command over the server's kept RCON connection and returns its reply. Throws a LiveServerError. */
export async function rcon(id: number, command: string, timeoutMs?: number) {
	const target = rconTarget(id);
	if (!target)
		throw new LiveServerError(
			'RCON is switched on the next time the server starts. Restart it first.',
			'no-rcon'
		);
	try {
		return await rconCommand(id, target, command, timeoutMs);
	} catch (e) {
		throw new LiveServerError(rconProblem(e), 'rcon');
	}
}

/** Whether the line is the server confirming something (it logs after "[Server thread/INFO]: "). */
const SAVE_OFF_DONE = /Automatic saving is now disabled|Saving is already turned off/;
const SAVE_ALL_DONE = /Saved the (game|world)/;

/** Reads a runner's log in order, so a line is matched once and none is dropped between waits. */
class LogWatcher {
	private pending: ReturnType<Subscription['nextBatch']> | null = null;
	private queue: ServerMessage[] = [];

	constructor(private sub: Subscription) {}

	/** One more message, or null after `ms` or when the runner closed. */
	private async next(ms: number) {
		if (!this.queue.length) {
			this.pending ??= this.sub.nextBatch(50);
			const batch = await Promise.race([
				this.pending,
				Bun.sleep(ms).then(() => 'timeout' as const)
			]);
			if (batch === 'timeout' || !batch) return batch === 'timeout' ? undefined : null;
			this.pending = null;
			this.queue.push(...batch);
		}
		return this.queue.shift();
	}

	/** Skips whatever is already logged (the replay of history), up to a quiet moment. */
	async settle(quietMs: number) {
		while (await this.next(quietMs)) continue;
	}

	/** True once a log line matching `pattern` arrives; false on timeout or when the runner ends. */
	async until(pattern: RegExp, timeoutMs: number) {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const msg = await this.next(Math.max(0, deadline - Date.now()));
			if (!msg) return false;
			if (msg.type === 'log' && pattern.test(msg.line)) return true;
		}
	}
}

/**
 * Runs `work` with the world's autosave paused and flushed to disk when the server is
 * running, so the files copied are consistent. Autosave is always switched back on.
 */
export async function withWorldSaved<T>(id: number, work: () => Promise<T>) {
	if (!(await isRunning(id))) return work();
	const sub = await subscribe(id);
	if (!sub) return work();

	const log = new LogWatcher(sub);
	try {
		// the replayed history can hold old confirmations; only what follows the commands counts
		await log.settle(timing.saveQuietMs);
		await sendLine(id, 'save-off');
		try {
			if (!(await log.until(SAVE_OFF_DONE, timing.saveOffMs)))
				throw new Error('The server did not confirm it paused saving');
			await sendLine(id, 'save-all flush');
			if (!(await log.until(SAVE_ALL_DONE, timing.saveAllMs)))
				throw new Error('The server did not finish saving the world');
			return await work();
		} finally {
			await sendLine(id, 'save-on');
		}
	} finally {
		sub.close();
	}
}
