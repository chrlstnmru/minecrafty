import type { ClientMessage, RunnerState, RunnerStatus, ServerMessage } from '#runner/protocol.js';

import {
	closeRcon,
	setRunnerTransport,
	type LiveServerTiming,
	type RunnerTransport
} from '#lib/server/live-server.js';

// In-memory runner adapter for tests. Installs at live-server's runner port so tests exercise
// live-server directly without vi.mock or global timing mutations.

const FAST_TIMING: LiveServerTiming = {
	stopTimeoutMs: 200,
	stopPollMs: 5,
	saveQuietMs: 30,
	saveOffMs: 300,
	saveAllMs: 300
};

export type FakeRunner = {
	running: boolean;
	/** Optional state per status check (last entry repeats); overrides `running` when non-empty. */
	states: (RunnerState | null)[];
	checks: number;
	sent: ClientMessage[];
	/** Convenience list of stdin lines sent through `sendLine`. */
	readonly stdin: string[];
	/** Console lines replayed when a subscriber attaches. */
	history: string[];
	/** Automatic log reply emitted after a matching stdin line arrives. */
	reply: Record<string, string | null>;
	/** Called on every `status` check. */
	onStatus: (() => void) | null;
	/** Pushes a live log line to the active subscriber, if any. */
	push(line: string): void;
	/** Restores the real Unix-socket runner adapter and closes kept RCON sessions. */
	restore(): void;
};

/** Installs a fresh in-memory runner adapter on `live-server` with fast test timings. */
export function useFakeRunner(timing: LiveServerTiming = FAST_TIMING): FakeRunner {
	let emit: ((line: string) => void) | null = null;

	const fake: FakeRunner = {
		running: false,
		states: [],
		checks: 0,
		sent: [],
		get stdin() {
			return this.sent.filter((m) => m.type === 'stdin').map((m) => m.line);
		},
		history: [],
		reply: {},
		onStatus: null,
		push(line) {
			emit?.(line);
		},
		restore() {
			emit = null;
			setRunnerTransport(null);
			closeRcon();
		}
	};

	const adapter: RunnerTransport = {
		async status(): Promise<RunnerStatus | null> {
			fake.onStatus?.();
			if (fake.states.length) {
				const state = fake.states[Math.min(fake.checks++, fake.states.length - 1)];
				return state ? { state, pid: 1, startedAt: 1, exitCode: null } : null;
			}
			fake.checks++;
			return fake.running ? { state: 'running', pid: 1, startedAt: 0, exitCode: null } : null;
		},

		async send(_dir, _id, msg) {
			fake.sent.push(msg);
			if (msg.type === 'stdin') {
				const answer = fake.reply[msg.line];
				if (answer) setTimeout(() => emit?.(answer), 10);
			}
			return true;
		},

		async subscribe() {
			if (!fake.running && !fake.states.length) return null;
			let seq = 0;
			const queue: ServerMessage[] = fake.history.map((line) => ({
				type: 'log',
				seq: ++seq,
				line
			}));
			let wake: (() => void) | null = null;
			let closed = false;
			emit = (line) => {
				queue.push({ type: 'log', seq: ++seq, line });
				wake?.();
			};
			return {
				async nextBatch() {
					while (!queue.length) {
						if (closed) return null;
						await new Promise<void>((resolve) => (wake = resolve));
						wake = null;
					}
					return queue.splice(0);
				},
				close() {
					closed = true;
					emit = null;
					wake?.();
				}
			};
		}
	};

	setRunnerTransport(adapter, timing);
	return fake;
}
