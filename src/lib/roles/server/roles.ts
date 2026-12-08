import { and, countDistinct, eq, isNull } from 'drizzle-orm';

import { grantedBy, parseRules, type Permission } from '#lib/roles/permissions.js';
import { planRanks, type RankEntry } from '#lib/roles/rank-plan.js';
import { LOCK_MESSAGES, type RoleLock } from '#lib/roles/role-lock.js';
import { db } from '#lib/server/db/index.js';
import { roleAssignments, roles } from '#lib/server/db/schema.js';

import { can, type Actor } from './access';
import {
	canDeleteRole,
	canEditRole,
	canGrantRolePermissions,
	roleAssignable,
	roleLock
} from './grants';

/** Thrown when an actor is not allowed to create, edit, reorder, or delete a role. */
export class RoleForbiddenError extends Error {}

/** Thrown when a role name is blank or collides with another live role. */
export class RoleNameError extends Error {}

export type RoleRow = {
	id: number;
	name: string;
	description: string;
	rank: number;
	/** what was picked for the role */
	permissions: Permission[];
	/** what it grants, with what the picked ones imply */
	effective: Permission[];
	memberCount: number;
};

export type ActorRoleRow = RoleRow & {
	/** Why the actor cannot change this role, or null when they can. */
	lock: RoleLock | null;
	/** Whether the actor may hand this role to someone. */
	assignable: boolean;
};

export type RoleEdit = {
	roleId: number;
	name: string;
	description: string;
	permissions: Permission[];
};

type RoleChange = {
	roleId: number;
	previousName: string;
	name: string;
	permissionsChanged: boolean;
};

export type SaveRolesResult = {
	reordered: boolean;
	changes: RoleChange[];
};

/** Every live role, highest rank first, with member counts and optional per-actor lock state. */
export function listRoles(): RoleRow[];
export function listRoles(actor: Actor): ActorRoleRow[];
export function listRoles(actor?: Actor): RoleRow[] | ActorRoleRow[] {
	const counts = new Map(
		db
			.select({ roleId: roleAssignments.roleId, n: countDistinct(roleAssignments.userId) })
			.from(roleAssignments)
			.groupBy(roleAssignments.roleId)
			.all()
			.map((r) => [r.roleId, r.n])
	);
	const list: RoleRow[] = db
		.select()
		.from(roles)
		.where(isNull(roles.deletedAt))
		.all()
		.map((r) => {
			const rules = parseRules(r.rules);
			return {
				id: r.id,
				name: r.name,
				description: r.description,
				rank: r.rank,
				permissions: rules.allow,
				effective: grantedBy(rules),
				memberCount: counts.get(r.id) ?? 0
			};
		})
		.sort((a, b) => b.rank - a.rank || a.id - b.id);
	if (!actor) return list;
	return list.map((role) => ({
		...role,
		lock: roleLock(actor, role),
		assignable: roleAssignable(actor, role).ok
	}));
}

const nameTaken = (list: readonly { id: number; name: string }[], name: string, except?: number) =>
	list.some((r) => r.id !== except && r.name.toLowerCase() === name.toLowerCase());

const clean = (name: string) => {
	const trimmed = name.trim();
	if (!trimmed) throw new RoleNameError('Enter a name for the role.');
	return trimmed;
};

const getRole = (id: number) =>
	db
		.select()
		.from(roles)
		.where(and(eq(roles.id, id), isNull(roles.deletedAt)))
		.get();

const lockedIds = (actor: Actor, list: readonly RoleRow[]) =>
	new Set(list.filter((r) => roleLock(actor, r) !== null).map((r) => r.id));

function planBottom(list: readonly RoleRow[], locked: ReadonlySet<number>) {
	const order: RankEntry[] = [
		...list.map((r) => ({ id: r.id, rank: r.rank, locked: locked.has(r.id) })),
		{ id: 0, rank: null, locked: false }
	];
	return planRanks(order);
}

/** Adds a role at the bottom of the list, enforcing rank and permission rules for `actor`. */
export function createRole(actor: Actor, name: string, permissions: readonly Permission[] = []) {
	// Rank 0 is the lowest valid rank, so failing here means no valid rank can succeed.
	const baseCheck = canGrantRolePermissions(actor, permissions, 0);
	if (!baseCheck.ok) throw new RoleForbiddenError(baseCheck.reason ?? 'Not allowed');

	const trimmed = clean(name);
	const list = listRoles();
	if (nameTaken(list, trimmed))
		throw new RoleNameError(`A role named "${trimmed}" already exists. Pick another name.`);

	const plan = planBottom(list, lockedIds(actor, list));
	if (!plan) throw new Error('There is no room left below the other roles.');

	const rank = plan.get(0) ?? 0;
	const check = canGrantRolePermissions(actor, permissions, rank);
	if (!check.ok) throw new RoleForbiddenError(check.reason ?? 'Not allowed');

	return db.transaction((tx) => {
		for (const [id, nextRank] of plan)
			if (id !== 0) tx.update(roles).set({ rank: nextRank }).where(eq(roles.id, id)).run();
		return tx
			.insert(roles)
			.values({
				name: trimmed,
				rank,
				rules: JSON.stringify({ allow: permissions })
			})
			.returning()
			.get();
	});
}

