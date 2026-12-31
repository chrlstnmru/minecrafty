import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

const createdAt = () =>
	integer('created_at', { mode: 'timestamp' })
		.notNull()
		.default(sql`(unixepoch())`);

export const users = sqliteTable('users', {
	id: integer('id').primaryKey({ autoIncrement: true }),
	username: text('username').notNull().unique(),
	passwordHash: text('password_hash').notNull(),
	role: text('role', { enum: ['owner', 'user'] })
		.notNull()
		.default('user'),
	createdAt: createdAt()
});

export const sessions = sqliteTable('sessions', {
	// sha256 of the cookie token; the raw token is never stored
	id: text('id').primaryKey(),
	userId: integer('user_id')
		.notNull()
		.references(() => users.id, { onDelete: 'cascade' }),
	expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull()
});

export const instances = sqliteTable('instances', {
	id: integer('id').primaryKey({ autoIncrement: true }),
	name: text('name').notNull(),
	loader: text('loader', {
		enum: ['vanilla', 'paper', 'purpur', 'fabric', 'quilt', 'forge', 'neoforge']
	}).notNull(),
	mcVersion: text('mc_version').notNull(),
	// Paper/Purpur build number; null for vanilla
	loaderVersion: text('loader_version'),
	port: integer('port').notNull().unique(),
	ramMinMb: integer('ram_min_mb').notNull().default(1024),
	ramMaxMb: integer('ram_max_mb').notNull().default(2048),
	// null = pick from the Minecraft version
	javaMajor: integer('java_major'),
	jvmArgs: text('jvm_args').notNull().default(''),
	autoStart: integer('auto_start', { mode: 'boolean' }).notNull().default(false),
	eulaAccepted: integer('eula_accepted', { mode: 'boolean' }).notNull().default(false),
	// a modpack import installs in the background; the instance cannot start until it is ready
	installState: text('install_state', { enum: ['ready', 'installing', 'failed', 'needs_files'] })
		.notNull()
		.default('ready'),
	installMessage: text('install_message'),
	// set for an instance created from a Modrinth or CurseForge modpack, so it can be updated
	packSource: text('pack_source', { enum: ['modrinth', 'curseforge'] }),
	packProjectId: text('pack_project_id'),
	packVersionId: text('pack_version_id'),
	packVersionNumber: text('pack_version_number'),
	packName: text('pack_name'),
	packIconUrl: text('pack_icon_url'),
	// set for an instance made from a pack of the modpack builder, and the revision it was made from
	fromPackId: integer('from_pack_id'),
	fromPackRevision: integer('from_pack_revision'),
	// RCON, which the panel enables on every start to run commands and read the player list; the
	// password is generated once and never leaves the server side
	rconPort: integer('rcon_port'),
	rconPassword: text('rcon_password'),
	// how many backups to keep, oldest removed first; null keeps them all
	backupKeep: integer('backup_keep').default(5),
	// paths left out of a backup, one per line, relative to the server folder
	backupExcludes: text('backup_excludes').notNull().default('logs\ncrash-reports'),
	createdAt: createdAt()
});

// mods, plugins and the server resource pack installed from a mod platform
export const installedMods = sqliteTable(
	'installed_mods',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		instanceId: integer('instance_id')
			.notNull()
			.references(() => instances.id, { onDelete: 'cascade' }),
		kind: text('kind', { enum: ['mod', 'resourcepack'] })
			.notNull()
			.default('mod'),
		source: text('source', { enum: ['modrinth', 'curseforge'] }).notNull(),
		projectId: text('project_id').notNull(),
		versionId: text('version_id').notNull(),
		title: text('title').notNull(),
		iconUrl: text('icon_url'),
		versionNumber: text('version_number').notNull(),
		// where the project says it runs: required, optional or unsupported; null until known
		clientSide: text('client_side'),
		serverSide: text('server_side'),
		// path relative to the instance's server folder, e.g. mods/sodium-0.6.jar; empty for
		// server resource packs, which are referenced by `url` instead of stored on the host
		file: text('file').notNull(),
		url: text('url'),
		// sha512 of the installed file, to spot manual changes and match updates
		hash: text('hash'),
		// project id of the mod that pulled this one in as a required dependency
		dependencyOf: text('dependency_of'),
		installedAt: integer('installed_at', { mode: 'timestamp' })
			.notNull()
			.default(sql`(unixepoch())`)
	},
	(t) => [
		uniqueIndex('installed_mods_project').on(t.instanceId, t.kind, t.source, t.projectId),
		index('installed_mods_instance').on(t.instanceId)
	]
);

// zip backups of an instance; the file sits in backups/<instance id>/
export const backups = sqliteTable(
	'backups',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		instanceId: integer('instance_id')
			.notNull()
			.references(() => instances.id, { onDelete: 'cascade' }),
		file: text('file').notNull(),
		size: integer('size').notNull(),
		// manual and scheduled backups are pruned by the retention setting; the others are kept
		kind: text('kind', { enum: ['manual', 'scheduled', 'before-restore', 'before-update'] })
			.notNull()
			.default('manual'),
		note: text('note'),
		createdAt: createdAt()
	},
	(t) => [index('backups_instance').on(t.instanceId)]
);

