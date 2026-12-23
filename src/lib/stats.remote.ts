import { query } from '$app/server';

import { requireUser } from '#lib/server/auth.js';
import { overviewFor, statsFor } from '#lib/server/stats.js';

/** The host's and each server's numbers as they are now; the `stats` feed keeps them current. */
export const statsNow = query(async () => statsFor(requireUser()));

/** The last backup and the next scheduled task across the servers the user may see. */
export const overviewNow = query(() => overviewFor(requireUser()));
