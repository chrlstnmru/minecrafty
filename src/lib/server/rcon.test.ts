import { afterEach, describe, expect, it } from 'vitest';

import { fakeRcon, stopFakeRcon } from '#test/fake-rcon.js';

import { closeAllRcon, rconCommand, RconError } from './rcon';

afterEach(() => {
	closeAllRcon();
	stopFakeRcon();
});

describe('rconCommand', () => {
	it('logs in, runs commands on one kept connection and returns each reply', async () => {
		const server = fakeRcon('secret', (c) => `ran: ${c}`);
		const target = { port: server.port, password: 'secret' };
		expect(await rconCommand(1, target, 'list')).toBe('ran: list');
		expect(await rconCommand(1, target, 'whitelist on')).toBe('ran: whitelist on');
		expect(server.received).toEqual(['list', 'whitelist on']);
		expect(server.connections).toBe(1);
	});

	it('gives each of several commands sent at once its own reply', async () => {
		const server = fakeRcon('pw', (c) => c.toUpperCase());
		const target = { port: server.port, password: 'pw' };
		const replies = await Promise.all(['a', 'b', 'c'].map((c) => rconCommand(1, target, c)));
		expect(replies).toEqual(['A', 'B', 'C']);
		expect(server.connections).toBe(1);
	});

	it('puts a reply split over several packets back together', async () => {
		const long = 'x'.repeat(10_000) + 'END';
		const { port } = fakeRcon('secret', () => long);
		expect(await rconCommand(1, { port, password: 'secret' }, 'whitelist list')).toBe(long);
	});

	it('handles an empty reply and keeps non-ASCII text intact', async () => {
		const empty = fakeRcon('secret', () => '');
		expect(await rconCommand(1, { port: empty.port, password: 'secret' }, 'save-all')).toBe('');
		const unicode = fakeRcon('secret', () => 'Jürgen, 日本語');
		expect(await rconCommand(2, { port: unicode.port, password: 'secret' }, 'list')).toBe(
			'Jürgen, 日本語'
		);
	});

	it('refuses a wrong password', async () => {
		const { port } = fakeRcon('secret', () => '');
		const error = await rconCommand(1, { port, password: 'nope' }, 'list').catch((e) => e);
		expect(error).toBeInstanceOf(RconError);
		expect(error.kind).toBe('auth');
	});

	it('reports a port nothing answers on, quickly', async () => {
		const error = await rconCommand(1, { port: 59999, password: 'x' }, 'list', 500).catch((e) => e);
		expect(error).toBeInstanceOf(RconError);
		// a closed port refuses at once; some sandboxes drop the packets instead, which times out
		expect(['refused', 'timeout']).toContain(error.kind);
	});

	it('drops a connection that timed out, and starts afresh next time', async () => {
		const silent = fakeRcon('pw', () => '', { silent: true });
		const error = await rconCommand(1, { port: silent.port, password: 'pw' }, 'list', 200).catch(
			(e) => e
		);
		expect(error).toBeInstanceOf(RconError);
		expect(error.kind).toBe('timeout');

		const server = fakeRcon('pw', () => 'ok');
		expect(await rconCommand(1, { port: server.port, password: 'pw' }, 'list')).toBe('ok');
	});

	it('connects again once the server has restarted', async () => {
		const first = fakeRcon('pw', () => 'first');
		const target = { port: first.port, password: 'pw' };
		expect(await rconCommand(1, target, 'list')).toBe('first');
		stopFakeRcon();
		await Bun.sleep(20);
		const second = fakeRcon('pw', () => 'second', { port: first.port });
		expect(await rconCommand(1, target, 'list')).toBe('second');
		expect(second.received).toEqual(['list']);
	});

	it('opens a new connection when the port or password changes', async () => {
		const a = fakeRcon('one', () => 'a');
		const b = fakeRcon('two', () => 'b');
		expect(await rconCommand(1, { port: a.port, password: 'one' }, 'list')).toBe('a');
		expect(await rconCommand(1, { port: b.port, password: 'two' }, 'list')).toBe('b');
	});

	it('keeps each instance on its own connection', async () => {
		const a = fakeRcon('pw', () => 'a');
		const b = fakeRcon('pw', () => 'b');
		expect(await rconCommand(1, { port: a.port, password: 'pw' }, 'list')).toBe('a');
		expect(await rconCommand(2, { port: b.port, password: 'pw' }, 'list')).toBe('b');
		expect(await rconCommand(1, { port: a.port, password: 'pw' }, 'list')).toBe('a');
		expect([a.connections, b.connections]).toEqual([1, 1]);
	});
});
