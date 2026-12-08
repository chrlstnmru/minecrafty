import { beforeEach, describe, expect, it } from 'vitest';

import { type Permission } from '#lib/roles/permissions.js';
import { db } from '#lib/server/db/index.js';
import { instances, roles, users } from '#lib/server/db/schema.js';
import * as U from '#lib/server/user-admin.js';
import { makeInstance } from '#test/instance.js';
import { makeRole } from '#test/roles.js';

import * as A from './access';
import * as G from './grants';
import * as R from './roles';

let owner: A.Actor;
let boss: A.Actor; // rank 70, holds roles.write, roles.assign, users.write panel-wide
let junior: A.Actor; // rank 20
let peer: A.Actor; // rank 70
let one: number;

const rules = (allow: Permission[]) => allow;
const role = makeRole;
const give = (user: A.Actor, roleId: number, instanceId: number | null = null) => {
	const now = A.listAssignments(user.id).filter((a) => a.instanceId === instanceId);
	A.setAssignments(user.id, instanceId, [...now.map((a) => a.roleId), roleId]);
};

beforeEach(async () => {
	db.delete(instances).run();
	db.delete(users).run();
	db.delete(roles).run();
	const make = async (name: string, r: 'owner' | 'user') => {
		const u = await U.createAccount(name, 'a-long-password', r);
		return { id: u.id, role: u.role } satisfies A.Actor;
	};
	owner = await make('root', 'owner');
	boss = await make('boss', 'user');
	junior = await make('junior', 'user');
	peer = await make('peer', 'user');
	one = makeInstance().id;
	give(boss, role('Lead', 70, ['roles.write', 'roles.assign', 'users.write', 'files', 'logs']));
	give(peer, role('Lead 2', 70, ['files', 'logs']));
	give(junior, role('Junior', 20, ['logs']), one);
});

describe('canGrantRolePermissions', () => {
	it('lets the owner grant anything at any rank in range', () => {
		expect(G.canGrantRolePermissions(owner, rules(['users.write', 'files']), 99).ok).toBe(true);
	});

	it('needs roles.write', () => {
		expect(G.canGrantRolePermissions(junior, rules(['logs']), 5).ok).toBe(false);
		expect(G.canGrantRolePermissions(peer, rules(['logs']), 5).reason).toMatch(/manage roles/);
	});

	it('keeps owner-only permissions for the owner', () => {
		const result = G.canGrantRolePermissions(boss, rules(['users.write']), 10);
		expect(result).toMatchObject({ ok: false });
		expect(result.reason).toMatch(/Only the owner/);
		expect(G.canGrantRolePermissions(boss, rules(['roles.write']), 10).ok).toBe(false);
	});

	it('only lets someone hand out what they hold panel-wide themselves', () => {
		expect(G.canGrantRolePermissions(boss, rules(['files', 'logs']), 10).ok).toBe(true);
		const result = G.canGrantRolePermissions(boss, rules(['backups']), 10);
		expect(result.ok).toBe(false);
		expect(result.reason).toMatch(/do not hold/);
		// implied permissions count: roles.assign brings users.read, which boss holds through users.write
		expect(G.canGrantRolePermissions(boss, rules(['users.read']), 10).ok).toBe(true);
	});

	it("needs a rank below the giver's own, within 0 to 99", () => {
		expect(G.canGrantRolePermissions(boss, rules(['logs']), 69).ok).toBe(true);
		expect(G.canGrantRolePermissions(boss, rules(['logs']), 70).ok).toBe(false);
		expect(G.canGrantRolePermissions(owner, rules(['logs']), 100).ok).toBe(false);
		expect(G.canGrantRolePermissions(owner, rules(['logs']), -1).ok).toBe(false);
		expect(G.canGrantRolePermissions(owner, rules(['logs']), 1.5).ok).toBe(false);
	});
});

describe('canEditRole and canDeleteRole', () => {
	it('lets someone edit a lower role but not one they hold or one ranked as high as them', () => {
		const lower = role('Lower', 40, ['logs']);
		expect(G.canEditRole(boss, lower, rules(['logs']), 40).ok).toBe(true);
		const held = A.listAssignments(boss.id)[0].roleId;
		expect(G.canEditRole(boss, held, rules(['logs']), 10).ok).toBe(false);
		const same = role('Same', 70, ['logs']);
		expect(G.canEditRole(boss, same, rules(['logs']), 10).reason).toMatch(/at or above/);
		expect(G.canEditRole(boss, lower, rules(['logs']), 80).ok).toBe(false);
	});

	it('applies the same rank and holding rules to deleting', () => {
		const lower = role('Lower', 40, ['logs']);
		expect(G.canDeleteRole(boss, lower).ok).toBe(true);
		expect(G.canDeleteRole(junior, lower).ok).toBe(false);
		expect(G.canDeleteRole(boss, A.listAssignments(boss.id)[0].roleId).ok).toBe(false);
		expect(G.canDeleteRole(owner, lower).ok).toBe(true);
	});
});

