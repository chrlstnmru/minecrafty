import type { ModSource } from '#lib/schemas/common.js';

import {
	packModVersions,
	packResourcePackVersions,
	searchPackMods,
	searchPackResourcePacks
} from '#lib/modpacks/builder.remote.js';
import { modVersions, searchMods } from '#lib/mods/mods.remote.js';
import { packVersions, searchPacks } from '#lib/mods/packs.remote.js';

// Target adapters for catalog browsing and version picking. Each factory binds an id to its own
// remote source so pack-browser and mod-versions-sheet never switch on a kind string or mix up ids.

export type Catalog = {
	search(query: string, limit: number, source?: ModSource): ReturnType<typeof searchMods>;
	versions(projectId: string, source?: ModSource): ReturnType<typeof modVersions>;
	/** Whether search rows show client/server side tags (true for mods/plugins, false for resource packs). */
	showsSides: boolean;
	/** Whether this catalog supports switching to CurseForge. */
	supportsCurseForge?: boolean;
	/** Short phrase naming what versions must match ("this server's loader and Minecraft version", etc.). */
	targetSummary: string;
};

export const instanceModCatalog = (id: number): Catalog => ({
	search: (query, limit, source = 'modrinth') => searchMods({ id, query, limit, source }),
	versions: (projectId, source = 'modrinth') => modVersions({ id, projectId, source }),
	showsSides: true,
	supportsCurseForge: true,
	targetSummary: "this server's loader and Minecraft version"
});

export const instanceResourcePackCatalog = (id: number): Catalog => ({
	search: (query, limit, source = 'modrinth') => searchPacks({ id, query, limit, source }),
	versions: (projectId, source = 'modrinth') => packVersions({ id, projectId, source }),
	showsSides: false,
	supportsCurseForge: true,
	targetSummary: "this server's Minecraft version"
});

export const packModCatalog = (id: number): Catalog => ({
	search: (query, limit, source = 'modrinth') => searchPackMods({ id, query, limit, source }),
	versions: (projectId, source = 'modrinth') => packModVersions({ id, projectId, source }),
	showsSides: true,
	supportsCurseForge: true,
	targetSummary: "this pack's loader and Minecraft version"
});

export const packResourcePackCatalog = (id: number): Catalog => ({
	search: (query, limit, source = 'modrinth') =>
		searchPackResourcePacks({ id, query, limit, source }),
	versions: (projectId, source = 'modrinth') => packResourcePackVersions({ id, projectId, source }),
	showsSides: false,
	supportsCurseForge: true,
	targetSummary: "this pack's Minecraft version"
});
