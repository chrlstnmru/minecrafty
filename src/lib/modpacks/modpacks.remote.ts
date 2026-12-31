import { form, query } from '$app/server';
import { invalid } from '@sveltejs/kit';
import * as v from 'valibot';

import * as modpacks from '#lib/modpacks/server/modpacks.js';
import { modSourceSchema, projectIdSchema } from '#lib/schemas/common.js';
import { importModpackSchema } from '#lib/schemas/modpack.js';
import { record } from '#lib/server/audit.js';
import { requirePanel } from '#lib/server/auth.js';
import { userFacing } from '#lib/server/http.js';
import { portConflict } from '#lib/server/instances.js';

export const searchModpacks = query(
	v.object({
		query: v.pipe(v.string(), v.maxLength(100)),
		limit: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)),
		source: v.optional(modSourceSchema, 'modrinth')
	}),
	async ({ query, limit, source }) => {
		requirePanel('instances.create');
		return userFacing(() => modpacks.searchModpacks(query.trim(), limit, source));
	}
);

export const modpackVersions = query(
	v.object({
		projectId: projectIdSchema,
		source: v.optional(modSourceSchema, 'modrinth')
	}),
	async ({ projectId, source }) => {
		requirePanel('instances.create');
		return userFacing(() => modpacks.listModpackVersions(projectId, source));
	}
);

/** Downloads (and caches) the pack to read it, so this can take a few seconds for a large one. */
export const modpackPreview = query(
	v.object({
		versionId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
		source: v.optional(modSourceSchema, 'modrinth'),
		projectId: v.optional(projectIdSchema)
	}),
	async ({ versionId, source, projectId }) => {
		requirePanel('instances.create');
		return userFacing(() => modpacks.previewModpack(versionId, source, projectId));
	}
);

/** Creates the instance at once; the install itself carries on in the background. */
export const importModpack = form(importModpackSchema, async (data, issue) => {
	requirePanel('instances.create');
	try {
		const row = await modpacks.startImport(data);
		record({
			action: 'instance.create',
			summary: `Created the server from the modpack ${row.packName ?? data.name}`,
			instanceId: row.id
		});
	} catch (e) {
		const port = portConflict(e);
		if (port) invalid(issue.port(port));
		invalid(e instanceof Error ? e.message : 'Could not import the modpack');
	}
});
