import { and, eq, gt, lt } from 'drizzle-orm';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { dataDir } from './config';
import { db } from './db';
import { sessions, users } from './db/schema';
import { createAccount } from './user-admin';

// Kit-free authentication lifecycle: sign-in with in-memory throttling, first-run setup code,
// and database-backed session tokens (shared by SvelteKit cookies and the WebSocket hub).

export const SESSION_COOKIE = 'session';

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const WINDOW_MS = 15 * 60_000;
/** Failures allowed for one username from one address, then for one address over all usernames. */
const PAIR_LIMIT = 5;
const ADDRESS_LIMIT = 30;

export type SessionUser = Pick<typeof users.$inferSelect, 'id' | 'username' | 'role'>;
export type Session = { token: string; expiresAt: Date };

const DUMMY_HASH = await Bun.password.hash('dummy', 'argon2id');

const hashToken = (token: string) => new Bun.CryptoHasher('sha256').update(token).digest('hex');

export function hasUsers() {
	return db.select({ id: users.id }).from(users).limit(1).get() !== undefined;
}

/** Creates and stores a new session for `userId`, pruning expired sessions. */
function createSession(userId: number): Session {
	const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
	const expiresAt = new Date(Date.now() + SESSION_MS);
	db.delete(sessions).where(lt(sessions.expiresAt, new Date())).run();
	db.insert(sessions)
		.values({ id: hashToken(token), userId, expiresAt })
		.run();
	return { token, expiresAt };
}

/** Revokes a session token, if present. */
export function revokeSession(token: string | undefined) {
	if (!token) return;
	db.delete(sessions)
		.where(eq(sessions.id, hashToken(token)))
		.run();
}

/** The session token in a raw `Cookie` header, for requests that never reach Kit (WebSockets). */
export function sessionToken(cookieHeader: string | null): string | undefined {
	for (const part of cookieHeader?.split(';') ?? []) {
		const [name, ...value] = part.trim().split('=');
		if (name !== SESSION_COOKIE) continue;
		try {
			return decodeURIComponent(value.join('='));
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** Resolves a valid, unexpired session token to its user, or null. */
export function userFromToken(token: string | undefined): SessionUser | null {
	if (!token) return null;
	return (
		db
			.select({ id: users.id, username: users.username, role: users.role })
			.from(sessions)
			.innerJoin(users, eq(users.id, sessions.userId))
			.where(and(eq(sessions.id, hashToken(token)), gt(sessions.expiresAt, new Date())))
			.get() ?? null
	);
}

type Count = { failures: number; since: number };

const counts = new Map<string, Count>();
const pairKey = (address: string, username: string) => `${address}\n${username.toLowerCase()}`;

function liveCount(key: string, now: number) {
	const count = counts.get(key);
	if (count && now - count.since >= WINDOW_MS) {
		counts.delete(key);
		return undefined;
	}
	return count;
}

function bumpCount(key: string, now: number) {
	const count = liveCount(key, now) ?? { failures: 0, since: now };
	count.failures++;
	counts.set(key, count);
}

function blockedFor(address: string, username: string, now: number) {
	let wait = 0;
	for (const [key, limit] of [
		[pairKey(address, username), PAIR_LIMIT],
		[address, ADDRESS_LIMIT]
	] as const) {
		const count = liveCount(key, now);
		if (count && count.failures >= limit) wait = Math.max(wait, count.since + WINDOW_MS - now);
	}
	return wait;
}

function recordFailure(address: string, username: string, now: number) {
	bumpCount(pairKey(address, username), now);
	bumpCount(address, now);
	// drop what has run out, so guessing many usernames does not grow the map for ever
	if (counts.size > 10_000) for (const key of counts.keys()) liveCount(key, now);
}

export function resetLoginThrottle() {
	counts.clear();
}

export type SignInResult =
	| { ok: true; user: SessionUser; session: Session }
	| { ok: false; reason: 'throttled'; waitMs: number }
	| { ok: false; reason: 'invalid' };

/** Verifies credentials with per-pair and per-address throttling, opening a session on success. */
export async function signIn(params: {
	username: string;
	password: string;
	address: string;
	now?: number;
}): Promise<SignInResult> {
	const { username, password, address } = params;
	const now = params.now ?? Date.now();
	const waitMs = blockedFor(address, username, now);
	if (waitMs > 0) return { ok: false, reason: 'throttled', waitMs };

	const user = db.select().from(users).where(eq(users.username, username)).get();
	// verify against a dummy hash on unknown users so timing doesn't reveal them
	const ok = await Bun.password.verify(password, user?.passwordHash ?? DUMMY_HASH);
	if (!user || !ok) {
		recordFailure(address, username, now);
		return { ok: false, reason: 'invalid' };
	}

	// a good password clears that username's count; the address count stays, since it spans usernames
	counts.delete(pairKey(address, username));
	return {
		ok: true,
		user: { id: user.id, username: user.username, role: user.role },
		session: createSession(user.id)
	};
}

export const setupTokenFile = () => join(dataDir, 'setup-token.txt');

/** Typing the code may add spaces or dashes, or change the case. */
const normalizeCode = (code: string) => code.replace(/[\s-]/g, '').toLowerCase();

/** The current setup code, made on first use and kept across restarts until setup is done. */
export function setupToken() {
	const file = setupTokenFile();
	if (existsSync(file)) return readFileSync(file, 'utf8').trim();
	const hex = Buffer.from(crypto.getRandomValues(new Uint8Array(10))).toString('hex');
	const code = hex.match(/.{4}/g)!.join('-');
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(file, code + '\n', { mode: 0o600 });
	return code;
}

function checkSetupToken(given: string) {
	const want = Buffer.from(normalizeCode(setupToken()));
	const got = Buffer.from(normalizeCode(given));
	return got.length === want.length && timingSafeEqual(got, want);
}

export function clearSetupToken() {
	rmSync(setupTokenFile(), { force: true });
}

/** Prints the setup code where whoever installed the panel will look: the console or service log. */
export function announceSetupToken() {
	const code = setupToken();
	console.log(
		[
			'',
			'  Minecrafty is not set up yet. Open /setup and enter this setup code:',
			'',
			`      ${code}`,
			'',
			`  It is also in ${setupTokenFile()}`,
			''
		].join('\n')
	);
}

export type SetupResult =
	| { ok: true; user: SessionUser; session: Session }
	| { ok: false; reason: 'already-setup' | 'bad-code' };

/** Validates the one-time setup code, creates the owner account, clears the code, and opens a session. */
export async function completeSetup(params: {
	username: string;
	password: string;
	code: string;
}): Promise<SetupResult> {
	if (hasUsers()) return { ok: false, reason: 'already-setup' };
	if (!checkSetupToken(params.code)) return { ok: false, reason: 'bad-code' };

	const user = await createAccount(params.username, params.password, 'owner');
	clearSetupToken();
	return {
		ok: true,
		user: { id: user.id, username: user.username, role: user.role },
		session: createSession(user.id)
	};
}
