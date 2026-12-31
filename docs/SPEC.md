# Minecrafty — Spec

Self-hosted web panel for running and managing Minecraft servers (vanilla and modded) on a single host. Similar in scope to Crafty Controller.

## Goals

- Install with one script on Windows, Linux, or Proxmox (LXC).
- Create, run, and manage multiple server instances from the browser.
- Install mods and modpacks from Modrinth and CurseForge.
- Multiple users with per-instance permissions.

## Non-goals (v1)

- Multi-node / remote agents. The process layer sits behind an interface so this can be added later.
- Docker-based instances.
- Built-in TLS. Users put a reverse proxy (Caddy, Nginx, Cloudflare Tunnel) in front.
- Shader packs. Servers never run shaders, so there is nothing for the panel to manage; players install them from Modrinth. (A copy stored on the host would only help if there were a way to hand it to players, which there is not.)

## Stack

| Layer    | Choice                                                              |
| -------- | ------------------------------------------------------------------- |
| Runtime  | Bun                                                                 |
| Web      | SvelteKit (Svelte 5) with `@sveltejs/adapter-bun`, remote functions |
| UI       | shadcn-svelte (+ extras) + Tailwind 4, `dashboard-01` app shell     |
| Database | SQLite via `bun:sqlite` + Drizzle ORM                               |
| Java     | Eclipse Temurin JRE 8 / 17 / 21 / 25, downloaded on demand          |
| Tooling  | oxfmt (format), oxlint + eslint (svelte only), lefthook hooks       |

## Architecture

```
Browser ──HTTP (remote functions, live queries)──> Panel (SvelteKit on Bun)
                        │  SQLite (users, instances, schedules, backups)
                        │
                        └─local socket─> Runner (one per instance, detached)
                                            └─stdin/stdout─> java -jar server.jar
```

### Runner process

Servers must keep running when the panel restarts or updates.

- Each instance is launched through a small detached Bun script (the runner).
- The runner owns the Java process, buffers recent console output, and exposes a local socket (Unix socket on Linux, named pipe on Windows).
- On startup the panel discovers live runners (PID file + socket) and reattaches.
- Commands sent to the socket: `stdin <line>`, `stop`, `kill`, `status`, `subscribe`.
- Graceful stop sends `stop` to the server console, then kills after a timeout.

### Instance layout on disk

```
<data>/
  panel.db
  java/<vendor>-<major>/
  instances/<id>/
    server/            # server root (world, configs, mods, plugins)
    runner.pid
    runner.sock
    instance.json      # loader, MC version, Java version, RAM, JVM args
  backups/<id>/<timestamp>.zip
```

## Features

### Instances

