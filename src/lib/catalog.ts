import {
	packModVersions,
	packResourcePackVersions,
	searchPackMods,
	searchPackResourcePacks
} from '#lib/modpacks/builder.remote.js';
import { modVersions, searchMods } from '#lib/mods/mods.remote.js';
import { packVersions, searchPacks } from '#lib/mods/packs.remote.js';

// Target adapters for Modrinth browsing and version picking. Each factory binds an id to its own
// remote source so pack-browser and mod-versions-sheet never switch on a kind string or mix up ids.

export type Catalog = {
	search(query: string, limit: number): ReturnType<typeof searchMods>;
	versions(projectId: string): ReturnType<typeof modVersions>;
	/** Whether search rows show client/server side tags (true for mods/plugins, false for resource packs). */
	showsSides: boolean;
	/** Short phrase naming what versions must match ("this server's loader and Minecraft version", etc.). */
	targetSummary: string;
};

export const instanceModCatalog = (id: number): Catalog => ({
	search: (query, limit) => searchMods({ id, query, limit }),
	versions: (projectId) => modVersions({ id, projectId }),
	showsSides: true,
	targetSummary: "this server's loader and Minecraft version"
});

export const instanceResourcePackCatalog = (id: number): Catalog => ({
	search: (query, limit) => searchPacks({ id, query, limit }),
	versions: (projectId) => packVersions({ id, projectId }),
	showsSides: false,
	targetSummary: "this server's Minecraft version"
});

export const packModCatalog = (id: number): Catalog => ({
	search: (query, limit) => searchPackMods({ id, query, limit }),
	versions: (projectId) => packModVersions({ id, projectId }),
	showsSides: true,
	targetSummary: "this pack's loader and Minecraft version"
});

export const packResourcePackCatalog = (id: number): Catalog => ({
	search: (query, limit) => searchPackResourcePacks({ id, query, limit }),
	versions: (projectId) => packResourcePackVersions({ id, projectId }),
	showsSides: false,
	targetSummary: "this pack's Minecraft version"
});
