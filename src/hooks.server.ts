import { building, dev } from '$app/env';
import { getRequestEvent } from '$app/server';
import { redirect } from '@sveltejs/kit';
import { sequence, type Handle, type ServerInit } from '@sveltejs/kit/hooks';

import { sweepUploads } from '#lib/files/server/uploads.js';
import { serveSocketsForDev, serveSocketsWithBun } from '#lib/realtime/server/serve.js';
import { pruneAudit, setActorProvider } from '#lib/server/audit.js';
import { userFromCookies } from '#lib/server/auth.js';
import { announceSetupToken, hasUsers } from '#lib/server/authentication.js';
import { restartBackground } from '#lib/server/background.js';
import { recoverInterruptedJobs } from '#lib/server/instance-jobs.js';
import { autoStartInstances } from '#lib/server/instances.js';
import { startScheduler } from '#lib/server/schedules.js';
import { addSecurityHeaders } from '#lib/server/security-headers.js';
import { startUpdateChecks } from '#lib/server/self-update.js';
import { startStats } from '#lib/server/stats.js';

const PUBLIC = ['/login', '/setup'];

// uploads (the file manager) need a large request limit, so only signed-in users may send a body
// that is big or of unknown length; everyone else gets a small cap before anything reads it
const ANONYMOUS_BODY_LIMIT = 64 * 1024;

const securityHeaders: Handle = async ({ event, resolve }) => {
	const response = await resolve(event);
	addSecurityHeaders(response.headers);
	return response;
};

// preloading every font would fetch all its subsets; the Latin one is on every page
const preloadFont: Handle = ({ event, resolve }) =>
	resolve(event, {
		preload: ({ type, path }) => type !== 'font' || path.includes('urbanist-latin-wght')
	});

const handleAccess: Handle = async ({ event, resolve }) => {
	const { pathname } = event.url;

	const { method, headers } = event.request;
	if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
		const length = headers.get('content-length');
		if (
			(length === null || Number(length) > ANONYMOUS_BODY_LIMIT) &&
			!userFromCookies(event.cookies)
		)
			return new Response('Payload too large', { status: 413 });
	}

	// remote functions (login, setup, ...) enforce their own access rules
	if (event.isRemoteRequest) {
		event.locals.user = userFromCookies(event.cookies);
		return resolve(event);
	}

	const isPublic = PUBLIC.includes(pathname);

	// first run: nothing works until the owner account exists
	if (!hasUsers()) {
		if (pathname !== '/setup') redirect(303, '/setup');
		return resolve(event);
	}

	event.locals.user = userFromCookies(event.cookies);

	if (!event.locals.user && !isPublic) redirect(303, '/login');
	if (event.locals.user && isPublic) redirect(303, '/');
	if (pathname === '/setup') redirect(303, '/login');

	return resolve(event);
};

export const handle = sequence(preloadFont, securityHeaders, handleAccess);

export const init: ServerInit = () => {
	// the build analyses the app by running it; never start servers (or touch the data dir) then
	if (building) return;
	if (dev) serveSocketsForDev();
	else serveSocketsWithBun();
	// who an audit entry is by: the signed-in user of the request being handled
	setActorProvider(() => {
		const user = getRequestEvent().locals.user;
		return user ? { id: user.id, name: user.username } : null;
	});
	if (!hasUsers()) announceSetupToken();
	recoverInterruptedJobs();
	sweepUploads();
	restartBackground((onStop) => {
		pruneAudit();
		const prune = setInterval(pruneAudit, 24 * 60 * 60 * 1000).unref();
		onStop(() => clearInterval(prune));
		// scheduled tasks run from here on, once a minute
		onStop(startScheduler());
		// CPU, memory, players and folder sizes, for the dashboard
		onStop(startStats());
		// a newer Minecrafty release, shown to the owner; nothing is installed unless they ask
		onStop(startUpdateChecks());
	});
	// don't hold up the panel while Java servers boot
	void autoStartInstances();
	// On SIGTERM or SIGINT the adapter stops taking requests, then waits for the process to end on
	// its own; the timers above would keep it alive for good (systemd then kills it after 90 s).
	// Game servers run in their own runner processes and keep going.
	process.once('sveltekit:shutdown', () => process.exit(0));
};
