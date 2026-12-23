import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import * as A from '#lib/roles/server/access.js';
import { db } from '#lib/server/db/index.js';
import { instances, roles, sessions, users } from '#lib/server/db/schema.js';
import { makeInstance } from '#test/instance.js';
import { makeRole } from '#test/roles.js';

import * as U from './user-admin';

let owner: A.Actor;
let manager: A.Actor;
let peer: A.Actor;
let member: A.Actor;
let one: number;
let two: number;
let managerRole: number;
let operatorRole: number;
let viewerRole: number;

beforeEach(async () => {
	db.delete(instances).run();
	db.delete(users).run();
	db.delete(roles).run();

	const make = async (name: string, role: 'owner' | 'user') => {
		const u = await U.createAccount(name, 'a-long-password', role);
		return { id: u.id, role: u.role } satisfies A.Actor;
	};

	owner = await make('root', 'owner');
	manager = await make('manager', 'user');
	peer = await make('peer', 'user');
	member = await make('member', 'user');
	one = makeInstance({ name: 'One' }).id;
	two = makeInstance({ name: 'Two' }).id;

	managerRole = makeRole('Manager', 60, ['users.write', 'roles.assign', 'console']);
	operatorRole = makeRole('Operator', 40, ['console', 'logs']);
	viewerRole = makeRole('Viewer', 20, ['logs']);

	A.setAssignments(manager.id, null, [managerRole]);
	A.setAssignments(peer.id, null, [managerRole]);
	A.setAssignments(member.id, one, [viewerRole]);
});

describe('listUsers', () => {
	it('lists accounts newest first with assignment counts', () => {
		A.setAssignments(member.id, two, [viewerRole]);
		const list = U.listUsers();
		expect(list.map((u) => u.username)).toEqual(['member', 'peer', 'manager', 'root']);
		expect(list.find((u) => u.username === 'member')?.assignments).toBe(2);
		expect(list.find((u) => u.username === 'root')?.assignments).toBe(0);
	});

	it('marks canManage and canAssign per actor rank', () => {
		const asOwner = U.listUsers(owner);
		expect(asOwner.find((u) => u.id === owner.id)).toMatchObject({
			canManage: false,
			canAssign: false
		});
		expect(asOwner.find((u) => u.id === manager.id)).toMatchObject({
			canManage: true,
			canAssign: true
		});

		const asManager = U.listUsers(manager);
		expect(asManager.find((u) => u.id === owner.id)).toMatchObject({
			canManage: false,
			canAssign: false
		});
		expect(asManager.find((u) => u.id === peer.id)).toMatchObject({
			canManage: false,
			canAssign: false
		});
		expect(asManager.find((u) => u.id === manager.id)).toMatchObject({
			canManage: false,
			canAssign: false
		});
		expect(asManager.find((u) => u.id === member.id)).toMatchObject({
			canManage: true,
			canAssign: true
		});
	});
});

describe('addUser and createAccount', () => {
	it('lets an owner or user with users.write add an account, hashes the password, and rejects duplicates', async () => {
		const added = await U.addUser(manager, 'carol', 'plain-text-password');
		expect(added).toMatchObject({ username: 'carol', role: 'user' });
		const row = db.select().from(users).where(eq(users.username, 'carol')).get()!;
		expect(row.passwordHash).not.toContain('plain-text-password');
		expect(await Bun.password.verify('plain-text-password', row.passwordHash)).toBe(true);
		await expect(U.addUser(owner, 'carol', 'another-password')).rejects.toThrow(/taken/);
	});

	it('refuses actors without users.write', async () => {
		await expect(U.addUser(member, 'nope', 'a-long-password')).rejects.toThrow(
			U.UserForbiddenError
		);
	});

	it('allows only one owner account', async () => {
		await expect(U.createAccount('second', 'a-long-password', 'owner')).rejects.toThrow(
			'already an owner'
		);
	});
});

