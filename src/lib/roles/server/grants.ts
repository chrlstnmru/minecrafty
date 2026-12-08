import { eq } from 'drizzle-orm';

import { MAX_RANK, closure, registry, type Permission } from '#lib/roles/permissions.js';
import { LOCK_MESSAGES, type RoleLock } from '#lib/roles/role-lock.js';
import { db } from '#lib/server/db/index.js';
import { roles, users } from '#lib/server/db/schema.js';

import { can, entriesFor, grantingRank, holdsRole, rankOf, resolve, type Actor } from './access';

export interface GrantCheck {
	ok: boolean;
	reason?: string;
}

const deny = (reason: string): GrantCheck => ({ ok: false, reason });
const allow: GrantCheck = { ok: true };

const isOwner = (actor: Actor) => actor.role === 'owner';

function activeRole(roleId: number) {
	const row = db.select().from(roles).where(eq(roles.id, roleId)).get();
	return row && !row.deletedAt ? row : undefined;
}

const storedPermissions = (role: { rules: string }) =>
	(JSON.parse(role.rules) as { allow?: Permission[] }).allow ?? [];

const ownerOnlyIn = (permissions: readonly Permission[]) =>
	[...closure(permissions)].find((key) => registry[key].ownerOnlyGrant);

/**
 * Whether the actor may hand this role to people at all: the owner may give any role, anyone
 * else only one ranked below their own that grants nothing owner-only.
 */
export function roleAssignable(
	actor: Actor,
	role: { rank: number; permissions: readonly Permission[] }
): GrantCheck {
	if (isOwner(actor)) return allow;
	if (!(role.rank < rankOf(actor))) return deny('You can only assign roles ranked below your own');
	const ownerOnly = ownerOnlyIn(role.permissions);
	if (ownerOnly)
		return deny(`Only the owner may assign a role that grants "${registry[ownerOnly].label}"`);
	return allow;
}

export function roleLock(
	actor: Actor,
	role: { id: number; rank: number; permissions: readonly Permission[] }
): RoleLock | null {
	if (!can(actor, 'roles.write')) return 'read-only';
	if (isOwner(actor)) return null;
	if (!(role.rank < rankOf(actor))) return 'rank';
	if (holdsRole(actor.id, role.id)) return 'held';
	if (role.permissions.some((key) => registry[key].ownerOnlyGrant)) return 'owner-only';
	return null;
}

/**
 * Whether the actor may create or edit a role holding these permissions at `rank`: they must hold
 * `roles.write`, only the owner may add an owner-only permission, anyone else may only hand out
 * what they hold panel-wide themselves (an addition to sv-erp's rules), and the rank must be below
 * their own.
 */
export function canGrantRolePermissions(
	actor: Actor,
	permissions: readonly Permission[],
	rank: number
): GrantCheck {
	if (!Number.isInteger(rank) || rank < 0 || rank > MAX_RANK)
		return deny(`Rank is a whole number from 0 to ${MAX_RANK}`);
	if (!can(actor, 'roles.write')) return deny('You cannot manage roles');
	if (isOwner(actor)) return allow;

	const wanted = closure(permissions);
	const ownerOnly = ownerOnlyIn(permissions);
	if (ownerOnly) return deny(`Only the owner may grant "${registry[ownerOnly].label}"`);

	const held = resolve(entriesFor(actor.id), null);
	const missing = [...wanted].find((key) => !held.has(key));
	if (missing) return deny(`You do not hold "${registry[missing].label}" yourself`);

	if (!(rank < rankOf(actor))) return deny('A role must rank below your own');
	return allow;
}

/** The same, for a role that exists: it must not be locked for the actor. */
export function canEditRole(
	actor: Actor,
	roleId: number,
	permissions: readonly Permission[],
	rank: number
): GrantCheck {
	const role = activeRole(roleId);
	if (!role) return deny('Role not found');
	// the stored permissions matter for the owner-only check, so read them back
	const lock = roleLock(actor, {
		id: role.id,
		rank: role.rank,
		permissions: storedPermissions(role)
	});
	if (lock) return deny(LOCK_MESSAGES[lock]);
	return canGrantRolePermissions(actor, permissions, rank);
}

export function canDeleteRole(actor: Actor, roleId: number): GrantCheck {
	const role = activeRole(roleId);
	if (!role) return deny('Role not found');
	const lock = roleLock(actor, {
		id: role.id,
		rank: role.rank,
		permissions: storedPermissions(role)
	});
	return lock ? deny(LOCK_MESSAGES[lock]) : allow;
}

/**
 * Whether the actor may use a `hierarchical` permission on a person: they must hold it (on the
 * instance, if given), the person must not be themselves or the owner, and the actor's rank for
 * that permission must be above the person's highest rank.
 */
export function canActOnRecord(
	actor: Actor,
	key: Permission,
	subject: { userId: number; instanceId?: number | null }
): GrantCheck {
	if (!can(actor, key, { instanceId: subject.instanceId ?? undefined }))
		return deny('You are not allowed to do that');
	if (subject.userId === actor.id) return deny('You cannot do that to yourself');
	const person = db.select().from(users).where(eq(users.id, subject.userId)).get();
	if (!person) return deny('User not found');
	if (person.role === 'owner' && !isOwner(actor)) return deny('Nobody can act on the owner');
	if (isOwner(actor)) return allow;

	const subjectRank = rankOf({ id: person.id, role: person.role });
	return grantingRank(actor, key, subject.instanceId ?? null) > subjectRank
		? allow
		: deny('That person ranks as high as you or higher');
}

/** Whether the actor may give the person this role, on an instance or panel-wide (null). */
export function canAssignRole(
	actor: Actor,
	params: { subjectUserId: number; roleId: number; instanceId: number | null }
): GrantCheck {
	const role = activeRole(params.roleId);
	if (!role) return deny('Role not found');
	const onRecord = canActOnRecord(actor, 'roles.assign', {
		userId: params.subjectUserId,
		instanceId: null
	});
	if (!onRecord.ok) return onRecord;
	return roleAssignable(actor, { rank: role.rank, permissions: storedPermissions(role) });
}

/** Whether the actor may add an account. Accounts start with no roles; the owner is made at setup. */
export function canAddUser(actor: Actor): GrantCheck {
	return can(actor, 'users.write') ? allow : deny('You are not allowed to add users');
}
