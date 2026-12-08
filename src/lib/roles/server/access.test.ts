import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { INSTANCE_PERMISSIONS, PERMISSIONS, type Permission } from '#lib/roles/permissions.js';
import { db } from '#lib/server/db/index.js';
import { instances, roleAssignments, roles, sessions, users } from '#lib/server/db/schema.js';
import * as U from '#lib/server/user-admin.js';
import { makeInstance } from '#test/instance.js';
import { makeRole } from '#test/roles.js';

import * as A from './access';
import * as R from './roles';

let owner: A.Actor;
let alice: A.Actor;
let bob: A.Actor;
let one: number;
let two: number;

beforeEach(async () => {
	db.delete(instances).run();
	db.delete(users).run();
	db.delete(roles).run();
	const make = async (name: string, role: 'owner' | 'user') => {
		const u = await U.createAccount(name, 'a-long-password', role);
		return { id: u.id, role: u.role } satisfies A.Actor;
	};
	owner = await make('root', 'owner');
	alice = await make('alice', 'user');
	bob = await make('bob', 'user');
	// a few roles of known ranks to hand out; the panel itself ships none
	makeRole('Viewer', 10, ['logs']);
	makeRole('Operator', 30, ['logs', 'console', 'players', 'control']);
	makeRole('Manager', 60, [
		'logs',
		'console',
		'players',
		'control',
		'files',
		'properties',
		'mods',
		'modpack',
		'resource-packs',
		'backups',
		'schedules'
	]);
	makeRole('Full', 90, [...INSTANCE_PERMISSIONS]);
	one = makeInstance().id;
	two = makeInstance().id;
});

const roleOf = (name: string) => db.select().from(roles).where(eq(roles.name, name)).get()!.id;
const custom = (allow: Permission[], name = `role-${Math.random()}`, rank = 10) =>
	makeRole(name, rank, allow);

describe('permissionsFor', () => {
	it('gives an owner everything on every instance, with nothing granted', () => {
		expect(A.permissionsFor(owner, one)).toEqual([...INSTANCE_PERMISSIONS]);
		expect(A.permissionsFor(owner, 999_999)).toEqual([...INSTANCE_PERMISSIONS]);
	});

	it('gives a user nothing until a role is assigned', () => {
		expect(A.permissionsFor(alice, one)).toEqual([]);
	});

	it('gives what the role grants, plus what it implies, on that instance only', () => {
		A.setAssignments(alice.id, one, [custom(['files', 'backups'])]);
		expect(A.permissionsFor(alice, one)).toEqual(['files', 'backups']);
		expect(A.permissionsFor(alice, two)).toEqual([]);
		expect(A.permissionsFor(bob, one)).toEqual([]);
	});

	it('applies a panel-wide role to every instance', () => {
		A.setAssignments(alice.id, null, [roleOf('Operator')]);
		expect(A.permissionsFor(alice, one)).toEqual(A.permissionsFor(alice, two));
		expect(A.permissionsFor(alice, one)).toContain('control');
		expect(A.visibleInstanceIds(alice)!.sort()).toEqual([one, two].sort());
	});

	it('adds up the roles a user holds', () => {
		A.setAssignments(alice.id, one, [
			custom(['files']),
			custom(['backups', 'logs']),
			custom(['mods'])
		]);
		expect(A.permissionsFor(alice, one)).toEqual(['logs', 'files', 'mods', 'backups']);
	});

	it('keeps a per-server role to its server, next to a panel-wide one', () => {
		A.setAssignments(alice.id, null, [roleOf('Viewer')]);
		A.setAssignments(alice.id, two, [custom(['files'])]);
		expect(A.permissionsFor(alice, one)).toEqual(['logs']);
		expect(A.permissionsFor(alice, two)).toEqual(['logs', 'files']);
	});

	it('ignores a role that was deleted', () => {
		const id = custom(['files']);
		A.setAssignments(alice.id, one, [id]);
		R.deleteRole(owner, id);
		expect(A.permissionsFor(alice, one)).toEqual([]);
		expect(A.listAssignments(alice.id)).toEqual([]);
	});

	it('treats damaged or unknown rules as no access rather than as everything', () => {
		const id = custom(['files']);
		A.setAssignments(alice.id, one, [id]);
		db.update(roles).set({ rules: '{oops' }).where(eq(roles.id, id)).run();
		expect(A.permissionsFor(alice, one)).toEqual([]);
		db.update(roles)
			.set({ rules: JSON.stringify({ allow: ['files', 'root', 'owner'] }) })
			.where(eq(roles.id, id))
			.run();
		expect(A.permissionsFor(alice, one)).toEqual(['files']);
	});
});

