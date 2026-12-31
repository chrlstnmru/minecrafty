import { command, query } from '$app/server';
import * as v from 'valibot';

import { record } from '#lib/server/audit.js';
import { requireOwner, requireUser } from '#lib/server/auth.js';
import * as curseforge from '#lib/server/curseforge.js';
import { userFacing } from '#lib/server/http.js';

/** Whether CurseForge is ready to use, without revealing the key. */
export const hasCurseForgeKey = query(() => {
	requireUser();
	return curseforge.curseForgeKeyStatus().configured;
});

/** Owner view of CurseForge key status (settings vs environment fallback). */
export const curseforgeKeyInfo = query(() => {
	requireOwner();
	return curseforge.curseForgeKeyStatus();
});

export const saveCurseForgeKey = command(
	v.object({ key: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256)) }),
	async ({ key }) => {
		requireOwner();
		await userFacing(async () => curseforge.setCurseForgeKey(key));
		record({ action: 'panel.curseforge-key', summary: 'Updated the CurseForge API key' });
		await Promise.all([curseforgeKeyInfo().refresh(), hasCurseForgeKey().refresh()]);
	}
);

export const clearCurseForgeKey = command(async () => {
	requireOwner();
	curseforge.clearCurseForgeKey();
	record({ action: 'panel.curseforge-key', summary: 'Cleared the CurseForge API key' });
	await Promise.all([curseforgeKeyInfo().refresh(), hasCurseForgeKey().refresh()]);
});

/** Tests a candidate key or, when omitted, the currently configured key. */
export const testCurseForgeKey = command(
	v.object({ key: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(256))) }),
	async ({ key }) => {
		requireOwner();
		await userFacing(() => curseforge.testApiKey(key || undefined));
	}
);