describe('changePassword', () => {
	it('lets anyone change their own password without ending their sessions', async () => {
		db.insert(sessions)
			.values({ id: 's1', userId: member.id, expiresAt: new Date(Date.now() + 1e6) })
			.run();
		const res = await U.changePassword(member, member.id, 'my-new-password');
		expect(res).toEqual({ id: member.id, username: 'member', self: true });
		const row = db.select().from(users).where(eq(users.id, member.id)).get()!;
		expect(await Bun.password.verify('my-new-password', row.passwordHash)).toBe(true);
		expect(db.select().from(sessions).where(eq(sessions.userId, member.id)).all()).toHaveLength(1);
	});

	it('signs the target out everywhere when another higher-ranked actor changes their password', async () => {
		db.insert(sessions)
			.values({ id: 's2', userId: member.id, expiresAt: new Date(Date.now() + 1e6) })
			.run();
		const res = await U.changePassword(manager, member.id, 'reset-password');
		expect(res).toEqual({ id: member.id, username: 'member', self: false });
		expect(db.select().from(sessions).where(eq(sessions.userId, member.id)).all()).toEqual([]);
	});

	it('refuses changing an equal-rank peer, the owner, or anyone without users.write', async () => {
		await expect(U.changePassword(manager, peer.id, 'new-pass')).rejects.toThrow(
			U.UserForbiddenError
		);
		await expect(U.changePassword(manager, owner.id, 'new-pass')).rejects.toThrow(
			U.UserForbiddenError
		);
		await expect(U.changePassword(member, manager.id, 'new-pass')).rejects.toThrow(
			U.UserForbiddenError
		);
	});
});

describe('deleteUsers', () => {
	it('deletes lower-ranked users with their sessions and skips forbidden, self, owner, and missing ids', () => {
		db.insert(sessions)
			.values({ id: 'm1', userId: member.id, expiresAt: new Date(Date.now() + 1e6) })
			.run();
		const res = U.deleteUsers(manager, [member.id, manager.id, peer.id, owner.id, 999_999]);
		expect(res.deleted).toEqual([{ id: member.id, username: 'member' }]);
		expect(res.skipped.map((s) => s.id)).toEqual([manager.id, peer.id, owner.id, 999_999]);
		expect(db.select().from(users).where(eq(users.id, member.id)).get()).toBeUndefined();
		expect(db.select().from(sessions).where(eq(sessions.userId, member.id)).all()).toEqual([]);
		expect(db.select().from(users).where(eq(users.id, owner.id)).get()).toBeDefined();
	});
});

describe('grantRoleToUsers', () => {
	it('grants a lower role while keeping existing roles and skips forbidden targets', () => {
		const res = U.grantRoleToUsers(manager, {
			userIds: [member.id, peer.id, owner.id],
			roleId: operatorRole,
			instanceId: one
		});
		expect(res.roleName).toBe('Operator');
		expect(res.granted).toEqual([{ id: member.id, username: 'member' }]);
		expect(res.skipped.map((s) => s.id)).toEqual([peer.id, owner.id]);
		expect(
			A.listAssignments(member.id)
				.filter((a) => a.instanceId === one)
				.map((a) => a.roleId)
				.sort((a, b) => a - b)
		).toEqual([operatorRole, viewerRole].sort((a, b) => a - b));
	});

	it('skips when the actor cannot assign a role of equal or higher rank', () => {
		const res = U.grantRoleToUsers(manager, {
			userIds: [member.id],
			roleId: managerRole,
			instanceId: null
		});
		expect(res.granted).toEqual([]);
		expect(res.skipped).toHaveLength(1);
	});
});

describe('setUserAccess', () => {
	it('replaces roles on a scope and returns added and removed role names', () => {
		const res = U.setUserAccess(manager, {
			userId: member.id,
			instanceId: one,
			roleIds: [operatorRole]
		});
		expect(res).toEqual({
			username: 'member',
			added: [{ id: operatorRole, name: 'Operator' }],
			removed: [{ id: viewerRole, name: 'Viewer' }]
		});
		expect(A.listAssignments(member.id)).toEqual([{ roleId: operatorRole, instanceId: one }]);
	});

	it('refuses all-or-nothing when any added or removed role exceeds actor rank', () => {
		expect(() =>
			U.setUserAccess(manager, {
				userId: member.id,
				instanceId: one,
				roleIds: [operatorRole, managerRole]
			})
		).toThrow(U.UserForbiddenError);
		// original assignment untouched
		expect(A.listAssignments(member.id)).toEqual([{ roleId: viewerRole, instanceId: one }]);
	});
});
