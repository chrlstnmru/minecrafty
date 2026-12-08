import { and, eq } from 'drizzle-orm';
import { join } from 'node:path';

import { db } from '#lib/server/db/index.js';
import { installedMods } from '#lib/server/db/schema.js';
import { assertWritable } from '#lib/server/instance-jobs.js';
import { getInstance, serverDir } from '#lib/server/instances.js';
import * as modrinth from '#lib/server/modrinth.js';
import { readProperties, setProperties } from '#lib/server/server-properties.js';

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

const propsFile = (instanceId: number) => join(serverDir(instanceId), 'server.properties');

function currentRow(instanceId: number) {
	return db
		.select()
		.from(installedMods)
		.where(and(eq(installedMods.instanceId, instanceId), eq(installedMods.kind, 'resourcepack')))
		.get();
}

export async function search(instanceId: number, query: string, limit: number) {
	return searchTarget(resourcePackTarget(instanceRow(instanceId)), query, limit);
}

export async function listPackVersions(instanceId: number, projectId: string) {
	return (await compatibleVersions(resourcePackTarget(instanceRow(instanceId)), projectId)).map(
		versionChoice
	);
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
	const props = readProperties(propsFile(instanceId));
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
 * Points the server at a Modrinth resource pack. Takes effect the next time the server starts. It
 * waits on Modrinth, so the caller holds the instance: a page runs it as a `write` job, and a modpack
 * install does it as a step of its own job.
 */
export async function useAsServerPack(instanceId: number, projectId: string, versionId?: string) {
	const inst = instanceRow(instanceId);
	const version = await resolveVersion(resourcePackTarget(inst), projectId, versionId);
	const file = pickFile(version, null);
	if (!file.url.startsWith('https://')) throw new Error('The pack has no public download URL');

	setProperties(propsFile(instanceId), {
		'resource-pack': file.url,
		'resource-pack-sha1': file.hashes.sha1
	});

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
	assertWritable(instanceId);
	setProperties(propsFile(instanceId), {
		'require-resource-pack': options.required,
		'resource-pack-prompt': toPrompt(options.prompt.trim())
	});
}

export function removePack(instanceId: number, rowId: number) {
	assertWritable(instanceId);
	const row = currentRow(instanceId);
	if (!row || row.id !== rowId) throw new Error('Not in use');
	setProperties(propsFile(instanceId), { 'resource-pack': '', 'resource-pack-sha1': '' });
	removeRow(row.id);
}