describe('panel permissions', () => {
	it('come only from a role assigned panel-wide, never from a per-server one', () => {
		const id = custom(['instances.create', 'logs']);
		A.setAssignments(alice.id, one, [id]);
		expect(A.can(alice, 'instances.create')).toBe(false);
		expect(A.panelPermissionsFor(alice)).toEqual([]);
		A.setAssignments(alice.id, one, []);
		A.setAssignments(alice.id, null, [id]);
		expect(A.can(alice, 'instances.create')).toBe(true);
		expect(A.panelPermissionsFor(alice)).toEqual(['instances.create']);
	});

	it('bring what they imply, and an owner has them all', () => {
		A.setAssignments(alice.id, null, [custom(['roles.assign'])]);
		expect(A.panelPermissionsFor(alice)).toEqual(['roles.read', 'users.read', 'roles.assign']);
		expect(A.panelPermissionsFor(owner)).toHaveLength(
			PERMISSIONS.length - INSTANCE_PERMISSIONS.length
		);
	});

	it('need an instance to ask about a per-server permission', () => {
		A.setAssignments(alice.id, null, [roleOf('Viewer')]);
		expect(A.can(alice, 'logs')).toBe(false);
		expect(A.can(alice, 'logs', { instanceId: one })).toBe(true);
	});
});

describe('check', () => {
	it('is ok when granted, denied when the server is visible but the permission is not', () => {
		A.setAssignments(alice.id, one, [roleOf('Viewer')]);
		A.setAssignments(alice.id, two, [custom(['files'])]);
		expect(A.check(alice, two, 'files')).toBe('ok');
		expect(A.canSee(alice, two)).toBe(true);
		expect(A.check(alice, two, 'control')).toBe('denied');
		expect(A.check(alice, one, 'logs')).toBe('ok');
		expect(A.check(alice, one, 'files')).toBe('denied');
	});

	it('says "unknown" for a server the user has no access to, so its existence is not revealed', () => {
		expect(A.canSee(alice, one)).toBe(false);
		expect(A.check(alice, one, 'logs')).toBe('unknown');
		expect(A.check(alice, two, 'files')).toBe('unknown');
		expect(A.check(alice, 999_999, 'logs')).toBe('unknown');
	});

	it('is always ok for an owner', () => {
		for (const p of INSTANCE_PERMISSIONS) expect(A.check(owner, one, p)).toBe('ok');
	});

	it('says "unknown" for an instance that does not exist, even to the owner', () => {
		expect(A.canSee(owner, 999_999)).toBe(false);
		for (const p of INSTANCE_PERMISSIONS) expect(A.check(owner, 999_999, p)).toBe('unknown');
	});
});

describe('visibleInstanceIds', () => {
	it('is null for an owner, meaning all', () => {
		expect(A.visibleInstanceIds(owner)).toBeNull();
	});

	it('lists the servers a user has a role on, and none before', () => {
		expect(A.visibleInstanceIds(alice)).toEqual([]);
		A.setAssignments(alice.id, two, [roleOf('Viewer')]);
		expect(A.visibleInstanceIds(alice)).toEqual([two]);
		A.setAssignments(alice.id, one, [roleOf('Operator')]);
		expect(A.visibleInstanceIds(alice)!.sort()).toEqual([one, two].sort());
		expect(A.visibleInstanceIds(bob)).toEqual([]);
	});
});

describe('assignments', () => {
	it('replaces the roles on a target and leaves other targets alone', () => {
		A.setAssignments(alice.id, one, [roleOf('Viewer'), roleOf('Operator')]);
		A.setAssignments(alice.id, null, [roleOf('Manager')]);
		A.setAssignments(alice.id, one, [roleOf('Operator')]);
		expect(A.listAssignments(alice.id).sort((a, b) => a.roleId - b.roleId)).toEqual([
			{ roleId: roleOf('Operator'), instanceId: one },
			{ roleId: roleOf('Manager'), instanceId: null }
		]);
		A.setAssignments(alice.id, one, []);
		expect(A.listAssignments(alice.id)).toEqual([{ roleId: roleOf('Manager'), instanceId: null }]);
	});

	it('refuses a role that does not exist or was deleted', () => {
		expect(() => A.setAssignments(alice.id, one, [999_999])).toThrow('Role not found');
		const id = custom(['logs']);
		R.deleteRole(owner, id);
		expect(() => A.setAssignments(alice.id, one, [id])).toThrow('Role not found');
	});

	it('goes when the instance or the user does', async () => {
		A.setAssignments(alice.id, one, [roleOf('Viewer')]);
		A.setAssignments(bob.id, two, [roleOf('Viewer')]);
		db.delete(instances).where(eq(instances.id, one)).run();
		expect(A.listAssignments(alice.id)).toEqual([]);
		U.removeUser(bob.id, owner.id);
		expect(db.select().from(roleAssignments).all()).toEqual([]);
	});
});

