import { eq } from 'drizzle-orm';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { sha1 } from '#lib/files/server/change-set.js';
import { db } from '#lib/server/db/index.js';
import { installedMods, instances } from '#lib/server/db/schema.js';
import * as jobs from '#lib/server/instance-jobs.js';
import { serverDir } from '#lib/server/instances.js';
import { curseforgeFingerprint } from '#lib/server/murmur2.js';
import { makeInstance } from '#test/instance.js';

import {
	readPendingFiles,
	skipPendingFiles,
	supplyPendingFiles,
	writePendingFiles
} from './pending-files';

const enc = (s: string) => new TextEncoder().encode(s);

describe('pending-files (needs_files pause state)', () => {
	it('blocks start while needs_files, supports incremental upload, and marks ready when complete', async () => {
		const inst = makeInstance({ loader: 'neoforge', installState: 'needs_files' });
		const bytesA = enc('jar-a-contents');
		const bytesB = enc('jar-b-contents');

		writePendingFiles(inst.id, {
			kind: 'install',
			files: [
				{
					projectId: '10',
					fileId: '100',
					title: 'Mod A',
					fileName: 'mod-a.jar',
					path: 'mods/mod-a.jar',
					manualUrl: 'https://www.curseforge.com/minecraft/mc-mods/mod-a/download/100',
					fingerprint: curseforgeFingerprint(bytesA),
					sha1: sha1(bytesA),
					projectUrl: 'https://www.curseforge.com/minecraft/mc-mods/mod-a',
					iconUrl: null,
					versionNumber: '1.0'
				},
				{
					projectId: '20',
					fileId: '200',
					title: 'Mod B',
					fileName: 'mod-b.jar',
					path: 'mods/mod-b.jar',
					manualUrl: 'https://www.curseforge.com/minecraft/mc-mods/mod-b/download/200',
					fingerprint: curseforgeFingerprint(bytesB),
					sha1: null,
					projectUrl: null,
					iconUrl: null,
					versionNumber: '2.0'
				}
			]
		});

		await expect(jobs.check(inst.id, 'start')).rejects.toThrow(
			'Upload the missing CurseForge files'
		);

		const first = await supplyPendingFiles(inst.id, [{ name: 'mod-a.jar', bytes: bytesA }]);
		expect(first).toEqual({ supplied: ['Mod A'], remaining: 1, ready: false });
		expect(existsSync(join(serverDir(inst.id), 'mods/mod-a.jar'))).toBe(true);
		expect(readPendingFiles(inst.id)?.files).toHaveLength(1);

		const second = await supplyPendingFiles(inst.id, [{ name: 'mod-b.jar', bytes: bytesB }]);
		expect(second).toEqual({ supplied: ['Mod B'], remaining: 0, ready: true });
		expect(readPendingFiles(inst.id)).toBeNull();

		const row = db.select().from(instances).where(eq(instances.id, inst.id)).get()!;
		expect(row.installState).toBe('ready');

		const mods = db.select().from(installedMods).where(eq(installedMods.instanceId, inst.id)).all();
		expect(mods.map((m) => m.projectId).sort()).toEqual(['10', '20']);
	});

	it('allows skipping remaining files to mark the instance ready', () => {
		const inst = makeInstance({ loader: 'fabric', installState: 'needs_files' });
		writePendingFiles(inst.id, {
			kind: 'install',
			files: [
				{
					projectId: '30',
					fileId: '300',
					title: 'Client Mod',
					fileName: 'client.jar',
					path: 'mods/client.jar',
					manualUrl: 'https://www.curseforge.com/minecraft/mc-mods/client/download/300',
					fingerprint: 123,
					sha1: null,
					projectUrl: null,
					iconUrl: null,
					versionNumber: '1.0'
				}
			]
		});

		skipPendingFiles(inst.id);
		expect(readPendingFiles(inst.id)).toBeNull();
		const row = db.select().from(instances).where(eq(instances.id, inst.id)).get()!;
		expect(row.installState).toBe('ready');
	});
});