/**
 * Saves role edits and/or a new order in one transaction, enforcing lock, rank, and permission
 * rules for `actor` on every role that moves or changes.
 */
export function saveRoles(
	actor: Actor,
	params: { order?: number[]; edits: RoleEdit[] }
): SaveRolesResult {
	if (!can(actor, 'roles.write')) throw new RoleForbiddenError(LOCK_MESSAGES['read-only']);

	const list = listRoles();
	const byId = new Map(list.map((r) => [r.id, r]));
	const stale = 'Roles changed since this page loaded. Reload it and try again.';
	if (new Set(params.edits.map((e) => e.roleId)).size !== params.edits.length)
		throw new Error(stale);
	if (params.edits.some((e) => !byId.has(e.roleId))) throw new Error(stale);

	const locked = lockedIds(actor, list);
	let ranks = new Map<number, number>();
	if (params.order) {
		const order = params.order;
		if (
			order.length !== list.length ||
			new Set(order).size !== order.length ||
			!order.every((id) => byId.has(id))
		)
			throw new Error(stale);
		const plan = planRanks(
			order.map((id) => ({ id, rank: byId.get(id)!.rank, locked: locked.has(id) }))
		);
		if (!plan) throw new Error("You can't move a role above one you can't edit.");
		ranks = plan;
	}

	const editsById = new Map(params.edits.map((e) => [e.roleId, e]));
	const names = new Set<string>();
	for (const r of list) {
		const name = (editsById.get(r.id)?.name ?? r.name).trim();
		if (!name) throw new RoleNameError('Enter a name for the role.');
		if (names.has(name.toLowerCase()))
			throw new RoleNameError(`Two roles would both be named "${name}". Pick another name.`);
		names.add(name.toLowerCase());
	}

	// Every role that changes, by edit or by being moved, must be editable by actor at its final rank.
	const changed = new Set([...ranks.keys(), ...params.edits.map((e) => e.roleId)]);
	for (const id of changed) {
		const existing = byId.get(id)!;
		const edit = editsById.get(id);
		const check = canEditRole(
			actor,
			id,
			edit?.permissions ?? existing.permissions,
			ranks.get(id) ?? existing.rank
		);
		if (!check.ok) throw new RoleForbiddenError(`${existing.name}: ${check.reason}`);
	}

	db.transaction((tx) => {
		// Park renamed roles on their unique ids first so swapping two names cannot collide.
		for (const e of params.edits)
			if (e.name.trim() !== byId.get(e.roleId)!.name)
				tx.update(roles)
					.set({ name: `#${e.roleId}` })
					.where(eq(roles.id, e.roleId))
					.run();
		for (const [id, rank] of ranks) tx.update(roles).set({ rank }).where(eq(roles.id, id)).run();
		for (const e of params.edits)
			tx.update(roles)
				.set({
					name: e.name.trim(),
					description: e.description.trim(),
					rules: JSON.stringify({ allow: e.permissions })
				})
				.where(eq(roles.id, e.roleId))
				.run();
	});

	const changes: RoleChange[] = params.edits.map((edit) => {
		const was = byId.get(edit.roleId)!;
		const nextName = edit.name.trim();
		return {
			roleId: edit.roleId,
			previousName: was.name,
			name: nextName,
			permissionsChanged: [...edit.permissions].sort().join() !== [...was.permissions].sort().join()
		};
	});

	return { reordered: ranks.size > 0, changes };
}

/** Marks the role deleted if `actor` may delete it. Assignments stay but no longer grant anything. */
export function deleteRole(actor: Actor, id: number): { id: number; name: string } {
	if (!can(actor, 'roles.write')) throw new RoleForbiddenError(LOCK_MESSAGES['read-only']);
	const role = getRole(id);
	if (!role) throw new Error('Role not found');
	const check = canDeleteRole(actor, id);
	if (!check.ok) throw new RoleForbiddenError(check.reason ?? 'Not allowed');
	db.update(roles).set({ deletedAt: new Date() }).where(eq(roles.id, id)).run();
	return { id: role.id, name: role.name };
}
