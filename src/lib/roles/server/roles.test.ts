import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { db } from '#lib/server/db/index.js';
import { instances, roles, users } from '#lib/server/db/schema.js';
import * as U from '#lib/server/user-admin.js';
import { makeInstance } from '#test/instance.js';
import { makeRole } from '#test/roles.js';

import * as A from './access';
import * as R from './roles';

let owner: A.Actor;
let lead: A.Actor; // rank 60, panel-wide roles.write + files + logs
let viewer: A.Actor; // rank 10, logs only (no roles.write)
let one: number;
let two: number;
let leadRoleId: number;
let viewerRoleId: number;
let topRoleId: number;

const give = (user: A.Actor, roleId: number, instanceId: number | null = null) => {
	const current = A.listAssignments(user.id).filter((a) => a.instanceId === instanceId);
	A.setAssignments(user.id, instanceId, [...current.map((a) => a.roleId), roleId]);
};

beforeEach(async () => {
	db.delete(instances).run();
	db.delete(users).run();
	db.delete(roles).run();

	const make = async (name: string, role: 'owner' | 'user') => {
		const u = await U.createAccount(name, 'a-long-password', role);
		return { id: u.id, role: u.role } satisfies A.Actor;
	};
	owner = await make('root', 'owner');
	lead = await make('lead', 'user');
	viewer = await make('viewer', 'user');
	one = makeInstance().id;
	two = makeInstance().id;

	topRoleId = makeRole('Top', 90, ['logs', 'files', 'backups']);
	leadRoleId = makeRole('Lead', 60, ['roles.write', 'files', 'logs']);
	viewerRoleId = makeRole('Viewer', 10, ['logs']);

	give(lead, leadRoleId);
	give(viewer, viewerRoleId, one);
});

describe('listRoles', () => {
	it('starts empty when no roles exist', () => {
		db.delete(roles).run();
		expect(R.listRoles()).toEqual([]);
		expect(R.listRoles(owner)).toEqual([]);
	});

	it('lists highest rank first, counts distinct members, and computes implied permissions', () => {
		give(viewer, viewerRoleId, two);
		give(lead, viewerRoleId, null);
		makeRole('Assigner', 30, ['roles.assign']);

		const list = R.listRoles();
		expect(list.map((r) => r.rank)).toEqual([...list.map((r) => r.rank)].sort((a, b) => b - a));
		expect(list.find((r) => r.id === viewerRoleId)!.memberCount).toBe(2);
		expect(list.find((r) => r.name === 'Assigner')).toMatchObject({
			permissions: ['roles.assign'],
			effective: ['roles.read', 'users.read', 'roles.assign']
		});
	});

	it('annotates lock and assignable state for an actor', () => {
		const ownerOnlyId = makeRole('Adminish', 20, ['users.write']);
		const plainId = makeRole('Plain', 25, ['logs']);
		give(lead, plainId);

		const forLead = R.listRoles(lead);
		expect(forLead.find((r) => r.id === topRoleId)).toMatchObject({
			lock: 'rank',
			assignable: false
		});
		expect(forLead.find((r) => r.id === leadRoleId)).toMatchObject({
			lock: 'rank',
			assignable: false
		});
		expect(forLead.find((r) => r.id === plainId)).toMatchObject({
			lock: 'held',
			assignable: true
		});
		expect(forLead.find((r) => r.id === ownerOnlyId)).toMatchObject({
			lock: 'owner-only',
			assignable: false
		});
		expect(forLead.find((r) => r.id === viewerRoleId)).toMatchObject({
			lock: null,
			assignable: true
		});

		const forViewer = R.listRoles(viewer);
		expect(forViewer.every((r) => r.lock === 'read-only')).toBe(true);

		const forOwner = R.listRoles(owner);
		expect(forOwner.every((r) => r.lock === null && r.assignable)).toBe(true);
	});
});

