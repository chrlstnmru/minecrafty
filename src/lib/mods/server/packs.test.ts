import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { serverDir } from '#lib/server/instances.js';
import { makeInstance } from '#test/instance.js';

const modrinth = vi.hoisted(() => ({
	searches: [] as Record<string, unknown>[],
	versions: [] as {
		id: string;
		project_id: string;
		version_number: string;
		date_published: string;
		version_type: 'release' | 'beta' | 'alpha';
		files: { filename: string; url: string; primary: boolean; hashes: { sha1: string } }[];
	}[]
}));

vi.mock('#lib/server/modrinth.js', async (original) => ({
	...(await original<typeof import('#lib/server/modrinth.js')>()),
	searchProjects: async (opts: Record<string, unknown>) => {
		modrinth.searches.push(opts);
		return { hits: [], total_hits: 0 };
	},
	listVersions: async (projectId: string) =>
		modrinth.versions.filter((v) => v.project_id === projectId),
	getProjects: async (ids: string[]) =>
		ids.map((id) => ({ id, title: 'Fresh Animations', icon_url: null }))
}));

const P = await import('./packs');

const propsOf = (id: number) => join(serverDir(id), 'server.properties');

describe('server resource pack options', () => {
	it('writes the require flag and a prompt as a JSON text component', () => {
		const { id } = makeInstance();
		P.setServerPackOptions(id, { required: true, prompt: 'Please accept our pack' });
		const text = readFileSync(propsOf(id), 'utf8');
		expect(text).toContain('require-resource-pack=true');
		expect(text).toContain('resource-pack-prompt="Please accept our pack"');
	});

	it('reads the options back, unwrapping the JSON string', () => {
		const { id } = makeInstance();
		P.setServerPackOptions(id, { required: true, prompt: 'He said "hi" \\o/' });
		expect(P.serverPack(id)).toMatchObject({
			required: true,
			prompt: 'He said "hi" \\o/',
			pack: null,
			externalUrl: null
		});
	});

	it('clears the prompt when it is empty', () => {
		const { id } = makeInstance();
		P.setServerPackOptions(id, { required: false, prompt: '   ' });
		expect(P.serverPack(id)).toMatchObject({ required: false, prompt: '' });
		expect(readFileSync(propsOf(id), 'utf8')).toContain('resource-pack-prompt=\n');
	});

	it('keeps the other lines of server.properties', () => {
		const { id } = makeInstance();
		mkdirSync(serverDir(id), { recursive: true });
		writeFileSync(propsOf(id), '#settings\nmotd=Hello\n');
		P.setServerPackOptions(id, { required: true, prompt: '' });
		expect(readFileSync(propsOf(id), 'utf8')).toContain('#settings\nmotd=Hello\n');
	});

	it('shows a pack URL it did not set as external', () => {
		const { id } = makeInstance();
		mkdirSync(serverDir(id), { recursive: true });
		writeFileSync(propsOf(id), 'resource-pack=https://example.com/pack.zip\n');
		expect(P.serverPack(id).externalUrl).toBe('https://example.com/pack.zip');
	});

	it('refuses an instance that does not exist', () => {
		expect(() => P.setServerPackOptions(999_999, { required: true, prompt: '' })).toThrow(
			/not found/i
		);
	});
});

describe('Modrinth server pack', () => {
	beforeEach(() => {
		modrinth.searches.length = 0;
		modrinth.versions = [
			{
				id: 'v-beta',
				project_id: 'fresh',
				version_number: '2.0-beta',
				date_published: '2026-02-01',
				version_type: 'beta',
				files: [
					{
						filename: 'fresh-2.0-beta.zip',
						url: 'https://cdn.modrinth.com/fresh-beta.zip',
						primary: true,
						hashes: { sha1: 'sha1-beta' }
					}
				]
			},
			{
				id: 'v-rel',
				project_id: 'fresh',
				version_number: '1.9',
				date_published: '2026-01-01',
				version_type: 'release',
				files: [
					{
						filename: 'fresh-1.9.zip',
						url: 'https://cdn.modrinth.com/fresh-1.9.zip',
						primary: true,
						hashes: { sha1: 'sha1-rel' }
					}
				]
			}
		];
	});

	it('searches resource packs for the instance Minecraft version with no loader', async () => {
		const { id } = makeInstance({ loader: 'fabric', mcVersion: '1.21.4' });
		await P.search(id, 'fresh', 10);
		expect(modrinth.searches.at(-1)).toEqual({
			query: 'fresh',
			loaders: [],
			type: 'resourcepack',
			mc: '1.21.4',
			limit: 10
		});
	});

	it('applies the newest release or a chosen version to server.properties', async () => {
		const { id } = makeInstance({ mcVersion: '1.21.4' });
		expect(await P.useAsServerPack(id, 'fresh')).toEqual({
			title: 'Fresh Animations',
			version: '1.9'
		});
		expect(readFileSync(propsOf(id), 'utf8')).toContain(
			'resource-pack=https://cdn.modrinth.com/fresh-1.9.zip'
		);
		expect(readFileSync(propsOf(id), 'utf8')).toContain('resource-pack-sha1=sha1-rel');

		await expect(P.useAsServerPack(id, 'fresh', 'missing')).rejects.toThrow(
			'That version is not for Minecraft 1.21.4'
		);
	});
});
