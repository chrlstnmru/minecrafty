import { mkdirSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useFakeRunner, type FakeRunner } from '#test/fake-runner.js';
import { makeInstance } from '#test/instance.js';

import * as I from './instances';

let fake: FakeRunner;

/** An instance whose start fails at once on the EULA, so reaching the start is visible without a JVM. */
function instance() {
	const row = makeInstance({ eulaAccepted: false });
	mkdirSync(I.serverDir(row.id), { recursive: true });
	writeFileSync(`${I.serverDir(row.id)}/server.jar`, '');
	return row.id;
}

beforeEach(() => {
	fake = useFakeRunner();
});

afterEach(() => {
	fake.restore();
});

describe('restartInstance', () => {
	it('waits for a slow stop to finish before starting again', async () => {
		fake.states = ['running', 'stopping', 'stopping', 'stopping', 'exited', null];
		await expect(I.restartInstance(instance())).rejects.toThrow(/EULA/);
		expect(fake.sent).toEqual([{ type: 'stop' }]);
		// the start was only tried after the runner reported the exit
		expect(fake.checks).toBeGreaterThanOrEqual(5);
	});

	it('gives up, without starting, when the server never stops', async () => {
		fake.states = ['running', 'stopping'];
		await expect(I.restartInstance(instance())).rejects.toThrow(/did not stop/);
	});

	it('just starts a server that is not running', async () => {
		fake.states = [null];
		await expect(I.restartInstance(instance())).rejects.toThrow(/EULA/);
		expect(fake.sent).toEqual([]);
	});
});