describe('createRole', () => {
	it('places a new role at the bottom with no permissions by default', () => {
		const created = R.createRole(lead, 'Helper');
		const list = R.listRoles();
		expect(list.at(-1)!.id).toBe(created.id);
		expect(created.rank).toBeLessThan(Math.min(...list.slice(0, -1).map((r) => r.rank)));
		expect(list.find((r) => r.id === created.id)!.permissions).toEqual([]);
	});

	it('refuses a duplicate name (case-insensitive) and a blank name', () => {
		R.createRole(owner, 'Helper');
		expect(() => R.createRole(owner, 'helper')).toThrow(R.RoleNameError);
		expect(() => R.createRole(owner, '  ')).toThrow(R.RoleNameError);
	});

	it('enforces roles.write, held permissions, and owner-only permissions', () => {
		expect(() => R.createRole(viewer, 'Denied')).toThrow(R.RoleForbiddenError);
		expect(() => R.createRole(lead, 'TooMuch', ['backups'])).toThrow(R.RoleForbiddenError);
		expect(() => R.createRole(lead, 'OwnerOnly', ['users.write'])).toThrow(R.RoleForbiddenError);
		expect(() => R.createRole(lead, 'Allowed', ['files', 'logs'])).not.toThrow();
		expect(() => R.createRole(owner, 'OwnerMade', ['users.write', 'roles.write'])).not.toThrow();
	});

	it('refuses creation when the actor has no rank room below them', async () => {
		const floor = await U.createAccount('floor', 'a-long-password', 'user');
		const floorActor: A.Actor = { id: floor.id, role: floor.role };
		const floorRole = makeRole('Floor', 0, ['roles.write']);
		give(floorActor, floorRole);

		expect(() => R.createRole(floorActor, 'BelowZero')).toThrow(R.RoleForbiddenError);
	});
});