// recurring tasks of an instance, run by the scheduler once a minute
export const schedules = sqliteTable(
	'schedules',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		instanceId: integer('instance_id')
			.notNull()
			.references(() => instances.id, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		// five fields, in the host's local time (see src/lib/cron.ts)
		cron: text('cron').notNull(),
		action: text('action', { enum: ['start', 'stop', 'restart', 'backup', 'command'] }).notNull(),
		// the console command to send, for the `command` action
		command: text('command'),
		// minutes of in-game warning before a stop or restart; 0 for none
		warnMinutes: integer('warn_minutes').notNull().default(0),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		lastRunAt: integer('last_run_at', { mode: 'timestamp' }),
		lastStatus: text('last_status', { enum: ['ok', 'failed', 'skipped'] }),
		lastMessage: text('last_message'),
		createdAt: createdAt()
	},
	(t) => [index('schedules_instance').on(t.instanceId)]
);

// a named set of rules (see RoleRules in permissions.ts). Rank orders roles: someone can only
// grant, edit or assign roles ranked below their own. Deleting keeps the row, so an assignment
// that still points at it simply stops counting.
export const roles = sqliteTable(
	'roles',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		name: text('name').notNull(),
		description: text('description').notNull().default(''),
		rules: text('rules').notNull(),
		rank: integer('rank').notNull().default(0),
		deletedAt: integer('deleted_at', { mode: 'timestamp' })
	},
	(t) => [
		uniqueIndex('roles_name_active')
			.on(t.name)
			.where(sql`${t.deletedAt} is null`)
	]
);

// a role given to a user: on one instance, or on the whole panel when instanceId is null. A user
// may hold several; what they grant adds up and any deny wins.
export const roleAssignments = sqliteTable(
	'role_assignments',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		userId: integer('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		roleId: integer('role_id')
			.notNull()
			.references(() => roles.id, { onDelete: 'cascade' }),
		instanceId: integer('instance_id').references(() => instances.id, { onDelete: 'cascade' })
	},
	// SQL also holds a unique (user_id, role_id) where instance_id is null, since NULLs never collide
	(t) => [uniqueIndex('role_assignments_unique').on(t.userId, t.roleId, t.instanceId)]
);

// panel-wide key/value settings (public URL, later the CurseForge API key)
export const settings = sqliteTable('settings', {
	key: text('key').primaryKey(),
	value: text('value').notNull()
});

// a modpack made in the builder; its config files live on disk under data/packs/<id>/overrides
export const localPacks = sqliteTable('local_packs', {
	id: integer('id').primaryKey({ autoIncrement: true }),
	name: text('name').notNull(),
	description: text('description').notNull().default(''),
	loader: text('loader', { enum: ['fabric', 'quilt', 'forge', 'neoforge'] }).notNull(),
	loaderVersion: text('loader_version'),
	mcVersion: text('mc_version').notNull(),
	// the server resource pack that servers made from the pack start with; not part of the .mrpack
	serverPackSource: text('server_pack_source', { enum: ['modrinth', 'curseforge'] }),
	serverPackProjectId: text('server_pack_project_id'),
	serverPackVersionId: text('server_pack_version_id'),
	serverPackVersionNumber: text('server_pack_version_number'),
	serverPackTitle: text('server_pack_title'),
	serverPackIconUrl: text('server_pack_icon_url'),
	// goes up with every saved change
	revision: integer('revision').notNull().default(1),
	createdAt: integer('created_at', { mode: 'timestamp' })
		.notNull()
		.$defaultFn(() => new Date()),
	updatedAt: integer('updated_at', { mode: 'timestamp' })
		.notNull()
		.$defaultFn(() => new Date())
});

// a file the pack downloads (a mod, usually), pinned to one version and its hashes
export const localPackFiles = sqliteTable(
	'local_pack_files',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		packId: integer('pack_id')
			.notNull()
			.references(() => localPacks.id, { onDelete: 'cascade' }),
		// null for a file that is not from a known source (kept when a pack is imported)
		source: text('source', { enum: ['modrinth', 'curseforge'] })
			.notNull()
			.default('modrinth'),
		projectId: text('project_id'),
		versionId: text('version_id'),
		versionNumber: text('version_number'),
		title: text('title').notNull(),
		iconUrl: text('icon_url'),
		path: text('path').notNull(),
		// JSON list of download URLs
		downloads: text('downloads').notNull(),
		sha1: text('sha1'),
		sha512: text('sha512'),
		size: integer('size'),
		clientSide: text('client_side'),
		serverSide: text('server_side'),
		// the project that needed this one, when it came in as a dependency
		dependencyOf: text('dependency_of')
	},
	(t) => [uniqueIndex('local_pack_files_path').on(t.packId, t.path)]
);

// who did what, kept for a while. The actor and instance names are copied in, so a row still reads
// after the account or the instance is gone.
export const auditLog = sqliteTable(
	'audit_log',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		at: integer('at', { mode: 'timestamp' })
			.notNull()
			.$defaultFn(() => new Date()),
		// null for the panel itself (a scheduled task, a server starting with the panel)
		actorId: integer('actor_id'),
		actorName: text('actor_name').notNull(),
		// a dotted name such as "instance.start" or "role.save"
		action: text('action').notNull(),
		instanceId: integer('instance_id'),
		instanceName: text('instance_name'),
		summary: text('summary').notNull()
	},
	(t) => [index('audit_instance_at').on(t.instanceId, t.at), index('audit_at').on(t.at)]
);