describe('roleLock', () => {
	const row = (id: number) => R.listRoles().find((r) => r.id === id)!;

	it('is read-only without roles.write, and open to an owner for a custom role', () => {
		const lower = role('Lower', 40, ['logs']);
		expect(G.roleLock(junior, row(lower))).toBe('read-only');
		expect(G.roleLock(owner, row(lower))).toBeNull();
	});

	it('locks a role ranked at or above the actor, one they hold, and one with owner-only permissions', () => {
		expect(G.roleLock(boss, row(role('Same', 70, ['logs'])))).toBe('rank');
		expect(G.roleLock(boss, row(role('Above', 80, ['logs'])))).toBe('rank');
		expect(G.roleLock(boss, row(A.listAssignments(boss.id)[0].roleId))).toBe('rank');
		expect(G.roleLock(boss, row(role('Power', 40, ['users.write'])))).toBe('owner-only');
		expect(G.roleLock(boss, row(role('Plain', 40, ['logs'])))).toBeNull();
	});

	it('locks a lower role the actor holds', () => {
		const lower = role('Lower', 40, ['logs']);
		give(boss, lower);
		expect(G.roleLock(boss, row(lower))).toBe('held');
	});
});

describe('canActOnRecord', () => {
	it('lets someone act on a person ranked below them', () => {
		expect(G.canActOnRecord(boss, 'users.write', { userId: junior.id }).ok).toBe(true);
	});

	it('refuses oneself, an equal rank, and anyone without the permission', () => {
		expect(G.canActOnRecord(boss, 'users.write', { userId: boss.id }).ok).toBe(false);
		expect(G.canActOnRecord(boss, 'users.write', { userId: peer.id }).reason).toMatch(/as high/);
		expect(G.canActOnRecord(peer, 'users.write', { userId: junior.id }).ok).toBe(false);
	});

	it('never lets a non-owner act on an owner, and lets an owner act on anyone else', () => {
		expect(G.canActOnRecord(boss, 'users.write', { userId: owner.id }).ok).toBe(false);
		expect(G.canActOnRecord(owner, 'users.write', { userId: peer.id }).ok).toBe(true);
		expect(G.canActOnRecord(owner, 'users.write', { userId: owner.id }).ok).toBe(false);
	});

	it("compares with the person's highest role of any kind, not just the one that grants it", () => {
		give(junior, role('Quiet but high', 80, ['logs']), one);
		expect(G.canActOnRecord(boss, 'users.write', { userId: junior.id }).ok).toBe(false);
	});

	it("uses the rank of the role that grants the permission, not the actor's highest", () => {
		// boss also holds a rank-95 role, but it does not grant users.write
		give(boss, role('Big but idle', 95, ['logs']));
		expect(G.canActOnRecord(boss, 'users.write', { userId: peer.id }).ok).toBe(false);
	});
});

describe('canAssignRole', () => {
	const target = (roleId: number, userId = junior.id) => ({
		subjectUserId: userId,
		roleId,
		instanceId: null as number | null
	});

	it('lets someone give a role ranked below theirs to a person below them', () => {
		expect(G.canAssignRole(boss, target(role('Mid', 50, ['logs']))).ok).toBe(true);
	});

	it('refuses a role ranked as high as theirs, or a person ranked as high', () => {
		expect(G.canAssignRole(boss, target(role('Top', 70, ['logs']))).ok).toBe(false);
		expect(G.canAssignRole(boss, target(role('Mid', 50, ['logs']), peer.id)).ok).toBe(false);
	});

	it('refuses without roles.assign, and for a deleted role', () => {
		const mid = role('Mid', 50, ['logs']);
		expect(G.canAssignRole(peer, target(mid)).ok).toBe(false);
		R.deleteRole(owner, mid);
		expect(G.canAssignRole(boss, target(mid)).reason).toMatch(/not found/);
	});

	it('lets an owner assign any role', () => {
		expect(G.canAssignRole(owner, target(role('Top', 99, ['logs']))).ok).toBe(true);
	});

	it('keeps a role with an owner-only permission for the owner to assign, even ranked low', () => {
		const admins = role('Admins', 10, ['users.write']);
		const result = G.canAssignRole(boss, target(admins));
		expect(result).toMatchObject({ ok: false });
		expect(result.reason).toMatch(/Only the owner may assign/);
		expect(G.canAssignRole(boss, target(role('Roles', 10, ['roles.write']))).ok).toBe(false);
		expect(G.canAssignRole(owner, target(admins)).ok).toBe(true);
	});
});

describe('roleAssignable', () => {
	it('marks a role the actor may hand out, and one they may not', () => {
		expect(G.roleAssignable(boss, { rank: 50, permissions: ['logs'] }).ok).toBe(true);
		expect(G.roleAssignable(boss, { rank: 70, permissions: ['logs'] }).ok).toBe(false);
		expect(G.roleAssignable(boss, { rank: 10, permissions: ['users.write'] }).ok).toBe(false);
		expect(G.roleAssignable(owner, { rank: 99, permissions: ['roles.write'] }).ok).toBe(true);
	});
});

describe('canAddUser', () => {
	it('needs users.write', () => {
		expect(G.canAddUser(boss).ok).toBe(true);
		expect(G.canAddUser(junior).ok).toBe(false);
		expect(G.canAddUser(owner).ok).toBe(true);
	});
});