describe('saveRoles', () => {
	it('saves edits and reorder atomically and reports what changed', () => {
		const a = R.createRole(lead, 'Alpha').id;
		const b = R.createRole(lead, 'Beta').id;
		const before = R.listRoles().map((r) => r.id);
		const order = [...before.filter((id) => id !== a && id !== b), b, a];

		const result = R.saveRoles(lead, {
			order,
			edits: [
				{ roleId: a, name: 'Alpha 2', description: 'helpers', permissions: ['logs', 'files'] }
			]
		});

		expect(result).toEqual({
			reordered: true,
			changes: [{ roleId: a, previousName: 'Alpha', name: 'Alpha 2', permissionsChanged: true }]
		});
		const after = R.listRoles();
		expect(after.map((r) => r.id)).toEqual(order);
		expect(after.find((r) => r.id === a)).toMatchObject({
			name: 'Alpha 2',
			description: 'helpers',
			permissions: ['logs', 'files']
		});
	});

	it('lets two roles swap names and refuses colliding or blank names', () => {
		const a = R.createRole(owner, 'One').id;
		const b = R.createRole(owner, 'Two').id;

		R.saveRoles(owner, {
			edits: [
				{ roleId: a, name: 'Two', description: '', permissions: [] },
				{ roleId: b, name: 'One', description: '', permissions: [] }
			]
		});
		expect(R.listRoles().find((r) => r.id === a)!.name).toBe('Two');
		expect(R.listRoles().find((r) => r.id === b)!.name).toBe('One');

		expect(() =>
			R.saveRoles(owner, {
				edits: [{ roleId: a, name: 'one', description: '', permissions: [] }]
			})
		).toThrow(R.RoleNameError);

		expect(() =>
			R.saveRoles(owner, {
				edits: [{ roleId: a, name: '   ', description: '', permissions: [] }]
			})
		).toThrow(R.RoleNameError);
	});

	it('refuses stale orders or unknown/duplicate role ids', () => {
		const a = R.createRole(owner, 'One').id;
		expect(() => R.saveRoles(owner, { order: [a], edits: [] })).toThrow('Reload');
		expect(() =>
			R.saveRoles(owner, {
				edits: [{ roleId: 999_999, name: 'x', description: '', permissions: [] }]
			})
		).toThrow('Reload');
		expect(() =>
			R.saveRoles(owner, {
				edits: [
					{ roleId: a, name: 'A1', description: '', permissions: [] },
					{ roleId: a, name: 'A2', description: '', permissions: [] }
				]
			})
		).toThrow('Reload');
	});

	it('forbids edits by read-only users, edits to locked roles, and unauthorized permissions', () => {
		const heldLower = makeRole('HeldLower', 20, ['logs']);
		give(lead, heldLower);
		const ownerOnly = makeRole('OwnerOnly', 25, ['users.write']);

		expect(() =>
			R.saveRoles(viewer, {
				edits: [{ roleId: viewerRoleId, name: 'Hacked', description: '', permissions: [] }]
			})
		).toThrow(R.RoleForbiddenError);

		// locked by rank (at or above lead)
		expect(() =>
			R.saveRoles(lead, {
				edits: [{ roleId: topRoleId, name: 'Top2', description: '', permissions: ['logs'] }]
			})
		).toThrow(R.RoleForbiddenError);
		expect(() =>
			R.saveRoles(lead, {
				edits: [{ roleId: leadRoleId, name: 'Lead2', description: '', permissions: ['logs'] }]
			})
		).toThrow(R.RoleForbiddenError);

		// locked because actor holds it
		expect(() =>
			R.saveRoles(lead, {
				edits: [{ roleId: heldLower, name: 'Held2', description: '', permissions: ['logs'] }]
			})
		).toThrow(R.RoleForbiddenError);

		// locked because it grants an owner-only permission
		expect(() =>
			R.saveRoles(lead, {
				edits: [{ roleId: ownerOnly, name: 'Renamed', description: '', permissions: ['logs'] }]
			})
		).toThrow(R.RoleForbiddenError);

		// granting a permission the actor does not hold, or an owner-only permission
		expect(() =>
			R.saveRoles(lead, {
				edits: [{ roleId: viewerRoleId, name: 'Viewer', description: '', permissions: ['backups'] }]
			})
		).toThrow(R.RoleForbiddenError);
		expect(() =>
			R.saveRoles(lead, {
				edits: [
					{ roleId: viewerRoleId, name: 'Viewer', description: '', permissions: ['users.write'] }
				]
			})
		).toThrow(R.RoleForbiddenError);
	});

	it('forbids moving a role above the actor rank, even when a rank gap exists', () => {
		// Between Lead (60, locked) and Top (90, locked) there is a rank gap (61..89),
		// so rank planning finds a slot, but lead may not move Viewer above their own rank.
		const before = R.listRoles().map((r) => r.id);
		const order = before.filter((id) => id !== viewerRoleId);
		order.splice(order.indexOf(leadRoleId), 0, viewerRoleId);

		expect(() => R.saveRoles(lead, { order, edits: [] })).toThrow(R.RoleForbiddenError);
		expect(R.listRoles().map((r) => r.id)).toEqual(before);

		// Owner has no rank ceiling and can place Viewer there.
		const res = R.saveRoles(owner, { order, edits: [] });
		expect(res).toEqual({ reordered: true, changes: [] });
		expect(R.listRoles().map((r) => r.id)).toEqual(order);
	});

	it('refuses reordering locked roles relative to each other', () => {
		const before = R.listRoles().map((r) => r.id);
		// Swap Top (90, locked) and Lead (60, locked)
		const order = [leadRoleId, topRoleId, viewerRoleId];
		expect(() => R.saveRoles(lead, { order, edits: [] })).toThrow(/above one you can't edit/);
		expect(R.listRoles().map((r) => r.id)).toEqual(before);
	});
});

describe('deleteRole', () => {
	it('marks a role deleted, frees its name, and enforces lock/rank rules', () => {
		const id = R.createRole(lead, 'Temp').id;
		give(viewer, id, one);

		expect(() => R.deleteRole(viewer, id)).toThrow(R.RoleForbiddenError);
		expect(() => R.deleteRole(lead, topRoleId)).toThrow(R.RoleForbiddenError);
		expect(() => R.deleteRole(lead, leadRoleId)).toThrow(R.RoleForbiddenError);

		const ownerOnly = makeRole('Secret', 20, ['users.write']);
		expect(() => R.deleteRole(lead, ownerOnly)).toThrow(R.RoleForbiddenError);

		const deleted = R.deleteRole(lead, id);
		expect(deleted).toEqual({ id, name: 'Temp' });
		expect(R.listRoles().find((r) => r.id === id)).toBeUndefined();
		expect(db.select().from(roles).where(eq(roles.id, id)).get()?.deletedAt).toBeTruthy();
		expect(() => R.createRole(lead, 'Temp')).not.toThrow();
	});

	it('refuses to delete a role that does not exist', () => {
		expect(() => R.deleteRole(owner, 999_999)).toThrow('not found');
		expect(() => R.deleteRole(viewer, 999_999)).toThrow(R.RoleForbiddenError);
	});
});
