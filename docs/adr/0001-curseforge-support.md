---
status: accepted
---

# CurseForge provider seam, blocked downloads, and pack formats

Minecrafty supports CurseForge alongside Modrinth while staying within CurseForge's API terms and keeping each provider's native mechanics intact.

## Decisions

1. **Provider seam, not merged search.** `mods/server/mod-target.ts` and `src/lib/catalog.ts` talk to a source adapter (`modrinth` | `curseforge`) chosen by a toggle in Browse (defaulting to Modrinth). Each installed mod or pack records its `source` and checks updates through that source only (Modrinth SHA-512 `/version_files/update`; CurseForge numeric mod/file IDs and Murmur2 fingerprints). A mod installed from one source is never cross-matched to the other.
2. **User-supplied API key.** No CurseForge key ships with Minecrafty. The owner enters one in Settings (stored in `settings` as `curseforge.apiKey`) or sets `MINECRAFTY_CURSEFORGE_KEY` as a fallback. Without a key, CurseForge stays visible in Browse as disabled with a hint pointing to Settings, and installed CurseForge mods still list and toggle normally.
3. **Third-party-disabled files (`downloadUrl === null`).** CurseForge allows authors to opt out of API downloads, and its terms forbid scraping or redistributing opted-out jars. For a single mod, plugin, or resource pack install/update, the panel refuses to download the blocked file, shows direct CurseForge web links for the missing jars, and accepts them through an inline upload dropzone (verified by expected filename/hash). For a modpack install or update, the background job installs the loader, all downloadable files, and configs, releases the job hold, and pauses the instance in a `needs_files` state (preventing server start) with links and an inline dropzone until the user supplies the remaining jars or cancels.
4. **Builder export format.** The `.mrpack` allowlist excludes `forgecdn.net`, and CurseForge terms forbid bundling CurseForge jars in `overrides/`. A builder pack containing only Modrinth files exports as `.mrpack`; a pack containing any CurseForge file exports as a CurseForge manifest `.zip` (`manifest.json` + `overrides/`).

## Consequences

- `instances` gains `packSource` (`'modrinth' | 'curseforge'`) and `localPackFiles` gains `source` (`'modrinth' | 'curseforge'`).
- CurseForge does not expose Modrinth's client/server side flags reliably; side badges are shown only when the source reports them.
- Server resource packs from CurseForge require a downloadable file URL (`downloadUrl !== null`) because Minecraft clients fetch the pack directly over HTTP.
