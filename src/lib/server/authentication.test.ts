import { eq } from 'drizzle-orm';
import { existsSync, readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';

import * as Auth from './authentication';
import { db } from './db';
import { sessions, users } from './db/schema';
import { createAccount } from './user-admin';

const MINUTE = 60_000;

beforeEach(() => {
	db.delete(sessions).run();
	db.delete(users).run();
	Auth.resetLoginThrottle();
	Auth.clearSetupToken();
});

describe('completeSetup and setup code', () => {
	it('generates and persists a setup code until cleared', () => {
		const code = Auth.setupToken();
		expect(code).toMatch(/^[0-9a-f]{4}(-[0-9a-f]{4}){4}$/);
		expect(readFileSync(Auth.setupTokenFile(), 'utf8').trim()).toBe(code);
		expect(Auth.setupToken()).toBe(code);
		Auth.clearSetupToken();
		expect(existsSync(Auth.setupTokenFile())).toBe(false);
		expect(Auth.setupToken()).not.toBe(code);
	});

	it('rejects a wrong setup code and accepts normalized spacing, dashes, and case', async () => {
		const code = Auth.setupToken();
		const wrong = code.slice(0, -1) + (code.endsWith('0') ? '1' : '0');
		expect(
			await Auth.completeSetup({ username: 'owner', password: 'secret-password', code: wrong })
		).toEqual({ ok: false, reason: 'bad-code' });
		expect(Auth.hasUsers()).toBe(false);

		const res = await Auth.completeSetup({
			username: 'owner',
			password: 'secret-password',
			code: ` ${code.toUpperCase().replaceAll('-', ' ')} `
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.user).toMatchObject({ username: 'owner', role: 'owner' });
		expect(Auth.hasUsers()).toBe(true);
		expect(existsSync(Auth.setupTokenFile())).toBe(false);
		expect(Auth.userFromToken(res.session.token)).toEqual(res.user);
	});

	it('refuses setup once any user exists', async () => {
		const code = Auth.setupToken();
		await createAccount('owner', 'secret-password', 'owner');
		expect(
			await Auth.completeSetup({ username: 'other', password: 'secret-password', code })
		).toEqual({ ok: false, reason: 'already-setup' });
	});
});

describe('signIn, sessions, and throttling', () => {
	it('signs in valid users, resolves sessions from tokens and raw Cookie headers, and revokes on logout', async () => {
		await createAccount('alex', 'good-password', 'owner');
		const bad = await Auth.signIn({
			username: 'alex',
			password: 'wrong-password',
			address: '10.0.0.1'
		});
		expect(bad).toEqual({ ok: false, reason: 'invalid' });

		const good = await Auth.signIn({
			username: 'alex',
			password: 'good-password',
			address: '10.0.0.1'
		});
		expect(good.ok).toBe(true);
		if (!good.ok) return;
		expect(Auth.userFromToken(good.session.token)).toEqual(good.user);
		expect(
			Auth.sessionToken(`foo=1; ${Auth.SESSION_COOKIE}=${encodeURIComponent(good.session.token)}`)
		).toBe(good.session.token);

		Auth.revokeSession(good.session.token);
		expect(Auth.userFromToken(good.session.token)).toBeNull();
	});

	it('rejects expired sessions and prunes them when a new session is created', async () => {
		const user = await createAccount('alex', 'good-password', 'owner');
		db.insert(sessions)
			.values({ id: 'expired-hash', userId: user.id, expiresAt: new Date(Date.now() - 1000) })
			.run();
		const res = await Auth.signIn({
			username: 'alex',
			password: 'good-password',
			address: '10.0.0.1'
		});
		expect(res.ok).toBe(true);
		expect(db.select().from(sessions).where(eq(sessions.id, 'expired-hash')).get()).toBeUndefined();
	});

	it('blocks the 5th failure for one (address, username) pair for 15 minutes without blocking others', async () => {
		await createAccount('alex', 'good-password', 'owner');
		for (let i = 0; i < 4; i++) {
			expect(
				await Auth.signIn({ username: 'alex', password: 'bad', address: '10.0.0.1', now: 0 })
			).toEqual({ ok: false, reason: 'invalid' });
		}
		// 5th failure records the limit
		expect(
			await Auth.signIn({ username: 'alex', password: 'bad', address: '10.0.0.1', now: 0 })
		).toEqual({ ok: false, reason: 'invalid' });

		expect(
			await Auth.signIn({
				username: 'ALEX',
				password: 'good-password',
				address: '10.0.0.1',
				now: MINUTE
			})
		).toEqual({ ok: false, reason: 'throttled', waitMs: 14 * MINUTE });

		// other username or address is unaffected
		expect(
			await Auth.signIn({
				username: 'alex',
				password: 'good-password',
				address: '10.0.0.2',
				now: MINUTE
			})
		).toMatchObject({ ok: true });

		// after 15 minutes the window expires
		expect(
			await Auth.signIn({
				username: 'alex',
				password: 'good-password',
				address: '10.0.0.1',
				now: 15 * MINUTE
			})
		).toMatchObject({ ok: true });
	});

	it('clears the username count on success while keeping the per-address limit across usernames', async () => {
		await createAccount('alex', 'good-password', 'owner');
		for (let i = 0; i < 4; i++)
			await Auth.signIn({ username: 'alex', password: 'bad', address: '10.0.0.1', now: 0 });
		expect(
			await Auth.signIn({
				username: 'alex',
				password: 'good-password',
				address: '10.0.0.1',
				now: 0
			})
		).toMatchObject({ ok: true });
		for (let i = 0; i < 4; i++)
			await Auth.signIn({ username: 'alex', password: 'bad', address: '10.0.0.1', now: 0 });
		expect(
			await Auth.signIn({
				username: 'alex',
				password: 'good-password',
				address: '10.0.0.1',
				now: 0
			})
		).toMatchObject({ ok: true });

		// 22 more failures on other usernames bring address total to 30
		for (let i = 0; i < 22; i++)
			await Auth.signIn({ username: `user${i}`, password: 'bad', address: '10.0.0.1', now: 0 });
		expect(
			await Auth.signIn({
				username: 'alex',
				password: 'good-password',
				address: '10.0.0.1',
				now: 0
			})
		).toMatchObject({ ok: false, reason: 'throttled' });
	}, 15_000);
});
