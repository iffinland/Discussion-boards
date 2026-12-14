import type { ForumRoleRegistry, UserRole } from '../../types';

/** Roles by lower-case Qortal name. Names without an entry are members. */
export type RolesByName = Readonly<Record<string, UserRole>>;

export const isAdminRole = (role: UserRole) =>
  role === 'Admin' || role === 'SuperAdmin' || role === 'SysOp';

export const isModeratorRole = (role: UserRole) =>
  role === 'Moderator' || isAdminRole(role);

export const isSuperAdminRole = (role: UserRole) =>
  role === 'SuperAdmin' || role === 'SysOp';

export const roleOfName = (roles: RolesByName, name: string): UserRole => {
  const key = name.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(roles, key)
    ? roles[key]
    : 'Member';
};

export const resolveRoleForAddress = (
  address: string | null | undefined,
  registry: ForumRoleRegistry
): UserRole => {
  const normalized = address?.trim();
  if (!normalized) {
    return 'Member';
  }
  if (normalized === registry.primarySysOpAddress) {
    return 'SysOp';
  }
  if (registry.sysOps.includes(normalized)) {
    return 'SuperAdmin';
  }
  if (registry.admins.includes(normalized)) {
    return 'Admin';
  }
  return registry.moderators.includes(normalized) ? 'Moderator' : 'Member';
};
