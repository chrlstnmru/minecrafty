import { eq } from 'drizzle-orm';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { LaunchSpec, ServerMessage } from '#runner/protocol.js';

import { fakeRcon, stopFakeRcon } from '#test/fake-rcon.js';
import { useFakeRunner, type FakeRunner } from '#test/fake-runner.js';
import { makeInstance } from '#test/instance.js';

import { instanceDir } from './config';
import { db } from './db';
import { instances } from './db/schema';
import * as live from './live-server';

let fake: FakeRunner | null = null;
const spawned: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
	fake?.restore();
	fake = null;
	live.setRunnerTransport(null);
	live.closeRcon();
	stopFakeRcon();
	for (const proc of spawned.splice(0)) {
		try {
			proc.kill('SIGKILL');
		} catch {
			// already exited
		}
		await proc.exited;
	}
});

describe('live-server with in-memory runner adapter', () => {
	it('reports running for starting, running, and stopping, and false for exited or absent', async () => {
		fake = useFakeRunner();
		fake.states = ['running', 'stopping', 'exited', null];
		expect(await live.isRunning(1)).toBe(true);
		expect(await live.isRunning(1)).toBe(true);
		expect(await live.isRunning(1)).toBe(false);
		expect(await live.isRunning(1)).toBe(false);
	});

	it('forwards console lines, stop, and kill through the runner port', async () => {
		fake = useFakeRunner();
		fake.running = true;
		await live.sendLine(1, 'say hi');
		await live.stop(1);
		await live.kill(1);
		expect(fake.sent).toEqual([
			{ type: 'stdin', line: 'say hi' },
			{ type: 'stop' },
			{ type: 'kill' }
		]);
	});

	it('waitForExit resolves true once exited and false after timeout', async () => {
		fake = useFakeRunner({ stopTimeoutMs: 60, stopPollMs: 5 });
		fake.states = ['running', 'stopping', 'exited'];
		expect(await live.waitForExit(1)).toBe(true);

		fake = useFakeRunner({ stopTimeoutMs: 40, stopPollMs: 5 });
		fake.states = ['running', 'stopping'];
		expect(await live.waitForExit(1)).toBe(false);
	});

	it('withWorldSaved runs directly when stopped and turns autosave back on if work throws', async () => {
		fake = useFakeRunner();
		expect(await live.withWorldSaved(1, async () => 'done')).toBe('done');
		expect(fake.stdin).toEqual([]);

		fake.running = true;
		fake.reply = {
			'save-off': '[12:00:00] [Server thread/INFO]: Saving is already turned off',
			'save-all flush': '[12:00:01] [Server thread/INFO]: Saved the world'
		};
		await expect(
			live.withWorldSaved(1, async () => {
				throw new Error('copy failed');
			})
		).rejects.toThrow('copy failed');
		expect(fake.stdin).toEqual(['save-off', 'save-all flush', 'save-on']);
	});

	it('rcon reports missing config, returns replies, and wraps transport failures cleanly', async () => {
		const id = makeInstance().id;
		await expect(live.rcon(id, 'list')).rejects.toMatchObject({ kind: 'no-rcon' });

		const server = fakeRcon('pw', (c) => `reply:${c}`);
		db.update(instances)
			.set({ rconPort: server.port, rconPassword: 'pw' })
			.where(eq(instances.id, id))
			.run();
		expect(await live.rcon(id, 'list')).toBe('reply:list');

		const silent = fakeRcon('pw', () => '', { silent: true });
		db.update(instances)
			.set({ rconPort: silent.port, rconPassword: 'pw' })
			.where(eq(instances.id, id))
			.run();
		await expect(live.rcon(id, 'list', 100)).rejects.toMatchObject({
			kind: 'rcon',
			message: expect.stringMatching(/not answering yet/)
		});
	});
});

describe('live-server over the real runner socket seam', () => {
	const runnerEntry = resolve(process.cwd(), 'runner/main.ts');

	it('cleans up a stale runner.pid when no socket is listening', async () => {
		const id = makeInstance().id;
		const dir = instanceDir(id);
		mkdirSync(dir, { recursive: true });
		const pidFile = join(dir, 'runner.pid');
		writeFileSync(pidFile, '999999');

		expect(await live.status(id)).toBeNull();
		expect(existsSync(pidFile)).toBe(false);
	});

	it('speaks the wire protocol with runner/main.ts: status, subscribe, resume, stdin, and stop', async () => {
		const id = makeInstance().id;
		const dir = instanceDir(id);
		mkdirSync(dir, { recursive: true });

		// tiny fake server process: logs readiness, echoes stdin lines, exits cleanly on "stop"
		const script = [
			'console.log("ready");',
			'const dec = new TextDecoder();',
			'let buf = "";',
			'for await (const chunk of Bun.stdin.stream()) {',
			'  buf += dec.decode(chunk, { stream: true });',
			'  const lines = buf.split(/\\r?\\n/);',
			'  buf = lines.pop() ?? "";',
			'  for (const line of lines) {',
			'    if (line === "stop") { console.log("bye"); process.exit(0); }',
			'    console.log("echo:" + line);',
			'  }',
			'}'
		].join('\n');

		const spec: LaunchSpec = { command: process.execPath, args: ['-e', script], cwd: dir };
		writeFileSync(join(dir, 'launch.json'), JSON.stringify(spec));

		const proc = Bun.spawn([process.execPath, runnerEntry, dir, String(id)], {
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe'
		});
		spawned.push(proc);

		let current = await live.status(id);
		for (let i = 0; !current && i < 40; i++) {
			await Bun.sleep(50);
			current = await live.status(id);
		}
		expect(current).toMatchObject({ state: 'running', exitCode: null });
		expect(await live.isRunning(id)).toBe(true);

		const sub = await live.subscribe(id);
		expect(sub).not.toBeNull();
		const seen: ServerMessage[] = [];
		const readUntil = async (
			s: NonNullable<typeof sub>,
			pred: (msgs: ServerMessage[]) => boolean
		) => {
			const deadline = Date.now() + 3000;
			while (Date.now() < deadline && !pred(seen)) {
				const batch = await s.nextBatch(20);
				if (!batch) break;
				seen.push(...batch);
			}
		};

		await readUntil(sub!, (m) => m.some((x) => x.type === 'log' && x.line === 'ready'));
		expect(await live.sendLine(id, 'ping')).toBe(true);
		await readUntil(sub!, (m) => m.some((x) => x.type === 'log' && x.line === 'echo:ping'));

		// resume from the last seq of the same run skips earlier lines
		const lastSeq = Math.max(...seen.filter((m) => m.type === 'log').map((m) => m.seq));
		const resumed = await live.subscribe(id, { after: lastSeq, run: current!.startedAt });
		expect(resumed).not.toBeNull();
		expect(await live.sendLine(id, 'second')).toBe(true);
		const resumedMsgs: ServerMessage[] = [];
		const deadline = Date.now() + 3000;
		while (
			Date.now() < deadline &&
			!resumedMsgs.some((x) => x.type === 'log' && x.line === 'echo:second')
		) {
			const batch = await resumed!.nextBatch(20);
			if (!batch) break;
			resumedMsgs.push(...batch);
		}
		expect(resumedMsgs.filter((m) => m.type === 'log').map((m) => m.line)).toEqual(['echo:second']);

		sub!.close();
		resumed!.close();

		expect(await live.stop(id)).toBe(true);
		expect(await live.waitForExit(id)).toBe(true);
		expect(await live.isRunning(id)).toBe(false);
	});
});
