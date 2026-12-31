import { error, json } from '@sveltejs/kit';

import { supplyPendingFiles } from '#lib/modpacks/server/pending-files.js';
import { record } from '#lib/server/audit.js';
import { requirePermission } from '#lib/server/auth.js';

import type { RequestHandler } from './$types';

const MAX_BYTES = 60 * 1024 * 1024;

// Accepts manually downloaded CurseForge jars for a modpack install/update paused in `needs_files`.
export const POST: RequestHandler = async ({ params, request }) => {
	const instanceId = Number(params.id);
	requirePermission(instanceId, 'modpack');

	const form = await request.formData();
	const rawFiles = form.getAll('files');
	if (!rawFiles.length) error(400, 'Drop at least one file');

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
		const result = await supplyPendingFiles(instanceId, uploads);
		record({
			action: 'modpack.manual-upload',
			summary: `Uploaded ${result.supplied.length} manual CurseForge modpack ${result.supplied.length === 1 ? 'file' : 'files'}`,
			instanceId
		});
		return json(result);
	} catch (e) {
		if (e && typeof e === 'object' && 'status' in e) throw e;
		error(400, e instanceof Error ? e.message : 'Could not save uploaded files');
	}
};
