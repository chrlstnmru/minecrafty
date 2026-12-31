import { error, json } from '@sveltejs/kit';

import * as mods from '#lib/mods/server/mods.js';
import { record } from '#lib/server/audit.js';
import { requirePermission } from '#lib/server/auth.js';

import type { RequestHandler } from './$types';

const MAX_BYTES = 60 * 1024 * 1024;

// Accepts manually downloaded CurseForge jars for an install or update whose files have third-party
// downloads disabled; a remote function cannot carry large binary uploads.
export const POST: RequestHandler = async ({ params, request }) => {
	const instanceId = Number(params.id);
	requirePermission(instanceId, 'mods');

	const form = await request.formData();
	const kind = form.get('kind');
	if (kind !== 'install' && kind !== 'update') error(400, 'Invalid request');

	const versionIdRaw = form.get('versionId');
	const versionId =
		typeof versionIdRaw === 'string' && versionIdRaw.trim() ? versionIdRaw.trim() : undefined;

	const rawFiles = form.getAll('files');
	if (!rawFiles.length) error(400, 'Drop at least one jar file');

	let totalBytes = 0;
	const uploads: { name: string; bytes: Uint8Array }[] = [];
	for (const item of rawFiles) {
		if (!(item instanceof Blob)) error(400, 'Invalid file upload');
		totalBytes += item.size;
		if (totalBytes > MAX_BYTES)
			error(400, `Uploaded files are too large (limit ${MAX_BYTES / 1024 / 1024} MB)`);
		const name = item instanceof File && item.name ? item.name : 'upload.jar';
		uploads.push({ name, bytes: new Uint8Array(await item.arrayBuffer()) });
	}

	try {
		if (kind === 'install') {
			const projectId = form.get('projectId');
			if (typeof projectId !== 'string' || !projectId.trim()) error(400, 'Missing project id');
			const result = await mods.install(
				instanceId,
				projectId.trim(),
				versionId,
				'curseforge',
				uploads
			);
			record({
				action: 'mod.install',
				summary: `Installed ${result.installed.map((m) => `${m.title} ${m.version}`).join(', ')}`,
				instanceId
			});
			return json(result);
		}

		const modId = Number(form.get('modId'));
		if (!Number.isInteger(modId) || modId <= 0) error(400, 'Missing mod id');
		const title = mods.listInstalled(instanceId).find((m) => m.id === modId)?.title ?? 'a mod';
		const result = await mods.update(instanceId, modId, versionId, uploads);
		record({ action: 'mod.update', summary: `Updated ${title}`, instanceId });
		return json(result);
	} catch (e) {
		if (e && typeof e === 'object' && 'status' in e) throw e;
		error(400, e instanceof Error ? e.message : 'Could not install uploaded files');
	}
};
