import type { Cookies } from '@sveltejs/kit';

import { getRequestEvent } from '$app/server';
import { error } from '@sveltejs/kit';

import type { InstancePermission, PanelPermission } from '#lib/roles/permissions.js';

import { can, canSee, check } from '#lib/roles/server/access.js';

import {
	revokeSession,
	SESSION_COOKIE,
	userFromToken,
	type Session,
	type SessionUser
} from './authentication';

// SvelteKit cookie and request-guard adapter over server/authentication.ts.

export { type SessionUser } from './authentication';

/**
 * Kit marks cookies Secure everywhere but http://localhost, and a browser drops a Secure cookie sent
 * over plain http, so signing in at http://<lan-ip>:3000 would never stick. Secure only over https.
 */
const cookieOptions = () => ({
	path: '/',
	httpOnly: true,
	sameSite: 'lax' as const,
	secure: getRequestEvent().url.protocol === 'https:'
});

export function setSessionCookie(cookies: Cookies, session: Session) {
	cookies.set(SESSION_COOKIE, session.token, { ...cookieOptions(), expires: session.expiresAt });
}

export function endSession(cookies: Cookies) {
	revokeSession(cookies.get(SESSION_COOKIE));
	cookies.delete(SESSION_COOKIE, cookieOptions());
}

export function userFromCookies(cookies: Cookies): SessionUser | null {
	return userFromToken(cookies.get(SESSION_COOKIE));
}

/** Any signed-in user; for what is not tied to one instance. */
export function requireUser() {
	const { locals } = getRequestEvent();
	if (!locals.user) error(401, 'Not signed in');
	return locals.user;
}

/** Guards one instance: unseen instances are 404, seen but not allowed is 403. */
export function requirePermission(instanceId: number, needed: InstancePermission) {
	const user = requireUser();
	const result = check(user, instanceId, needed);
	if (result === 'unknown') error(404, 'Instance not found');
	if (result === 'denied') error(403, 'You do not have permission to do that');
	return user;
}

/** Any permission on the instance is enough to see it; one the user cannot see is 404. */
export function requireInstance(instanceId: number) {
	const user = requireUser();
	if (!canSee(user, instanceId)) error(404, 'Instance not found');
	return user;
}

/** A panel-wide permission: creating instances, managing users and roles. */
export function requirePanel(needed: PanelPermission) {
	const user = requireUser();
	if (!can(user, needed)) error(403, 'You do not have permission to do that');
	return user;
}

/** What only the owner may do. */
export function requireOwner() {
	const { locals } = getRequestEvent();
	if (!locals.user) error(401, 'Not signed in');
	if (locals.user.role !== 'owner') error(403, 'Owner only');
	return locals.user;
}