describe('rank', () => {
	it('is unlimited for an owner, the highest role for a user, and none without a role', () => {
		expect(A.rankOf(owner)).toBe(Infinity);
		expect(A.rankOf(alice)).toBe(-Infinity);
		A.setAssignments(alice.id, one, [roleOf('Viewer')]);
		A.setAssignments(alice.id, null, [roleOf('Manager')]);
		expect(A.rankOf(alice)).toBe(60);
	});
});

describe('user administration', () => {
	it('lists accounts with how many role assignments each has', async () => {
		A.setAssignments(alice.id, one, [roleOf('Viewer')]);
		A.setAssignments(alice.id, two, [roleOf('Viewer')]);
		const list = U.listUsers();
		// newest account first
		expect(list.map((u) => u.username)).toEqual(['bob', 'alice', 'root']);
		expect(
			list
				.map((u) => [u.username, u.role, u.assignments])
				.sort((a, b) => String(a[0]).localeCompare(String(b[0])))
		).toEqual([
			['alice', 'user', 2],
			['bob', 'user', 0],
			['root', 'owner', 0]
		]);
	});

	it('adds an account, and refuses a name that is taken', async () => {
		const added = await U.addUser('carol', 'another-password');
		expect(added).toMatchObject({ username: 'carol', role: 'user' });
		await expect(U.addUser('carol', 'whatever-it-is')).rejects.toThrow(/taken/);
	});

	it('never stores the password itself', async () => {
		await U.addUser('dave', 'plain-text-password');
		const row = db.select().from(users).where(eq(users.username, 'dave')).get()!;
		expect(row.passwordHash).not.toContain('plain-text-password');
		expect(await Bun.password.verify('plain-text-password', row.passwordHash)).toBe(true);
	});

	it('has exactly one owner, the account made at setup', async () => {
		await expect(U.createAccount('second', 'a-long-password', 'owner')).rejects.toThrow(
			'already an owner'
		);
		expect(db.select().from(users).where(eq(users.role, 'owner')).all()).toHaveLength(1);
	});

	it('never deletes the owner, and not oneself', async () => {
		expect(() => U.removeUser(owner.id, alice.id)).toThrow(/owner cannot be deleted/);
		expect(() => U.removeUser(alice.id, alice.id)).toThrow(/own account/);
		expect(db.select().from(users).where(eq(users.id, owner.id)).get()!.role).toBe('owner');
	});

	it('changes a password, and signs that person out everywhere unless they changed their own', async () => {
		db.insert(sessions)
			.values({ id: 'a1', userId: alice.id, expiresAt: new Date(Date.now() + 1e6) })
			.run();
		await U.changeUser(alice.id, { password: 'brand-new-password' }, owner.id);
		const row = db.select().from(users).where(eq(users.id, alice.id)).get()!;
		expect(await Bun.password.verify('brand-new-password', row.passwordHash)).toBe(true);
		expect(db.select().from(sessions).where(eq(sessions.userId, alice.id)).all()).toEqual([]);

		db.insert(sessions)
			.values({ id: 'a2', userId: alice.id, expiresAt: new Date(Date.now() + 1e6) })
			.run();
		await U.changeUser(alice.id, { password: 'yet-another-password' }, alice.id);
		expect(db.select().from(sessions).where(eq(sessions.userId, alice.id)).all()).toHaveLength(1);
	});

	it('removes an account with its sessions', async () => {
		db.insert(sessions)
			.values({ id: 'b1', userId: bob.id, expiresAt: new Date(Date.now() + 1e6) })
			.run();
		U.removeUser(bob.id, owner.id);
		expect(db.select().from(users).where(eq(users.id, bob.id)).get()).toBeUndefined();
		expect(db.select().from(sessions).where(eq(sessions.userId, bob.id)).all()).toEqual([]);
		expect(() => U.removeUser(bob.id, owner.id)).toThrow(/not found/);
	});
});
