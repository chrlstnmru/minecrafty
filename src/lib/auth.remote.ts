import { form, getRequestEvent } from '$app/server';
import { invalid, redirect } from '@sveltejs/kit';

import { loginSchema, setupSchema } from '#lib/schemas/auth.js';
import { record } from '#lib/server/audit.js';
import { endSession, setSessionCookie } from '#lib/server/auth.js';
import { completeSetup, signIn } from '#lib/server/authentication.js';

export const login = form(loginSchema, async ({ username, _password }) => {
	const result = await signIn({
		username,
		password: _password,
		address: getRequestEvent().getClientAddress()
	});
	if (!result.ok) {
		if (result.reason === 'throttled') {
			const minutes = Math.ceil(result.waitMs / 60_000);
			invalid(
				`Too many failed sign-ins. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}`
			);
		}
		record(
			{ action: 'auth.failed', summary: `Failed sign-in as ${username}` },
			{ id: null, name: 'Someone' }
		);
		invalid('Invalid username or password');
	}

	setSessionCookie(getRequestEvent().cookies, result.session);
	record(
		{ action: 'auth.login', summary: 'Signed in' },
		{ id: result.user.id, name: result.user.username }
	);
	redirect(303, '/');
});

export const setup = form(setupSchema, async ({ username, _password, _code }, issue) => {
	const result = await completeSetup({ username, password: _password, code: _code });
	if (!result.ok) {
		if (result.reason === 'already-setup') redirect(303, '/login');
		invalid(issue._code('That is not the setup code'));
	}

	record(
		{ action: 'auth.setup', summary: 'Created the owner account' },
		{ id: result.user.id, name: result.user.username }
	);
	setSessionCookie(getRequestEvent().cookies, result.session);
	redirect(303, '/');
});

export const logout = form(async () => {
	endSession(getRequestEvent().cookies);
	redirect(303, '/login');
});
