import { eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '#lib/server/db/index.js';
import { installedMods, instances } from '#lib/server/db/schema.js';
import { zipStream, type ZipEntry } from '#lib/server/zip-writer.js';
import { runner } from '#test/fake-runner.js';
import { makeInstance } from '#test/instance.js';

import type { LoadedPack } from './modpacks';
import type { IndexFile } from './mrpack';

// Modrinth, the downloads, the runner and the installer are replaced: what matters is what an
// update does to the server folder, the Mods tab and the instance, given two versions of a pack.
const fake = vi.hoisted(() => ({
	content: new Map<string, string>(),
	failUrl: null as string | null,
	known: new Map<string, { project_id: string; id: string; version_number: string }>(),
	installs: [] as { dir: string; mc: string; build?: string }[],
	packs: new Map<string, unknown>(),
	/** builder packs: their current revision and what loading them gives */
	builder: new Map<number, { revision: number; name: string; updatedAt: Date; loaded: unknown }>()
}));

vi.mock('./local-packs', async (original) => ({
	...(await original<typeof import('./local-packs')>()),
	getPack: (packId: number) => {
		const pack = fake.builder.get(packId);
		if (!pack) throw new Error('Pack not found');
		return pack;
	}
}));

vi.mock('./pack-transfer', async (original) => ({
	...(await original<typeof import('./pack-transfer')>()),
	loadLocalPack: async (packId: number) => fake.builder.get(packId)!.loaded
}));

vi.mock(
	'#lib/server/runner-client.js',
	async () => (await import('#test/fake-runner.js')).fakeRunnerClient
);

vi.mock('#lib/server/java.js', async (original) => ({
	...(await original<typeof import('#lib/server/java.js')>()),
	ensureJava: async () => '/fake/java',
	requiredJavaMajor: async (mc: string) => (mc.startsWith('1.21') ? 21 : 17)
}));

vi.mock('#lib/server/loaders.js', async (original) => ({
	...(await original<typeof import('#lib/server/loaders.js')>()),
	launchArgs: () => ['-jar', 'server.jar', 'nogui'],
	installServer: async (o: { serverDir: string; mc: string; build?: string }) => {
		fake.installs.push({ dir: o.serverDir, mc: o.mc, build: o.build });
		writeFileSync(join(o.serverDir, 'server.jar'), `${o.mc}-${o.build}`);
	}
}));

vi.mock('#lib/server/download.js', () => ({
	downloadFile: async (dest: string, { url }: { url: string }) => {
		if (url === fake.failUrl) throw new Error('Download failed (500)');
		const content = fake.content.get(url);
		if (content === undefined) throw new Error(`no fake content for ${url}`);
		writeFileSync(dest, content);
	}
}));

vi.mock('#lib/server/modrinth.js', async (original) => ({
	...(await original<typeof import('#lib/server/modrinth.js')>()),
	versionsByHashes: async (hashes: string[]) =>
		Object.fromEntries(hashes.filter((h) => fake.known.has(h)).map((h) => [h, fake.known.get(h)])),
	getProjects: async () => [],
	listVersions: async () => [
		{
			id: 'V2',
			version_number: '2.0',
			version_type: 'release',
			date_published: '2025-02-01',
			game_versions: ['1.21.4'],
			loaders: ['fabric']
		},
		{
			id: 'V1',
			version_number: '1.0',
			version_type: 'release',
			date_published: '2025-01-01',
			game_versions: ['1.21.4'],
			loaders: ['fabric']
		}
	]
}));

vi.mock('./modpacks', async (original) => ({
	...(await original<typeof import('./modpacks')>()),
	loadModpack: async (versionId: string) => {
		const pack = fake.packs.get(versionId);
		if (!pack) throw new Error(`no pack ${versionId}`);
		return pack;
	}
}));

const U = await import('./modpack-update');
const { summarize } = await import('./modpacks');
const { readMrpack, writeIndex } = await import('./mrpack');
const { writeManifest, readManifest } = await import('./modpack-manifest');
const { jobState } = await import('#lib/server/instance-jobs.js');
const lastOutcome = (id: number) => jobState(id).outcome;
const { listBackups } = await import('#lib/server/backups.js');
const { getInstance, serverDir } = await import('#lib/server/instances.js');

const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');
const sha512 = (text: string) => createHash('sha512').update(text).digest('hex');

type PackSpec = {
	versionId: string;
	versionNumber: string;
	files: Record<string, string>;
	/** files the pack marks as not running on a server */
	clientOnly?: string[];
	overrides?: Record<string, string>;
	mc?: string;
	loaderVersion?: string;
	loader?: 'fabric' | 'forge';
	projectId?: string;
};

async function makePack(spec: PackSpec): Promise<LoadedPack> {
	const files: IndexFile[] = Object.entries(spec.files).map(([path, content]) => {
		const url = `https://cdn.modrinth.com/data/${spec.versionId}/${path}`;
		fake.content.set(url, content);
		fake.known.set(sha512(content), {
			project_id: `P-${path}`,
			id: `${spec.versionId}-${path}`,
			version_number: spec.versionNumber
		});
		return {
			path,
			hashes: { sha1: sha1(content), sha512: sha512(content) },
			downloads: [url],
			fileSize: content.length,
			env: { server: spec.clientOnly?.includes(path) ? 'unsupported' : 'required' }
		};
	});
	const index = writeIndex(
		{
			name: 'Test Pack',
			summary: '',
			versionNumber: spec.versionNumber,
			mcVersion: spec.mc ?? '1.21.4',
			loader: spec.loader ?? 'fabric',
			loaderVersion: spec.loaderVersion ?? '0.16.0'
		},
		files
	);

	const work = mkdtempSync(join(tmpdir(), 'pack-'));
	writeFileSync(join(work, 'index.json'), JSON.stringify(index));
	const entries: ZipEntry[] = [
		{
			kind: 'file',
			name: 'modrinth.index.json',
			path: join(work, 'index.json'),
			modified: new Date()
		}
	];
	const overrides = { 'readme.txt': 'hello', ...spec.overrides };
	for (const [path, content] of Object.entries(overrides)) {
		writeFileSync(join(work, path.replaceAll('/', '_')), content);
		entries.push({
			kind: 'file',
			name: `overrides/${path}`,
			path: join(work, path.replaceAll('/', '_')),
			modified: new Date()
		});
	}
	const mrpack = readMrpack(new Uint8Array(await new Response(zipStream(entries)).arrayBuffer()));
	const pack: LoadedPack = {
		mrpack,
		summary: summarize(mrpack, {
			projectId: spec.projectId ?? 'PACK',
			versionId: spec.versionId,
			versionNumber: spec.versionNumber,
			name: 'Test Pack',
			iconUrl: null
		})
	};
	fake.packs.set(spec.versionId, pack);
	return pack;
}

let id: number;
let root: string;
const put = (rel: string, content: string) => {
	mkdirSync(join(root, rel, '..'), { recursive: true });
	writeFileSync(join(root, rel), content);
};
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const state = () => getInstance(id)!;
const tracked = () =>
	db
		.select()
		.from(installedMods)
		.where(eq(installedMods.instanceId, id))
		.all()
		.map((r) => r.file)
		.sort();

/** Installs v1 the way an import would have: files on disk, the manifest and the origin columns. */
async function installV1(files: Record<string, string>, overrides: Record<string, string> = {}) {
	for (const [path, content] of Object.entries(files)) put(path, content);
	for (const [path, content] of Object.entries(overrides)) put(path, content);
	writeManifest(id, {
		files: Object.fromEntries(Object.entries(files).map(([p, c]) => [p, sha1(c)])),
		overrides: Object.fromEntries(
			Object.entries({ 'readme.txt': 'hello', ...overrides }).map(([p, c]) => [p, sha1(c)])
		)
	});
	put('readme.txt', 'hello');
}

const run = async (
	versionId: string,
	options: { backup?: boolean; replaceConfigs?: boolean } = {}
) => {
	const started = await U.startModpackUpdate(id, {
		versionId,
		backup: options.backup ?? false,
		replaceConfigs: options.replaceConfigs ?? false
	});
	await started.finished;
	return started;
};

beforeEach(() => {
	runner.running = false;
	Object.assign(fake, {
		failUrl: null,
		installs: []
	});
	fake.content.clear();
	fake.known.clear();
	fake.packs.clear();
	id = makeInstance({ loader: 'fabric', mcVersion: '1.21.4', loaderVersion: '0.16.0' }).id;
	root = serverDir(id);
	mkdirSync(root, { recursive: true });
	db.update(instances)
		.set({
			packProjectId: 'PACK',
			packVersionId: 'V1',
			packVersionNumber: '1.0',
			packName: 'Test Pack'
		})
		.where(eq(instances.id, id))
		.run();
	put('world/level.dat', 'level');
});

describe('updating the files', () => {
	it('adds, replaces and removes pack mods and leaves the player files and the world alone', async () => {
		await installV1({ 'mods/a.jar': 'a1', 'mods/b.jar': 'b1', 'mods/gone.jar': 'gone' });
		put('mods/mine.jar', 'user mod');
		await makePack({
			versionId: 'V2',
			versionNumber: '2.0',
			files: { 'mods/a.jar': 'a2', 'mods/b.jar': 'b1', 'mods/new.jar': 'new' }
		});

		await run('V2');

		expect(read('mods/a.jar')).toBe('a2');
		expect(read('mods/b.jar')).toBe('b1');
		expect(read('mods/new.jar')).toBe('new');
		expect(existsSync(join(root, 'mods/gone.jar'))).toBe(false);
		expect(read('mods/mine.jar')).toBe('user mod');
		expect(read('world/level.dat')).toBe('level');
		expect(existsSync(`${root}.updating`)).toBe(false);
		expect(lastOutcome(id)).toMatchObject({ ok: true });
	});

	it('installs files the pack marks as client only, like any other', async () => {
		await installV1({ 'mods/a.jar': 'a1' });
		await makePack({
			versionId: 'V2',
			versionNumber: '2.0',
			files: { 'mods/a.jar': 'a1', 'mods/sodium.jar': 'sodium' },
			clientOnly: ['mods/sodium.jar']
		});
		await run('V2');
		expect(read('mods/sodium.jar')).toBe('sodium');
		expect(readManifest(id)?.files).toHaveProperty('mods/sodium.jar', sha1('sodium'));
	});

	it('records the new version on the instance and in the manifest', async () => {
		await installV1({ 'mods/a.jar': 'a1' });
		await makePack({ versionId: 'V2', versionNumber: '2.0', files: { 'mods/a.jar': 'a2' } });
		await run('V2');
		expect(state()).toMatchObject({
			packVersionId: 'V2',
			packVersionNumber: '2.0',
			installState: 'ready'
		});
		expect(readManifest(id)?.files).toEqual({ 'mods/a.jar': sha1('a2') });
	});

	it('keeps the Mods tab in step with the files', async () => {
		await installV1({ 'mods/a.jar': 'a1', 'mods/gone.jar': 'gone' });
		db.insert(installedMods)
			.values([
				{
					instanceId: id,
					source: 'modrinth',
					projectId: 'P-a',
					versionId: 'o',
					title: 'a',
					versionNumber: '1',
					file: 'mods/a.jar'
				},
				{
					instanceId: id,
					source: 'modrinth',
					projectId: 'P-gone',
					versionId: 'o',
					title: 'g',
					versionNumber: '1',
					file: 'mods/gone.jar'
				}
			])
			.run();
		await makePack({
			versionId: 'V2',
			versionNumber: '2.0',
			files: { 'mods/a.jar': 'a2', 'mods/new.jar': 'new' }
		});
		await run('V2');
		expect(tracked()).toEqual(['mods/a.jar', 'mods/new.jar']);
	});

	it('shows as installing while it runs and ready afterwards', async () => {
		await installV1({ 'mods/a.jar': 'a1' });
		await makePack({ versionId: 'V2', versionNumber: '2.0', files: { 'mods/a.jar': 'a2' } });
		const started = await U.startModpackUpdate(id, {
			versionId: 'V2',
			backup: false,
			replaceConfigs: false
		});
		expect(state().installState).toBe('installing');
		await started.finished;
		expect(state().installState).toBe('ready');
	});
});

describe('changes the player made', () => {
	it('keeps a mod the player changed and says so', async () => {
		await installV1({ 'mods/a.jar': 'a1', 'mods/b.jar': 'b1' });
		put('mods/a.jar', 'my own build of a');
		await makePack({
			versionId: 'V2',
			versionNumber: '2.0',
			files: { 'mods/a.jar': 'a2', 'mods/b.jar': 'b2' }
		});
		await run('V2');
		expect(read('mods/a.jar')).toBe('my own build of a');
		expect(read('mods/b.jar')).toBe('b2');
		expect(lastOutcome(id)?.details?.join('\n')).toContain('mods/a.jar');
	});

	it('does not report a mod the player already updated to the new version', async () => {
		await installV1({ 'mods/a.jar': 'a1', 'mods/b.jar': 'b1' });
		put('mods/a.jar', 'a2');
		await makePack({
			versionId: 'V2',
			versionNumber: '2.0',
			files: { 'mods/a.jar': 'a2', 'mods/b.jar': 'b2' }
		});
		await run('V2');
		expect(read('mods/a.jar')).toBe('a2');
		expect(read('mods/b.jar')).toBe('b2');
		expect(lastOutcome(id)?.details).toBeUndefined();
	});

	it('does not bring back a mod the player deleted', async () => {
		await installV1({ 'mods/a.jar': 'a1', 'mods/b.jar': 'b1' });
		rmSync(join(root, 'mods/a.jar'));
		await makePack({
			versionId: 'V2',
			versionNumber: '2.0',
			files: { 'mods/a.jar': 'a2', 'mods/b.jar': 'b1' }
		});
		await run('V2');
		expect(existsSync(join(root, 'mods/a.jar'))).toBe(false);
	});

	it('keeps a mod the player disabled disabled, with its new version', async () => {
		await installV1({ 'mods/a.jar': 'a1' });
		db.insert(installedMods)
			.values({
				instanceId: id,
				source: 'modrinth',
				projectId: 'P-mods/a.jar',
				versionId: 'o',
				title: 'a',
				versionNumber: '1',
				file: 'mods/a.jar.disabled'
			})
			.run();
		writeFileSync(join(root, 'mods/a.jar.disabled'), 'a1');
		rmSync(join(root, 'mods/a.jar'));
		await makePack({ versionId: 'V2', versionNumber: '2.0', files: { 'mods/a.jar': 'a2' } });
		await run('V2');
		expect(existsSync(join(root, 'mods/a.jar'))).toBe(false);
		expect(read('mods/a.jar.disabled')).toBe('a2');
		expect(tracked()).toEqual(['mods/a.jar.disabled']);
	});

	it('keeps a disabled mod disabled when Modrinth does not know it', async () => {
		await installV1({ 'mods/a.jar': 'a1' });
		expect(tracked()).toEqual([]);
		writeFileSync(join(root, 'mods/a.jar.disabled'), 'a1');
		rmSync(join(root, 'mods/a.jar'));
		await makePack({ versionId: 'V2', versionNumber: '2.0', files: { 'mods/a.jar': 'a2' } });
		fake.known.clear();
		await run('V2');
		expect(existsSync(join(root, 'mods/a.jar'))).toBe(false);
		expect(read('mods/a.jar.disabled')).toBe('a2');
		expect(tracked()).toEqual([]);
	});

	it('removes a dropped mod even when the player had disabled it', async () => {
		await installV1({ 'mods/a.jar': 'a1' });
		writeFileSync(join(root, 'mods/a.jar.disabled'), 'a1');
		rmSync(join(root, 'mods/a.jar'));
		await makePack({ versionId: 'V2', versionNumber: '2.0', files: {} });
		await run('V2');
		expect(readdirSync(join(root, 'mods'))).toEqual([]);
	});

	it('does not overwrite a file of the same name the player put there', async () => {
		await installV1({});
		put('mods/new.jar', 'the player had this');
		await makePack({
			versionId: 'V2',
			versionNumber: '2.0',
			files: { 'mods/new.jar': 'from pack' }
		});
		await run('V2');
		expect(read('mods/new.jar')).toBe('the player had this');
	});

	it('leaves untouched or already-matching player files alone across add, keep, and drop', async () => {
		await installV1({
			'mods/same-edited.jar': 'a1',
			'mods/same-deleted.jar': 'a1',
			'mods/drop-edited.jar': 'a1',
			'mods/drop-gone.jar': 'a1'
		});
		put('mods/same-edited.jar', 'player');
		rmSync(join(root, 'mods/same-deleted.jar'));
		put('mods/drop-edited.jar', 'player');
		rmSync(join(root, 'mods/drop-gone.jar'));
		put('mods/already-new.jar', 'b2');
		await makePack({
			versionId: 'V2',
			versionNumber: '2.0',
			files: {
				'mods/same-edited.jar': 'a1',
				'mods/same-deleted.jar': 'a1',
				'mods/already-new.jar': 'b2'
			}
		});

		const preview = await U.previewModpackUpdate(id, 'V2', { replaceConfigs: false });
		expect(preview.added).toEqual([]);
		expect(preview.updated).toEqual([]);
		expect(preview.remove).toEqual([]);
		expect(preview.kept).toEqual(['mods/drop-edited.jar']);
	});
});

describe('config files', () => {
	beforeEach(async () => {
		await installV1(
			{},
			{ 'config/untouched.toml': 'v1', 'config/edited.toml': 'v1', 'config/dropped.toml': 'v1' }
		);
		put('config/edited.toml', 'player edit');
	});

	const v2 = () =>
		makePack({
			versionId: 'V2',
			versionNumber: '2.0',
			files: {},
			overrides: {
				'config/untouched.toml': 'v2',
				'config/edited.toml': 'v2',
				'config/added.toml': 'new'
			}
		});

	it('updates configs the player never touched, adds new ones and removes dropped ones', async () => {
		await v2();
		await run('V2');
		expect(read('config/untouched.toml')).toBe('v2');
		expect(read('config/added.toml')).toBe('new');
		expect(existsSync(join(root, 'config/dropped.toml'))).toBe(false);
	});

	it('keeps a config the player edited unless asked to replace it', async () => {
		await v2();
		await run('V2');
		expect(read('config/edited.toml')).toBe('player edit');
		expect(lastOutcome(id)?.details?.join('\n')).toContain('config/edited.toml');
	});

	it('does not flag a config the player already changed to the new version', async () => {
		put('config/untouched.toml', 'v2');
		await v2();
		const preview = await U.previewModpackUpdate(id, 'V2', { replaceConfigs: false });
		expect(preview.conflicts).toEqual(['config/edited.toml']);
		expect(preview.kept).toEqual(['config/edited.toml']);
		expect(preview.writeConfigs.sort()).toEqual(['config/added.toml']);
	});

	it('replaces the edited config when asked', async () => {
		await v2();
		await run('V2', { replaceConfigs: true });
		expect(read('config/edited.toml')).toBe('v2');
	});

	it('previews the same decisions without changing anything', async () => {
		await v2();
		const preview = await U.previewModpackUpdate(id, 'V2', { replaceConfigs: false });
		expect(preview.writeConfigs.sort()).toEqual(['config/added.toml', 'config/untouched.toml']);
		expect(preview.removeConfigs).toEqual(['config/dropped.toml']);
		expect(preview.conflicts).toEqual(['config/edited.toml']);
		expect(read('config/untouched.toml')).toBe('v1');
		expect(state().packVersionId).toBe('V1');
	});
});

describe('a new Minecraft version or loader build', () => {
	it('installs the loader beside the server and updates the instance', async () => {
		await installV1({ 'mods/a.jar': 'a1' });
		put('server.jar', '1.21.4-0.16.0');
		await makePack({
			versionId: 'V2',
			versionNumber: '2.0',
			files: { 'mods/a.jar': 'a2' },
			mc: '1.21.5',
			loaderVersion: '0.17.0'
		});
		await run('V2');
		expect(fake.installs).toEqual([{ dir: `${root}.updating`, mc: '1.21.5', build: '0.17.0' }]);
		expect(read('server.jar')).toBe('1.21.5-0.17.0');
		expect(state()).toMatchObject({ mcVersion: '1.21.5', loaderVersion: '0.17.0' });
	});

	it('does not touch the loader when it is the same', async () => {
		await installV1({ 'mods/a.jar': 'a1' });
		await makePack({ versionId: 'V2', versionNumber: '2.0', files: { 'mods/a.jar': 'a2' } });
		await run('V2');
		expect(fake.installs).toEqual([]);
	});

	it('goes back to automatic Java when the chosen one is too old', async () => {
		db.update(instances).set({ javaMajor: 17 }).where(eq(instances.id, id)).run();
		await installV1({});
		await makePack({ versionId: 'V2', versionNumber: '2.0', files: {}, mc: '1.21.5' });
		await run('V2');
		expect(state().javaMajor).toBeNull();
	});
});

describe('a failing update', () => {
	it('leaves the server, the instance and the manifest exactly as they were', async () => {
		await installV1({ 'mods/a.jar': 'a1', 'mods/b.jar': 'b1' });
		const before = readManifest(id);
		await makePack({
			versionId: 'V2',
			versionNumber: '2.0',
			files: { 'mods/a.jar': 'a2', 'mods/b.jar': 'b2' }
		});
		fake.failUrl = 'https://cdn.modrinth.com/data/V2/mods/b.jar';

		await run('V2');

		expect(read('mods/a.jar')).toBe('a1');
		expect(read('mods/b.jar')).toBe('b1');
		expect(readManifest(id)).toEqual(before);
		expect(state()).toMatchObject({ packVersionId: 'V1', installState: 'ready' });
		expect(lastOutcome(id)).toMatchObject({ ok: false });
		expect(existsSync(`${root}.updating`)).toBe(false);
	});

	it('can be tried again afterwards', async () => {
		await installV1({ 'mods/a.jar': 'a1' });
		await makePack({ versionId: 'V2', versionNumber: '2.0', files: { 'mods/a.jar': 'a2' } });
		fake.failUrl = 'https://cdn.modrinth.com/data/V2/mods/a.jar';
		await run('V2');
		fake.failUrl = null;
		await run('V2');
		expect(read('mods/a.jar')).toBe('a2');
	});
});

describe('backup', () => {
	it('makes a before-update backup when asked, and not otherwise', async () => {
		await installV1({ 'mods/a.jar': 'a1' });
		await makePack({ versionId: 'V2', versionNumber: '2.0', files: { 'mods/a.jar': 'a2' } });
		await run('V2', { backup: false });
		expect(listBackups(id)).toEqual([]);

		db.update(instances)
			.set({ packVersionId: 'V1', packVersionNumber: '1.0' })
			.where(eq(instances.id, id))
			.run();
		await makePack({ versionId: 'V3', versionNumber: '3.0', files: { 'mods/a.jar': 'a3' } });
		await run('V3', { backup: true });
		expect(listBackups(id)[0]).toMatchObject({ kind: 'before-update' });
	});
});

describe('refusals', () => {
	beforeEach(async () => {
		await installV1({ 'mods/a.jar': 'a1' });
		await makePack({ versionId: 'V2', versionNumber: '2.0', files: { 'mods/a.jar': 'a2' } });
	});

	it('a running server', async () => {
		runner.running = true;
		await expect(
			U.startModpackUpdate(id, { versionId: 'V2', backup: false, replaceConfigs: false })
		).rejects.toThrow(/Stop the server/);
	});

	it('the version it already has', async () => {
		await expect(
			U.startModpackUpdate(id, { versionId: 'V1', backup: false, replaceConfigs: false })
		).rejects.toThrow(/Already on that version/);
	});

	it('another modpack', async () => {
		await makePack({ versionId: 'X1', versionNumber: '1', files: {}, projectId: 'OTHER' });
		await expect(
			U.startModpackUpdate(id, { versionId: 'X1', backup: false, replaceConfigs: false })
		).rejects.toThrow(/different modpack/);
	});

	it('a version that switches loaders', async () => {
		await makePack({ versionId: 'F1', versionNumber: '3.0', files: {}, loader: 'forge' });
		await expect(
			U.startModpackUpdate(id, { versionId: 'F1', backup: false, replaceConfigs: false })
		).rejects.toThrow(/create a new instance/);
	});

	it('an instance that did not come from a modpack', async () => {
		const other = makeInstance().id;
		await expect(
			U.startModpackUpdate(other, { versionId: 'V2', backup: false, replaceConfigs: false })
		).rejects.toThrow(/not created from a modpack/);
	});

	it('an instance that is busy', async () => {
		const first = await U.startModpackUpdate(id, {
			versionId: 'V2',
			backup: false,
			replaceConfigs: false
		});
		await expect(
			U.startModpackUpdate(id, { versionId: 'V2', backup: false, replaceConfigs: false })
		).rejects.toThrow(/An update is in progress/);
		await first.finished;
	});
});

describe('modpackInfo', () => {
	it('names the pack and lists its versions, newest first', async () => {
		await installV1({});
		const info = await U.modpackInfo(id);
		expect(info.pack).toMatchObject({ projectId: 'PACK', versionId: 'V1', versionNumber: '1.0' });
		expect(info.versions.map((v) => v.versionNumber)).toEqual(['2.0', '1.0']);
	});

	it('has no pack for an instance that did not come from one', async () => {
		expect((await U.modpackInfo(makeInstance().id)).pack).toBeNull();
	});
});

describe('a server made from a builder pack', () => {
	/** The builder pack #7 at `revision`, holding these files. */
	async function builderPack(revision: number, files: Record<string, string>) {
		const loaded = await makePack({
			versionId: `rev:${revision}`,
			versionNumber: `revision ${revision}`,
			files,
			projectId: 'local:7'
		});
		fake.builder.set(7, { revision, name: 'My pack', updatedAt: new Date(), loaded });
	}

	beforeEach(() => {
		fake.builder.clear();
		db.update(instances)
			.set({
				packProjectId: null,
				packVersionId: null,
				packVersionNumber: null,
				fromPackId: 7,
				fromPackRevision: 1
			})
			.where(eq(instances.id, id))
			.run();
	});

	it("offers the pack's current revision once it moves on, and nothing before", async () => {
		await installV1({ 'mods/a.jar': 'a1' });
		await builderPack(1, { 'mods/a.jar': 'a1' });
		expect(await U.modpackInfo(id)).toMatchObject({
			source: 'builder',
			pack: { versionId: 'rev:1', name: 'My pack' },
			versions: [{ id: 'rev:1' }]
		});
		await builderPack(2, { 'mods/a.jar': 'a1', 'mods/b.jar': 'b1' });
		expect((await U.modpackInfo(id)).versions.map((v) => v.id)).toEqual(['rev:2', 'rev:1']);
	});

	it('updates to the current revision: adds and removes mods, and records the revision', async () => {
		await installV1({ 'mods/a.jar': 'a1', 'mods/old.jar': 'o1' });
		await builderPack(3, { 'mods/a.jar': 'a1', 'mods/b.jar': 'b1' });
		const preview = await U.previewModpackUpdate(id, 'rev:3', { replaceConfigs: false });
		expect(preview).toMatchObject({ added: ['mods/b.jar'], remove: ['mods/old.jar'] });

		await run('rev:3');
		expect(read('mods/b.jar')).toBe('b1');
		expect(existsSync(join(root, 'mods/old.jar'))).toBe(false);
		expect(state()).toMatchObject({
			fromPackRevision: 3,
			packVersionId: null,
			installState: 'ready'
		});
		expect(lastOutcome(id)?.message).toContain('from revision 1 to revision 3');
		await expect(run('rev:3')).rejects.toThrow(/Already on that version/);
	});

	it('refuses a revision that is no longer the current one, and says when the pack is gone', async () => {
		await installV1({ 'mods/a.jar': 'a1' });
		await builderPack(4, { 'mods/a.jar': 'a2' });
		await expect(run('rev:2')).rejects.toThrow(/has changed since this page loaded/);
		fake.builder.clear();
		expect((await U.modpackInfo(id)).error).toMatch(/has been deleted/);
	});
});