- Create from: Vanilla, Paper, Purpur, Fabric, Quilt, Forge, NeoForge, or modpack import.
  - Creating a server from a loader returns at once: the instance appears in the list marked as installing, and the server downloads in the background (a 50 MB jar, or Java and the loader's installer, is too long to keep a form waiting). The card shows what it is doing, with real sizes for a download ("Downloading the server · 22.4 MB of 52.7 MB"), and stays an installing card for a moment after the last step so the bar can reach the end before the Console and Start buttons replace it (not with reduced motion). The server cannot be started while it installs.
  - A failed install keeps the instance with the reason, and offers Retry (which clears what the failed attempt left and installs again) and Delete. A modpack server cannot be retried, since its files come from the pack, and is deleted and created again.
- The instance list shows an icon beside each name: the modpack's own icon (from Modrinth, kept at import and filled in for older pack instances) for a modpack instance, else the loader's: a generic Tabler (MIT) symbol tinted per loader, stored in the repo (`src/lib/assets/loaders/`) and served by `@sveltejs/enhanced-img`. They are not the loaders' own logos, whose licenses differ per project. A pack icon that fails to load falls back to the loader's.
- Version picker fed by each loader's official API/metadata. The loader build is not chosen: the newest build (stable channel for Paper) is used and recorded.
- Server jar is downloaded and checksum-verified when the instance is created.
- Settings: name, RAM min/max, JVM args, Java version (auto-picked from Mojang's `javaVersion` metadata for the Minecraft version, overridable), port, auto-start on boot. Ports are auto-assigned from 25565 upward and editable. A `user_jvm_args.txt` in the server folder (where Forge and NeoForge, and the packs made for them, keep JVM flags) is passed to Java too, before the RAM and JVM args, so these settings win where both set a flag; Java 8 cannot read it, so it is ignored there.
- Actions: start, stop, restart, kill, delete. A start holds the instance until the runner is up, which can take minutes when Java has to download: a second start is refused with "The server is already starting. Wait for it to come up." (a scheduled one is skipped), as are install, update, restore and delete. A backup may overlap a start.
- Live console over the tab's WebSocket, with command input and history. Each frame repeats the most recent lines and clients merge by sequence number, so a frame skipped while the socket is behind loses nothing.
- `server.properties` editor with form fields for common keys.
- EULA must be accepted when the instance is created.

### Resource packs

- A server has one resource pack, delivered to players by URL. Pick a Modrinth pack: its download URL and sha1 go into `server.properties` (`resource-pack`, `resource-pack-sha1`) and nothing is stored on the host. Players download it directly from Modrinth, so it works for any player however they reach the server (including tunnels such as playit.gg).
- Any compatible version can be chosen. Options: require the pack, and a prompt message. Changes apply the next time the server starts.
- Uploading your own pack is a future feature (see below).

### Instance page

Each instance has a dedicated page, `/instances/[id]`, with a shared header (name, loader and version, port, status, start/stop/kill) and a tab bar. Every module is its own nested route (`/instances/[id]/console`, `/files`, ...) so it can be linked to and loaded on its own.

| Module         | Purpose                                                                      | Milestone |
| -------------- | ---------------------------------------------------------------------------- | --------- |
| Console        | Live server output with command input and history                            | 1         |
| Settings       | Name, RAM, JVM args, port, auto-start, delete                                | 1         |
| Mods           | Search, install, update, remove mods; track installed mods                   | 3         |
| Resource packs | Pick a Modrinth resource pack as the server pack; require and prompt options | 3         |
| Files          | File manager and text editor, limited to the instance root                   | 4         |
| Logs           | Browse `logs/latest.log` and rotated `.gz` files with search and download    | 4         |
| Properties     | `server.properties` editor with form fields for common keys                  | 4         |
| Players        | Online players, whitelist, ops, bans, kick (RCON)                            | 4         |
| Backups        | Manual and scheduled backups, retention, restore                             | 4         |
| Schedules      | Cron tasks for this instance                                                 | 4         |
| Loader         | Update the loader build or Minecraft version, with a backup first            | 4         |

Console is the live server output with command input; Logs is the history of log files on disk.

### Loaders

| Loader         | Source                     | Notes                                                                                                |
| -------------- | -------------------------- | ---------------------------------------------------------------------------------------------------- |
| Vanilla        | Mojang version manifest    |                                                                                                      |
| Paper / Purpur | PaperMC API / Purpur API   | Plugins, not mods                                                                                    |
| Fabric         | Fabric meta                | Server launcher jar downloaded directly; newest stable loader and installer                          |
| Quilt          | Quilt meta + Maven         | Run `quilt-installer install server` headless; checksum from Maven (the meta API's hashes are wrong) |
| Forge          | Forge maven + installer    | Run installer headless (`--installServer`); handle `run.sh` / `@libraries/.../args.txt` for 1.17+    |
| NeoForge       | NeoForge maven + installer | Same as Forge                                                                                        |

### Mods and modpacks

- Installing or updating a mod, setting the server resource pack and uploading small files each hold the instance while they wait on downloads, with progress on its card. One runs at a time, also during a backup, so another is refused with a message saying to try again. The server can still be started meanwhile, and quick changes such as editing a file are still allowed.
- Search Modrinth and CurseForge from the instance page via a source toggle in Browse (defaulting to Modrinth; CurseForge is disabled with a hint until an API key is configured), filtered by the instance's loader and MC version. Quilt also accepts Fabric mods (in instances and in builder packs alike), and Purpur also accepts Paper/Spigot/Bukkit plugins. Paper-family instances show the tab as Plugins and install into `plugins/`; vanilla has no mods tab content.
- Install, update, remove; resolve required dependencies. Any compatible version can be chosen when installing, and an installed mod can be moved to a chosen version (including older ones). Update checks run per source (Modrinth by SHA-512 in one request; CurseForge by mod/file ID and Murmur2 fingerprint) and only offer stable releases. A mod is never cross-matched between sources.
- The Mods tab shows where each mod runs when the source reports it: "Client only" (warning), "Server only", or "Client" and "Server" badges (solid when required, muted when optional). The badges only warn: Modrinth's side flags are often wrong, so client-only mods are listed in the search (with the "Client only" badge), install like any other, and are turned off one at a time from their row. Mods recorded before this was kept learn it from Modrinth the first time the tab opens.
- Track installed mods (source, project ID, file ID, hash) in the DB so updates can be checked.
- Modpack import: Modrinth and CurseForge modpacks from the "From modpack" tab of the New Instance sheet (using the same source toggle), next to "From scratch" and "From local" (a pack decides the loader and Minecraft version, so it is not a separate screen). Search the chosen source (for Modrinth, packs marked unsupported on the server carry a "Client only" badge), pick a version, see a summary (Minecraft version, loader and build, files to download, client-only count when known, config files copied), then name, port, RAM and EULA.
  - The instance is created at once in an "installing" state and finishes in the background with visible progress, since a pack can be hundreds of downloads. It cannot start or be deleted while installing; an interrupted or failed install is marked failed with the reason.
  - Install: the loader's server, every downloadable file the pack lists, client-only ones too (checksum-verified, only from hosts allowed for that pack format), then `overrides/` and `server-overrides/` copied into the server folder. Mods known by their source are recorded so they appear in the Mods tab and can be updated.
  - When a CurseForge modpack hits files with third-party downloads disabled, the install finishes the loader, all downloadable files, and configs, releases the active job hold, and pauses the instance in a "needs manual files" state (blocking server start) showing direct CurseForge links and an inline upload dropzone until the missing jars are supplied or the install is cancelled.
- Modpack update: an instance created from a Modrinth or CurseForge modpack remembers the pack source, project, version, and a manifest of what it installed (`modpack.json`: the SHA-1 of every pack file and config file). Its Modpack card on the Settings tab (shown only for such instances) lists the pack's versions and previews an update, with nothing changed, before it is applied.
  - The old and new pack are compared against what is on disk. A mod or config is updated, added or removed only if it is still exactly what the pack installed; a file the player changed is left as it is and listed afterwards (a changed config the pack also changed can be replaced on request). Mods the player added, a mod the player deleted, the world, and a disabled mod (which stays disabled, with its new version) are handled the same way. Newest release is offered by default; going back to an older version is a deliberate choice.
  - Like a loader update, it needs the server stopped, runs in the background while the instance shows as installing, can take a "before update" backup, and builds everything (a new Minecraft version or loader build when the pack asks for one, every download, the changed configs) in `server.updating` first, so a failed download leaves the server as it was. A version that switches loaders is refused.
  - The Mods tab follows the files, and the Loader card warns that the pack decides the loader build. Instances imported before this existed have no record and cannot be updated this way.
- CurseForge files with third-party downloads disabled: for single mod/plugin installs or updates, show direct CurseForge links for the blocked jars with an inline upload dropzone to supply them; for modpacks, pause in "needs manual files" as above. Server resource packs require a direct download URL because Minecraft clients fetch them over HTTP.
- CurseForge API key: entered by the owner in Settings (masked input, Test, Clear; stored in `settings` as `curseforge.apiKey`) with an optional `MINECRAFTY_CURSEFORGE_KEY` environment variable fallback. No key ships with the project. Modrinth needs no key. See [ADR 0001](adr/0001-curseforge-support.md).

### Modpack builder

Build your own modpack on the panel, download it as a Modrinth `.mrpack`, and make servers from it. Done.

- **Entry point**: the sidebar's "Modpack builder" (it replaced the "Mods" placeholder) at `/modpacks`. Managing the mods of one server stays on that instance's Mods tab. Two panel permissions: `modpacks.read` (see packs, download them, use them to make a server) and `modpacks.write` (create, change, import, delete; implies read). Making a server also needs `instances.create`.
- **A pack** has a name, a description, a loader (fabric, quilt, forge or neoforge, the ones the format has a dependency key for) and its build, a Minecraft version, a revision, and files. Each file is pinned to one Modrinth version, its hashes and its download URL, and keeps Modrinth's client and server flags. Required dependencies come in with a mod, pinned the same way and marked as needed by another mod; one with no compatible version is skipped and reported. The newest release is chosen unless a version is picked. Mods are added with the same search and version picker as the instance Mods tab, filtered to the pack's loader and Minecraft version.
- **Revisions**: every saved change adds one to the pack's revision, which is also the `.mrpack`'s version. An instance made from a pack records the pack and revision (`from_pack_id`, `from_pack_revision`).
- **Pages**: `/modpacks` is a data table of packs (search, sort, pages) with New pack, Import .mrpack, and per row download, duplicate and delete. Each pack has a page per section under `/modpacks/[id]/` (`/modpacks/[id]` opens Mods; old `?tab=` links still land in the right one): Mods (the pinned files with their sides, a version picker per mod, remove, and Browse to add more), Resource packs (one list: the server resource pack that servers made from the pack start with, tagged and first, then the client packs that go in the `.mrpack`; Browse adds a pack for players, or makes one the server pack from its split button), Configs (config files as a folder tree, with an editor beside it: open, edit, create, rename or move, upload files or folders, and remove) and Settings (name and description, icon, Minecraft and loader version, delete). Mods and Resource packs keep their Installed or Browse tab in the URL as `?view=browse`.
- **Changing the Minecraft version** first checks every mod: it shows how many carry over and which have no version, and changes nothing until applied. If any have none, the only way forward is "Remove those and change"; otherwise "Change to X". Files that are not from Modrinth cannot be checked and are left as they are.
- **Config files** live in three folders, as in a `.mrpack`: `overrides/` (for servers and players), `server-overrides/` (servers only, replacing the same file from `overrides/`) and `client-overrides/` (players only), on disk under `data/packs/<id>/`. Every config path starts with its folder (`overrides/config/a.toml`). A server made from the pack gets `overrides/` with `server-overrides/` on top and never `client-overrides/`, also when it is updated to a newer revision; a revision that only changes `client-overrides/` changes no server file. The three folders go into the `.mrpack` as they are (empty ones left out), and an import keeps them apart. Packs made before this had their files in `overrides/` and need no change. Host code is the owner's in all three.
- **Editing config files** happens in the browser, in a code editor (Monaco) with syntax colours. A text file (the same types the instance file manager edits, at most 2 MB, never a binary one) opens beside the file list; a phone gets a plain text box instead. JSON, YAML and TOML show their mistakes as they are typed (JSON accepts comments and a trailing comma, as Minecraft does). Format tidies JSON, YAML, TOML, XML and Markdown and keeps every comment; a file it cannot read is left as it is and the message says why. INI-style files (`.properties`, `.cfg`, `.conf`, `.ini`), `.json5`, `.txt`, `.log` and `.snbt` get colours only. A save adds one revision, and saving text that has not changed adds none. A file is saved with the version it was opened from, so a save over someone else's newer edit is refused, with a Reload. A new file or folder is named inside the folder picked in the tree (the server folder if none), like an upload; a new file exists on save; until then it is in the tree with a blue dot, and a file with unsaved edits has an amber one. Leaving an unsaved new file asks first, and it can be saved empty. The file tree is a panel for the pack, with icon buttons for New file, New folder, Upload files and Upload a folder. It always shows the three folders, even empty; each has a tooltip saying what it is for, and none of them can be renamed, moved, deleted or chosen, though everything inside them can, also from one folder to another. Picking a folder or a file sets where those go; with nothing picked it is `overrides`, and clicking an empty part of the tree goes back to it, which a hint below the tree says. Files and whole folders can also be dropped on the panel (into `overrides`) or on a folder in it. A file in `overrides/` that `server-overrides/` also has shows an info icon: servers use the other copy. A request carries up to 200 files or 32 MB and adds them as one revision, all or none, so a large folder is a few revisions. A folder that is new, or that lost its last file, stays in the tree marked empty until the page is reloaded or it is deleted, because the `.mrpack` has no empty folders. Renaming or moving a file, or a folder with everything in it, waits for Save all like an edit does (see below). Files and folders can also be moved by dragging them onto a folder (or onto a file, meaning its folder), or onto the empty space around the tree to move them to the server folder; a folder cannot be dropped into itself. Dragging a row that is chosen drags everything chosen (a count shows while dragging) and stages the move together, with the bulk Move's rules; a row that is not chosen drags alone, and a folder only accepts a drop it can take whole. The rename dialog stays as the keyboard way. Deleting a folder deletes everything in it, also when saved (a folder made in the browser and still empty is just forgotten). Switching file never loses an edit, because every opened file keeps its own text and undo history; leaving the page or closing the tab with unsaved edits asks first. A Discard button beside Save puts the file back to its saved text (undo brings the edits back), or drops an unsaved new file. Host code (`.jar`, scripts, `user_jvm_args.txt`) may only be added, edited or renamed to and from by the owner; each change is in the audit log.
- **Several config files at once**: edits, new files, moves and deletes all wait until Save all, and are saved together as one revision. A floating bar shows `N unsaved files` with Save all and Discard all (Discard all asks first and takes away every waiting change, moves and deletes included). A file with edits has an amber dot in the tree. A moved file shows at its new place with a blue dot and an undo button, and a deleted one stays in the tree, struck through with a red dot and a button to keep it; it still holds its name, so nothing can be moved or made over it until it is saved or kept. Save all is all or none: it checks every move, delete and file first, and if one is out of date, refused, too large or lands on a name that is taken, nothing is saved, the bar says which file, and it gets a red dot (the Reload action on the message re-reads it). Moves are applied so two files can swap names. A moved file is opened and saved from where it is on the server until then, and a folder emptied by moves or deletes is removed when saved. The header's Save saves the open file's edit together with its own move, and nothing else. Rows have a checkbox that replaces the icon on hover (a long press on a touch screen chooses a row and shows the checkboxes on all of them); choosing a folder chooses everything in it, and a file that is waiting to be deleted cannot be chosen. A bar for the choice offers Delete, Move (to a folder chosen in the folder picker, each keeping its name, nothing is staged if one name is taken) and Download as a zip (folders kept; readers can download too; only for files already saved where they are). Delete and Move are staged, not asked about, because Discard all undoes them. Saving follows the same owner-only rule for host code as everything else, and the audit log lists the files.
- **Icon**: a pack can have an image (PNG, JPEG or WebP, at most 2 MB, recognised by its first bytes, not its name), uploaded and removed on the Settings tab. It is stored as `data/packs/<id>/icon.<ext>` and served at `/modpacks/[id]/icon?v=<file time>` to anyone signed in, so a changed icon is a new address. It shows in the pack list, the pack page, the From local list, and as the icon of servers made from the pack. The format has no place for it, so it is not in the downloaded `.mrpack`, and an imported pack starts without one. Duplicating a pack copies it.
- **Format**: Modrinth's `.mrpack` (`modrinth.index.json` plus `overrides/`, `server-overrides/` and `client-overrides/`) and CurseForge manifest `.zip` (`manifest.json` plus `overrides/`). Export (`GET /modpacks/[id]/export`) streams `.mrpack` when every pinned file is from Modrinth, and streams a CurseForge manifest `.zip` when the pack contains any CurseForge file (since `.mrpack` disallows `forgecdn.net` and CurseForge terms forbid bundling jars in `overrides/`). Import (`POST /modpacks/import`, up to 60 MB) accepts either `.mrpack` or a CurseForge manifest `.zip`: each file known by its source gets its project and version back so it can be re-pinned, any other file is kept as it is, and a pack with no mod loader is refused.
- **From local** is a third tab in the New Instance sheet (when the user has `modpacks.read`), and "Make a server" is on the pack page. Both ask for the name, port, memory and EULA and create the instance with the same background install as a Modrinth modpack: the loader's server, each file checksum-verified, then the pack's config files. The pack is turned into an in-memory `.mrpack` and installed through the same code path. These instances have no Modrinth project, so they have no Modpack tab for updating from Modrinth.
- Not built: dependency-aware removal (removing a mod does not remove the ones it brought in), and updating a server to a newer revision of its pack.

### File manager

- Browse, create, rename, delete, upload, download inside the instance's server folder only. The current folder is in the URL (`?path=`), with breadcrumbs.
- The file manager fills the whole tab: the header (back button, breadcrumbs, toolbar) stays put and only the file list scrolls, with its column headers sticky. The back button goes up one folder and is disabled at the root. While a folder loads, the list shows skeleton rows as tall as real ones.
- The list is a TanStack Table (headless; the markup is ours). Name, Size and Modified sort in either direction and folders always stay on top. Rows have checkboxes and a select-all; a floating bar then shows what is chosen with Delete (one confirmation), Move, Download as a zip and Clear. Delete and Move are all or nothing: each item is checked as the single action would be (protected files, the owner-only code rule for what is inside a folder that moves, a world a running server keeps, and no changes while the folder is busy), and one refused item, named in the message, stops them all. Move opens a folder picker (below), each item keeps its name, and nothing moves if a name is taken or a folder would go into itself. The zip keeps the folders. A selection belongs to its folder and clears when you leave it.
- Rows can also be moved by dragging them with the mouse (not on a touch screen, where Move is the way). Drop on a folder row, on a crumb or on the back button to move into that folder, each item keeping its name. A target lights up only when it can take all that is dragged: not a dragged folder or one inside it, and not where they all are already. Dragging a row that is chosen drags everything chosen (a count shows while dragging); a row that is not chosen drags alone. Locked install files and the world of a running server cannot be dragged, nor dropped on. It goes through the same all-or-nothing move as the Move dialog, so every rule above applies and one refused item stops the move.
- **Folder picker**: the Move dialogs of the instance file manager and the pack builder choose the destination in a small file manager that lists only folders. It shows the path being shown (`server/config`, or `pack/overrides/config` in the builder); the folder being shown is the destination, and the button reads `Move to config/sodium` (`Move to the server folder` at the top) and is off when every item is already there. Clicking a folder opens it, and a `..` row (not at the top) goes up. It opens at the current folder (in the builder, the folder picked in the tree, or the server folder), or the nearest folder above it that can take the move. Folders that cannot take the move are left out: the folders being moved with everything inside them and, in the instance file manager, the locked install folders and the world of a running server. New folder names a folder inside the one shown, opens it and marks it New in the list; nothing is written until Move, so closing the dialog leaves nothing behind (the move itself makes the folder).
- Download a file as it is, or a folder as a zip streamed from disk (the panel has its own zip writer, since Windows has no `zip` tool and Linux often lacks one). Symlinks are skipped when zipping.
- Text editor for configs, the same code editor as the pack builder (syntax colours, JSON/YAML/TOML mistakes marked as you type, Format for JSON, YAML, TOML, XML and Markdown, a plain text box on a phone): `.properties`, `.json`, `.json5`, `.toml`, `.yml`/`.yaml`, `.cfg`, `.conf`, `.ini`, `.txt`, `.mcmeta`, `.xml`, `.md`, `.snbt`, `.log`; at most 2 MB and binary files refused. Every opened file keeps its own edits and undo history, so closing the editor or opening another file never loses an edit: an edited row has an amber dot, and a floating bar shows `N unsaved files` with Save all and Discard all. Save all writes the files together, all or none (each must still be the text it was opened as, or it is refused as changed since, named in the message with a red dot, and Discard then re-reads it); the sheet's own Save and Discard apply to its file. Moving between folders keeps the edits; leaving the page or closing the tab with unsaved edits asks first.
- Uploads: an Upload button in the file manager's toolbar opens a dialog with a drop zone that takes files or a whole folder (folder structure is kept). The zone itself is only a drop target; "Choose files" and "Choose a folder" buttons open the pickers. Once files are chosen, the zone shows them as attachments with a state per file (waiting, uploading, uploaded, failed), which can be removed or added to before sending, and a Cancel button while sending. A file with the same name is replaced. Files (or a whole folder) dragged in from the desktop can also be dropped on a folder row: the row lights up, and the dialog opens for that folder with what was dropped already queued, so it can still be reviewed before sending. Locked install folders, the world of a running server and plain file rows do not take a drop.
  - Files up to 8 MB go out in batches (at most 32 MB and 200 files) as one remote command each.
  - Larger files, up to 10 GB, go out in 4 MB pieces, three at a time, as remote commands against a server-side upload session (`begin`, `piece`, `progress`, `finish`, `abort`). Pieces are written at their position in a temporary file outside the instance, optionally checked by SHA-256, and moved into place on finish. A failed piece is retried (three times, backing off) and resent when it gets no answer for two minutes; a file that still fails keeps its session, so Retry sends only the missing pieces. Cancel discards the session and its temporary file. Sessions expire after an hour idle and are cleared on panel start; the disk's free space is checked up front.
  - Progress shows per file and overall, by bytes, and moves one piece at a time.
  - The adapter's request body limit is 64 MB, which a piece or a batch stays under. Only signed-in users may send large request bodies (anonymous requests over 64 KB, or of unknown length, get a 413 before anything reads them).
- Path safety on every operation: `..`, absolute paths, Windows drive paths and NUL bytes are refused, and a path is checked through symlinks, so a link pointing outside the instance cannot be listed, read, written, created in, deleted from or uploaded into. New names are one plain name, never a path; the instance folder itself cannot be renamed or deleted.
- Protected files: the files a server cannot start without (`server.jar`, `fabric-server-launch.jar`, `quilt-server-launch.jar`, `forge-*.jar`, `eula.txt`, `run.sh`, `run.bat` at the root, and the `libraries/` folder with everything in it) cannot be deleted, renamed, or replaced by an upload, a new file or a new folder, whichever route the request takes (names compare without case, trailing dots or spaces). The listing marks them locked: a lock icon, disabled Rename and Delete, and no selection checkbox. Text files among them, such as `eula.txt`, can still be edited. This guards against accidents; it is not a security boundary, since the console can do anything. Planned: warn before touching `world/`, `ops.json`, `whitelist.json` and `server.properties` while the server runs.

### Logs

- Lists `logs/latest.log` first, then rotated logs (`*.log`, `*.log.gz`, newest first), and shows the last 2,000 lines of the chosen file with line numbers; "Show 2,000 more" extends it to 20,000. WARN and ERROR lines are coloured. Rows are virtualized with TanStack Virtual, so a 20,000-line log keeps about 50 rows in the DOM. The viewer fills the page; the content inside it is as wide as the log's longest line, so long lines scroll sideways, and line numbers stay in view while scrolling. A Wrap toggle wraps long lines instead; rows are then measured, since their heights differ.
- A Live toggle (on by default for `latest.log`) follows the file: the server watches it and streams new complete lines through a live query, and the view sticks to the bottom until you scroll up, when a "Jump to latest" button appears. When the server restarts and `latest.log` is replaced, the view reloads. Refresh reloads by hand; the Console remains the place for the server's own live output.
- Search scans the whole file (rotated logs are decompressed as a stream, capped at 512 MB of text) and shows the first 500 matching lines with the match highlighted and the total count; "Aa" matches case.
- Empty results use the `Empty` component: no logs yet, an empty log, a search with no match (as do empty folders, empty mod and pack lists, and the instance list).
- Download goes through the file manager's download route. Only plain log names are accepted (never a path), and a log that is a symlink is not listed or read.

### Properties

- A form for the common `server.properties` keys in five groups (General, Performance and limits, World, Access, Gameplay), one card under another: checkboxes for booleans, number fields with their range, selects for game mode, difficulty and world type, and text for the rest. Keys in the file that have no field appear under "Other properties" and can be edited but not added. A select shows a value outside its options (`level-type=minecraft:custom`) rather than losing it. Form and File tabs above it (kept in the URL as `?view=file`) switch to the whole file in the code editor, without the port, resource pack and RCON lines, which saving keeps from the file as they are. File can add keys and comments; a save checks every line (key=value, a valid name, no managed key, no key twice, valid values for known keys) and names the first wrong line, writing nothing. Unsaved edits in one tab must be saved or discarded before switching.
- Values come from the file, with Minecraft's defaults for keys it lacks (the file only exists after the server first runs). Saving writes just the keys that differ from what the server would use now, keeps comments, order and unknown lines, and is refused as a whole if any value is invalid (range, options, no line breaks, at most 1,000 characters), which the form also shows beside the field.
- Keys the panel sets itself (`server-port`, the resource pack keys, RCON) are hidden and refused; the port lives in Settings and the pack in Resource packs. Changes apply when the server next starts, and a running server shows a notice saying so.

### Backups

- A backup is a zip of the server folder in `backups/<instance id>/<timestamp>.zip`, outside the instance folder so deleting or restoring the server never touches it. Streamed to disk (nothing is buffered), written to a `.partial` file first and renamed when complete, and refused up front when the disk could not hold it. One backup or restore per instance at a time.
- A running server is paused first: `save-off`, then `save-all flush`, and the backup waits for the server's confirmation (it fails rather than copy an unflushed world); `save-on` is sent afterwards even when the backup fails.
- Excludes: paths relative to the server folder, one per line (default `logs` and `crash-reports`); a folder leaves out everything in it. Symlinks are never followed.
- Retention: keep the newest N manual and scheduled backups (default 5, empty keeps all); backups made just before a restore are never pruned.
- Restore needs the server stopped. It first backs up what is there ("Before restore"), unpacks the archive next to the server with every path checked and every file's size and CRC verified, and swaps it in only when that succeeded, so a damaged archive leaves the server untouched. Excluded paths (logs) are carried over from the old folder. Mods tracked in the panel may no longer match the restored files.
- Download goes through `/instances/[id]/backups/download?backup=<id>`.
- Limits: the zip writer has no Zip64, so a backup is limited to 4 GiB and 65,535 files, and a larger server fails with a clear message. Zip64 is the follow-up if that bites.
- Scheduled backups come from scheduled tasks and are pruned by the same retention.

### Loader update

- Moves an instance to the newest build of a Minecraft version, which may be the current one (a build update) or another (an upgrade or a downgrade). Only the newest build of a version is offered; the Loader card on the Settings tab shows the installed build and whether a newer one exists.
- The server must be stopped. The instance shows as installing while it runs in the background, with progress, and the outcome of the last update stays visible on the tab.
- The new loader files are built in `server.updating` next to the server (the installer runs there for Quilt, Forge and NeoForge) and swapped in only after the install succeeded, so a failed download or installer leaves the old server exactly as it was. The swap first removes what the old loader left that would be picked up ahead of the new files (`libraries/`, `forge-*.jar`, `run.sh`) and never overwrites `user_jvm_args.txt`.
- "Back up first" is on by default; the backup is kept as "Before update" and is never pruned.
- Upgrading warns that the world is converted when the server next starts, downgrading warns that it can be damaged, and changing version warns about the installed mods (check the Mods tab for compatible versions afterwards). A Java version chosen by hand that is too old for the new Minecraft version goes back to automatic.
- A panel restart during the swap marks the install failed, like any interrupted install.

### Players

- RCON is how the panel runs commands and asks who is online. It is switched on at every start: the panel gives each instance an RCON port (from 25575 up, never a game port) and a random password, kept in its database and written to `server.properties` (`enable-rcon`, `rcon.port`, `rcon.password`, hidden in the properties editor), and never sent to the browser. A server started before this existed has RCON after its next restart, and the tab says so. Note that Minecraft listens for RCON on every interface, so do not forward the RCON port; the password is the only protection.
- Tabs: Online (who is on, as refreshed every five seconds; kick with a reason, ban, make or remove operator, add or remove from the whitelist), Whitelist (with an on/off switch), Operators, and Banned (players and IP addresses). The lists are read from the server's own files (`whitelist.json`, `ops.json`, `banned-players.json`, `banned-ips.json`), so they show with the server stopped too.
- Running server: each change is a command over RCON (`whitelist add`, `op`, `ban`, `kick`, `ban-ip`, ...), so it takes effect at once and the server does its own checks; its answer is shown as it came, since a server replies in plain text whether or not it did what was asked. Stopped server: the panel edits the files itself, looking a name up with Mojang on an online-mode server (offline mode computes the offline UUID), and cannot kick, as nobody is online.
- Names are checked against `^\.?[A-Za-z0-9_]{1,16}$` (the "." is Floodgate's prefix for Bedrock players), a reason must be a single line of at most 200 characters, and an address must be a real IPv4 or IPv6 address, before anything becomes a command.

### Scheduled tasks

- A task belongs to an instance and has a name, a cron expression, an action and an on/off switch. Actions: start, stop, restart, back up, or send a console command. Presets cover the common times (every day at 04:00, every Monday, every 6 hours, ...), and the field takes any five-field cron expression: lists, ranges, steps (`*/15`, `10-20/5`), month and weekday names, `7` as Sunday, and the `@hourly`/`@daily`/`@weekly`/`@monthly`/`@yearly` shortcuts. As in cron, when both day-of-month and day-of-week are given, either one matching is enough. The form shows the next few run times as it is typed, and a mistake says what is wrong.
- A clock in the panel wakes once a minute, just after the minute turns, and runs every switched-on task whose expression names that minute. A minute is handled once, so a late timer cannot run a task twice, and a task still running (a restart waiting for the server to stop) is never started again. Times are the clock of the machine the panel runs on. A task whose time passes while the panel is down is skipped, not made up.
- What each action does: start leaves a running server alone; stop asks for the usual graceful stop (the world is saved) and skips a stopped server; restart stops, waits up to three minutes for the server to be gone, then starts it (and gives up without starting a second copy if it never stops); back up makes a "scheduled" backup named after the task, with the save-off handling and retention of any backup; a command is typed into the console of a running server and skipped when it is stopped. A task that cannot run is recorded as skipped or failed with the reason, never as a crash.
- A stop or restart can warn players first: with a warning of N minutes the server says "The server is restarting in N minutes" (or "stopping") N minutes before, and again a minute before. The warning goes through the console (`say`), so it needs no RCON, and is not sent to a server that is not running.
- The list shows each task's next run and how the last one went; a task can be run now, edited, switched off or deleted from there. Planned: a dashboard card for tasks due soon.

### Live stats

- A sampler in the panel reads every three seconds and keeps the newest reading (and the last sixty of the host's CPU and memory, for the trend lines). The dashboard and the instance header subscribe to it as a live query.
- Host: CPU busy share between two readings, memory in use (what Linux calls available, not merely free) out of the total, uptime and core count.
- Per running server: its CPU as a share of the whole host's CPU (all cores = 100%, so it adds up with the host figure and a server using one core of four reads 25%), resident memory of the Java process, uptime, and the players online and the maximum. CPU and memory come from `/proc` on Linux and from `ps` on macOS; Windows reports neither (shown as a dash) and still gets uptime and players. A stopping server still counts, since it is still using the machine. A restarted server's CPU reading starts afresh rather than from the previous run.
- Players come from RCON every ten seconds, not on every reading; a server that cannot say shows a dash.
- Storage: the volume holding the data folder (used and free), the size of every server folder, and the size of every backup. Walking a world is the slow part, so folder sizes are measured one server after the other every five minutes (first a few seconds after start) and the last figure is shown in between; links are never followed.
- The instance header shows the running server's CPU, memory, uptime and players next to its version and port.

### Dashboard

The home page (`/`) shows how the host and the servers are doing and lets you act on a server without opening it. The demo content that came with the shadcn dashboard block, and the chart and drag-and-drop libraries it needed, are gone.

- Cards: CPU with a trend, memory (used of total, with a bar and a trend, and how much the servers account for), storage (used, free, servers and backups), servers (running of total, and how many are installing or failed), players online across running servers, and maintenance (the next scheduled task across every server, the last backup, and how many servers have never been backed up).
- Servers table: every instance with its loader and Minecraft version, uptime, status (installing and failed included), CPU, memory, folder size and players. Sortable by server, status, CPU, memory, disk and players (a row with no figure always sorts last), and filterable by All, Running, Stopped and, when there are any, Problems. Per row: start for a stopped server, restart and stop for a running one (kill stays on the instance page). The numbers update live.
- Only servers the signed-in user may view appear. The CPU, memory and storage cards need `host.view`; the server returns zeros without it, and the maintenance card covers only their servers.

### Users and permissions

Modelled on sv-erp's authorization and its role management page: a permission catalogue in code, ranked roles that are plain lists of permissions, and rules that stop anyone from granting more than they have. There is no Deny: a role either includes a permission or it does not, and what a user gets is the sum of their roles.

- **Owner**: the account made at first-run setup. There is exactly one. The owner holds every permission, is not subject to rank, cannot be deleted, and nobody can act on them. Every other account is a plain user, with no roles and so no access until given some; there is no "admin" account type. Ownership cannot be transferred yet.
- **Catalogue** (`permissions.ts`, helpers in `permission-define.ts`): each permission has a label, a scope, an optional `implies` list, and optional `hierarchical` and `ownerOnlyGrant` flags. `validateRegistry()` runs at startup and throws on an unknown implied key, an implication cycle, or a per-server permission that implies a panel one.
  - Per server: logs, console, players, start/stop (`control`), files, properties, mods, modpack, resource-packs, backups, schedules, loader, settings. Each opens the tab of that name, except loader and modpack, which are cards on the Settings tab (any of settings, loader or modpack shows that tab). There is no separate View permission: holding any permission on a server is what lets someone see it, and a server where they hold none answers 404.
  - Panel-wide: `host.view` (host CPU, memory and storage), `instances.create` (also the New instance flows and modpack import), `instances.delete`, `roles.read`, `users.read`, `users.write` (implies users.read; hierarchical; owner-only grant), `roles.write` (implies roles.read; owner-only grant), `roles.assign` (implies users.read and roles.read; hierarchical).
- **Roles**: a name, a description, a rank from 0 to 99 and a list of permissions. A role grants what was picked plus what that implies; the page shows an implied permission switched on and locked with "Included with X". A role may be empty. The panel ships no roles: the owner makes them all, and a new panel starts with none. Deleting a role keeps the row (soft delete): people who had it stop getting anything from it, and the name is free again.
- **Assignment**: a user may hold several roles, each on one server or panel-wide (on every server and on the panel); what they grant adds up. Panel permissions only come from panel-wide roles, so a per-server role can never reach panel power.
- **Anti-escalation** (`grants.ts`): to create or edit a role you need `roles.write`; an owner-only permission can only be added by the owner; anyone but the owner can only put in permissions they hold panel-wide themselves (an addition to sv-erp's rules); the role's rank must be below your own. A role is locked for you (`read-only`, `rank`, `held`, `owner-only`) when you cannot change it, and the page says why. To use a hierarchical permission on a person (`canActOnRecord`) you must hold it, the person cannot be you or an admin, and the rank of your role that grants it must exceed the person's highest rank. To assign a role you need `roles.assign` on that person and the role's rank must be below yours, and only the owner may assign a role that grants an owner-only permission.
- **Host code** (`host-code.ts`): a file Java, a loader or the system runs as code (`.jar`, `.class`, scripts, native libraries, `user_jvm_args.txt`) could run anything on the host, which no per-server permission is meant to give. So only the owner may change the JVM arguments, add, edit or rename-to such a file in the file manager, add one as a pack config file, or import a `.mrpack` with code in its config files or a file Modrinth does not know by hash.
- Evaluation is fresh on every call, so a changed role or assignment applies on the next request.
- **Sidebar**: an item shows only when the user holds a permission tied to it (`nav-access.ts`). Instances: any server permission or `instances.create`; Modpack builder: `modpacks.read`; Users: `users.read`; Roles: `roles.read`; Audit log: `audit.read`; Settings: the owner only. There are no sidebar items for Backups or Schedules: they live on each server's own tabs. A per-server permission counts when held on at least one server. The Dashboard always shows. The owner sees everything.
- A server a user has no access to answers 404; a server they can see but a feature they lack answers 403. Every remote function and download route checks on the server (`requireUser`, `requirePermission`, `requirePanel`, `requireOwner`), and a test fails if an export has none. The page also hides what a user cannot use and sends a link to a forbidden tab to the first tab they may open.
- **Roles page** (`/roles`, needs `roles.read`; copied from sv-erp): a list on the left (an Owner row that outranks all, then roles highest first, a search box, "New role") and the selected role on the right, with a Display tab (name, description, delete) and a Permissions tab (a switch per permission, in sections: Server, Host, Instances, Roles, Users). Roles are ranked by dragging them in the list; a role ranked at or above yours cannot be moved, and a locked one cannot be dragged. Edits and the new order are drafts kept while you look at other roles and saved together from a floating bar, all or nothing. On a narrow screen the list and the details are two screens. New roles start at the bottom with no permissions. The drag uses `@flexiboards/svelte` (MIT).
- **Users page** (`/users`, needs `users.read`): a data table (TanStack Table, the kit copied from sv-erp into `components/data-table`, with search, sorting, pagination and row selection; state lives in the URL). Newest accounts first by default; columns User, Roles and Created sort. Per row, when allowed: give roles, set a password, delete. Bulk actions on the selected rows (the owner, yourself and anyone you may do nothing to cannot be selected): Give role (adds one role, panel-wide or on a server, keeping the roles they have there) and Delete. Each person is checked on its own on the server; those refused are skipped and named in a toast. Add a user (no roles) is the page's button. The access sheet has one row for "All servers and the panel" and one per server, each a multi-select of roles; roles ranked at or above yours are disabled.
- Safeguards: the owner cannot be deleted, nobody can delete themselves, anyone may change their own password, and changing someone else's password signs them out everywhere.
- Session auth with hashed passwords (`Bun.password`, argon2).
- Not taken from sv-erp: invitations and multi-tenancy, which are not part of authorization. Not planned: instance groups or tags, and Deny rules.

### Audit log

Who did what, and when. Done.

- **What is recorded** (`server/audit.ts`, table `audit_log`): each entry has a time, who (the signed-in user, or "Panel" for what the panel does on its own, such as a scheduled task), a dotted action name, a one-line summary, and the server it concerns, if any. The actor's and the server's names are copied in, so an entry still reads after the account or the server is gone.
  - Per server: start, stop, restart, kill, create, delete, retry install, settings changes (which fields), console commands run, files saved, created, renamed, deleted, uploaded and downloaded, properties edited (which keys), mods installed, removed, enabled, disabled and updated, resource packs, backups made, restored, deleted, downloaded and their settings, loader and modpack updates, whitelist, operator, ban and kick actions, and schedule tasks added, changed, deleted, turned on or off and run.
  - Panel-wide: sign-ins and failed sign-ins, the owner account at setup, users added, deleted or given a new password, roles given and taken away, roles created, changed (renamed or permissions), reordered and deleted, and modpacks in the builder created, imported, copied, renamed, deleted and moved to another Minecraft version, with their mods added, removed and re-pinned, config files added and removed, and icon changed and removed.
  - Not recorded: reading (viewing pages, listing files), and anything that is only a draft until saved.
- Writing an entry never fails the action: a failed write is logged and dropped. An entry is written after the action succeeds, except a server delete, which is written first so the name can still be looked up.
- **Who sees it**: an instance permission `audit` opens the "Audit log" tab of that server (only that server's entries); a panel permission `audit.read` opens `/audit` (everything, with a Server column) and the sidebar's "Audit log". The owner sees both.
- **Pages**: a data table (search, sort by time, who or what, pages), newest first, showing the latest 1,000 entries.
- **Retention**: entries older than 180 days are deleted at start and once a day.
- Not built: an export, filtering by person or action, and entries for what the runner process does on its own (a server crashing, the panel starting servers at boot).

## Release packaging

Done, except that the Windows and arm64 builds are not run here.

- Development and the plain build run as Bun (`bun build/index.js`). `MINECRAFTY_COMPILE=1 bun run build` (or a Bun target such as `bun-linux-arm64`) makes one executable at `build/server` through adapter-bun's `buildOptions.compile`. CI builds `bun-linux-x64`, `bun-linux-arm64` and `bun-windows-x64` in one job per target on a Linux runner.
- The client files are embedded by the adapter. The database migrations are bundled into the server (`server/db/migrations.ts`) and applied at start the way drizzle's `migrate` does, so no `drizzle/` folder is needed and the binary starts from any working directory. (A pre-migrated `.db` was considered: it could seed a new install but could not upgrade an existing one.)
- The runner is the same binary started as `minecrafty runner <instanceDir> <id>`: `src/instrumentation.server.ts` sees that argument before anything else loads and becomes the runner, so no web server, database or scheduler starts. Under Bun the runner stays a script.
- Plain http works with no setup. The adapter assumes TLS ends at a proxy and builds an https origin unless a header names the scheme, which would fail the cross-site check for a panel opened as `http://host:3000`. Unless `PROTOCOL_HEADER` is set, the same file sets the scheme from the proxy's `X-Forwarded-Proto` if there is one, and http otherwise.
- The build output stays runnable with plain Bun as a fallback (e.g. if unsigned Windows binaries hit antivirus problems).
- `.github/workflows/ci.yml` checks, lints, tests and builds on every push and pull request. `.github/workflows/release.yml`, on a `v*` tag, repeats those checks, builds the three executables and publishes them with `SHA256SUMS`.

## Install scripts

Done; `install.sh` is tested with a local binary in a scratch root, `proxmox-lxc.sh` is only syntax-checked, and `install.ps1` has not been run. The download URLs point at `chrlstnmru/minecrafty`; a fork sets `MINECRAFTY_REPO` / `-Repo`.

| Script           | Target                     | Does                                                                          |
| ---------------- | -------------------------- | ----------------------------------------------------------------------------- |
| `install.sh`     | Debian/Ubuntu, Proxmox LXC | Download panel binary, create user + data dir, systemd unit                   |
| `install.ps1`    | Windows 10/11, Server      | Download panel binary, register Windows service (WinSW)                       |
| `proxmox-lxc.sh` | Proxmox VE host            | Create Debian LXC (prompts for CPU/RAM/disk/storage), run `install.sh` inside |

- Each download is checked against the release's `SHA256SUMS` and refused if it does not match.
- `install.sh` puts the program in `/opt/minecrafty`, data in `/var/lib/minecrafty` (owned by a `minecrafty` system user) and settings in `/etc/minecrafty/minecrafty.env`, which is only written the first time so edits survive an upgrade. The unit uses `KillMode=process`, so stopping or restarting the panel leaves the game servers (each in its own runner) running. `--uninstall` removes the service and program; `--purge` also removes the data; `--no-service` installs files only. `MINECRAFTY_ROOT` puts everything under another folder, for trying it without root.
- `install.ps1` uses WinSW (pinned) to run the executable as the `Minecrafty` service, opens the port in the firewall, and keeps the port from an earlier run. Windows stops every process of a service with it, so game servers stop with the service, an upgrade included.
- `proxmox-lxc.sh` asks for the container ID, hostname, cores, memory, disk, storage and bridge (or reads them from variables), creates an unprivileged Debian 12 container that starts with the host, and runs `install.sh` in it.
- Java is not installed by the scripts; the panel downloads the Temurin JRE each instance needs (it needs `tar`, which `install.sh` makes sure is there).
- Scripts print the panel URL and the first-run setup link when done.
- Re-running a script upgrades in place, restarting the panel only when the program changed.

## Milestones

Estimates assume one developer working part-time (evenings).

1. **Core** (~2 weeks): Bun adapter, Drizzle schema, auth + first-run setup, runner process, start/stop, live console, Vanilla + Paper/Purpur, auto-start on boot, instance page shell with Console and Settings.
2. **Loaders** (~1–1.5 weeks): Fabric, Quilt, Forge, NeoForge, Java auto-download.
3. **Mods** (~2.5 weeks): Modrinth + CurseForge search/install/update, dependency resolution, modpack import, resource pack manager.
   - **3b. Modpack builder** (~2 weeks, estimate): `/modpacks` list and editor, mod search and pinning with dependency resolution, config files, revisions, the "From local" tab, replacing the sidebar's Mods item.
4. **Operations** (~3 weeks): file manager (done), logs viewer (done), `server.properties` editor (done), backups (done), loader update (done), player management (done), scheduled tasks (done), live stats and the dashboard (done), permissions UI and roles (done), audit log (done).
5. **Install** (~1 week): `install.sh`, `install.ps1`, `proxmox-lxc.sh`, `bun build --compile` release binaries + CI (done).

## Future features

Not built, deliberately. Custom resource pack upload was implemented once and then removed (commit `4bb5df5` has a working version to start from) because its cost and exposure outweighed the benefit for now. Custom mod upload was never built.

### Custom resource pack upload

Upload a `.zip` and use it as the server pack instead of a Modrinth one.

- Validation: a real zip with `pack.mcmeta` at its top (nested is rejected, Minecraft rejects it too), at most 250 MB (the client's own limit).
- A server resource pack is fetched by players over HTTP, so the panel has to serve it. That needs a public, unauthenticated route (it was `/packs/<instance>/<sha1>.zip`, serving only the instance's current uploaded pack under its own sha1) and an address players can reach.
- Needs an admin-set "public address of this panel", with pack URLs rewritten when it changes, and a warning when it is a local address.
- Prefer serving packs from a separate pack-only listener on its own port, so a tunnel (playit.gg and similar raw TCP tunnels) or reverse proxy can expose just that port and the panel stays private. Exposing the whole panel to serve one file is the main downside of the first version.
- Costs: players download up to 250 MB each from the host (bandwidth), the adapter's default 512 KB request limit has to be raised for uploads, and free tunnel addresses can change, which makes every player download again.
- Implementation notes: SvelteKit hands remote-form files over as a lazy `Blob`, not a `File`, so validate with `instanceof Blob`; the shadcn `Input` binds `value` on file inputs and clears the chosen file, so use a plain file input there.

### Custom mod and plugin file upload

Drop in a `.jar` that is not on Modrinth or CurseForge (private mods, forks, plugins from other sites).

- Stored in `mods/` or `plugins/`, tracked as a manually installed entry (no project or version ids, so no update checks, no dependency resolution, no compatibility filter).
- Validate that it is a jar with the expected metadata (`fabric.mod.json`, `quilt.mod.json`, `META-INF/mods.toml`, `neoforge.mods.toml`, `plugin.yml` or `paper-plugin.yml`) and warn when it does not match the instance's loader.
- Show a clear note that it is unverified third-party code, since it runs with the server's permissions.
- Handle name clashes with existing files, and removal.
- Uploads need the same raised request limit as resource packs.

### Custom modpack upload

Bring an existing modpack file into "From local" (and into the builder, to edit it).

- Formats: `.mrpack` and CurseForge manifest zips. The Modrinth importer already reads `.mrpack` (index parsing, host allowlist, overrides, its own zip reader), so what is missing is an upload path and a way to keep the file as a local pack.
- Uploads need the adapter's request limit raised (it defaults to 512 KB, and packs can be hundreds of MB; the importer caps a pack at 600 MB) or a streaming upload endpoint that writes straight to disk, because a form upload is read into memory.
- Open decision: do imported packs become editable builder packs (parsed into pinned mod entries) or stay read-only files?

### Other ideas

- Builder: snapshot an existing instance into a builder pack; apply a newer pack revision to an instance created from it.
- Pack-only listener port (see above), which also suits future features that need a public download.

## Open questions

- Panel self-update from the UI?
