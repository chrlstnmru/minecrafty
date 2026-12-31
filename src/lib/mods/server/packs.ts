import { and, eq } from 'drizzle-orm';

import type { ModSource } from '#lib/schemas/common.js';

import * as curseforge from '#lib/server/curseforge.js';
import { db } from '#lib/server/db/index.js';
import { installedMods } from '#lib/server/db/schema.js';
import { assertWritable } from '#lib/server/instance-jobs.js';
import { getInstance } from '#lib/server/instances.js';
import * as modrinth from '#lib/server/modrinth.js';
import { readInstanceProperties, setInstanceProperties } from '#lib/server/server-properties.js';

import {
	compatibleCurseForgeFiles,
	curseforgeSha1,
	curseforgeVersionChoice,
	parseCurseForgeId,
	resolveCurseForgeFile,
	searchCurseForge
} from './curseforge-mods';
import { removeRow, setServerPackRow } from './installed-mods';
import {
	compatibleVersions,
	pickFile,
	resolveVersion,
	resourcePackTarget,
	searchTarget,
	versionChoice
} from './mod-target';

// A server has a single resource pack, delivered to players by URL: the pack's Modrinth download
// address and sha1 go into server.properties, and nothing is stored on this host.

function instanceRow(instanceId: number) {
	const inst = getInstance(instanceId);
	if (!inst) throw new Error('Instance not found');
	return inst;
}

function currentRow(instanceId: number) {
	return db
		.select()
		.from(installedMods)
		.where(and(eq(installedMods.instanceId, instanceId), eq(installedMods.kind, 'resourcepack')))
		.get();
}

export async function search(
	instanceId: number,
	query: string,
	limit: number,
	source: ModSource = 'modrinth'
) {
	const target = resourcePackTarget(instanceRow(instanceId));
	return source === 'curseforge'
		? searchCurseForge(target, query, limit)
		: searchTarget(target, query, limit);
}

export async function listPackVersions(
	instanceId: number,
	projectId: string,
	source: ModSource = 'modrinth'
) {
	const target = resourcePackTarget(instanceRow(instanceId));
	return source === 'curseforge'
		? (await compatibleCurseForgeFiles(target, projectId)).map(curseforgeVersionChoice)
		: (await compatibleVersions(target, projectId)).map(versionChoice);
}

export type ServerPack = {
	pack: NonNullable<ReturnType<typeof currentRow>> | null;
	required: boolean;
	prompt: string;
	/** a pack URL is set in server.properties that this panel did not put there */
	externalUrl: string | null;
};

/** A plain string is a valid JSON text component, which is what the prompt expects. */
const toPrompt = (text: string) => (text ? JSON.stringify(text) : '');
const fromPrompt = (raw: string) => {
	if (!raw) return '';
	try {
		const parsed = JSON.parse(raw);
		return typeof parsed === 'string' ? parsed : raw;
	} catch {
		return raw;
	}
};

export function serverPack(instanceId: number): ServerPack {
	const props = readInstanceProperties(instanceId);
	const pack = currentRow(instanceId) ?? null;
	const url = props['resource-pack'] || null;
	return {
		pack,
		required: props['require-resource-pack'] === 'true',
		prompt: fromPrompt(props['resource-pack-prompt'] ?? ''),
		externalUrl: url && url !== pack?.url ? url : null
	};
}

/**
 * Points the server at a Modrinth or CurseForge resource pack. Takes effect the next time the
 * server starts. It waits on the provider, so the caller holds the instance: a page runs it as a
 * `write` job, and a modpack install does it as a step of its own job.
 */
export async function useAsServerPack(
	instanceId: number,
	projectId: string,
	versionId?: string,
	source: ModSource = 'modrinth'
) {
	const inst = instanceRow(instanceId);

	if (source === 'curseforge') {
		const file = await resolveCurseForgeFile(resourcePackTarget(inst), projectId, versionId);
		const url = file.downloadUrl ?? (await curseforge.getFileDownloadUrl(file.modId, file.id));
		if (!url || !url.startsWith('https://')) {
			throw new Error(
				'This CurseForge resource pack has third-party downloads disabled, so Minecraft clients cannot download it directly.'
			);
		}
		const sha1 = curseforgeSha1(file)?.toLowerCase() ?? '';
		setInstanceProperties(
			instanceId,
			{
				'resource-pack': url,
				'resource-pack-sha1': sha1
			},
			{ held: true }
		);
		const mod = await curseforge.getMod(parseCurseForgeId(projectId));
		const versionNumber = file.displayName || file.fileName;
		setServerPackRow(instanceId, {
			source: 'curseforge',
			projectId,
			versionId: String(file.id),
			title: mod.name || projectId,
			iconUrl: mod.logo?.thumbnailUrl ?? mod.logo?.url ?? null,
			versionNumber,
			file: '',
			url,
			hash: sha1,
			dependencyOf: null
		});
		return { title: mod.name || projectId, version: versionNumber };
	}

	const version = await resolveVersion(resourcePackTarget(inst), projectId, versionId);
	const file = pickFile(version, null);
	if (!file.url.startsWith('https://')) throw new Error('The pack has no public download URL');

	setInstanceProperties(
		instanceId,
		{
			'resource-pack': file.url,
			'resource-pack-sha1': file.hashes.sha1
		},
		{ held: true }
	);

	const [project] = await modrinth.getProjects([projectId]);
	setServerPackRow(instanceId, {
		source: 'modrinth',
		projectId,
		versionId: version.id,
		title: project?.title ?? projectId,
		iconUrl: project?.icon_url ?? null,
		versionNumber: version.version_number,
		file: '',
		url: file.url,
		hash: file.hashes.sha1,
		dependencyOf: null
	});
	return { title: project?.title ?? projectId, version: version.version_number };
}

export function setServerPackOptions(
	instanceId: number,
	options: { required: boolean; prompt: string }
) {
	instanceRow(instanceId);
	setInstanceProperties(instanceId, {
		'require-resource-pack': options.required,
		'resource-pack-prompt': toPrompt(options.prompt.trim())
	});
}

export function removePack(instanceId: number, rowId: number) {
	assertWritable(instanceId);
	const row = currentRow(instanceId);
	if (!row || row.id !== rowId) throw new Error('Not in use');
	setInstanceProperties(instanceId, { 'resource-pack': '', 'resource-pack-sha1': '' });
	removeRow(row.id);
}
