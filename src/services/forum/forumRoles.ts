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

const ROLE_RANK: Record<UserRole, number> = {
  Member: 0,
  Moderator: 1,
  Admin: 2,
  SuperAdmin: 3,
  SysOp: 4,
};

/** Staff can only give and take away roles that are below their own. */
export const canChangeRole = (
  actor: UserRole,
  current: UserRole,
  next: UserRole
) =>
  ROLE_RANK[actor] >= ROLE_RANK.Admin &&
  ROLE_RANK[actor] > ROLE_RANK[current] &&
  ROLE_RANK[actor] > ROLE_RANK[next];

/** One published decision about the role of one wallet. */
export type RoleDecision = {
  address: string;
  role: UserRole;
  by: string;
  at: number;
};

/**
 * Works out the roles from the top down. `decisionsBy` is asked only for people
 * who are already known to be staff, because anyone can publish a decision. A
 * decision counts only while the person who made it still has a higher role than
 * the one it gives. Among the decisions that count, the newest one wins.
 */
export const resolveRegistry = async (
  base: ForumRoleRegistry,
  baseTime: number,
  decisionsBy: (names: Set<string>) => Promise<RoleDecision[]>,
  namesOf: (addresses: string[]) => Promise<string[]>
): Promise<ForumRoleRegistry> => {
  const sysOp = base.primarySysOpAddress;
  const toKeys = async (addresses: string[]) =>
    (await namesOf(addresses)).map((name) => name.trim().toLowerCase());
  const newest = new Map<string, RoleDecision>();
  const placed = new Set([sysOp]);

  const consider = (decision: RoleDecision) => {
    const current = newest.get(decision.address);
    if (
      !current ||
      decision.at > current.at ||
      (decision.at === current.at && decision.by < current.by)
    ) {
      newest.set(decision.address, decision);
    }
  };
  /** Adds the decisions of a level, then settles who gets the role below it. */
  const settle = async (names: string[], role: UserRole) => {
    const level = new Set(names);
    (level.size > 0 ? await decisionsBy(level) : [])
      .filter((decision) => ROLE_RANK[decision.role] <= ROLE_RANK[role])
      .forEach(consider);
    const addresses = [...newest.values()]
      .filter(
        (decision) => decision.role === role && !placed.has(decision.address)
      )
      .map((decision) => decision.address);
    addresses.forEach((address) => placed.add(address));
    return addresses;
  };

  (
    [
      ['SuperAdmin', base.sysOps],
      ['Admin', base.admins],
      ['Moderator', base.moderators],
    ] as const
  ).forEach(([role, addresses]) =>
    addresses.forEach((address) =>
      consider({ address, role, by: '', at: baseTime })
    )
  );

  const sysOps = await settle(await toKeys([sysOp]), 'SuperAdmin');
  const admins = await settle(await toKeys(sysOps), 'Admin');
  const moderators = await settle(await toKeys(admins), 'Moderator');
  return {
    ...base,
    sysOps,
    admins,
    moderators,
    updatedAt: Math.max(
      0,
      ...[...newest.values()].map((decision) => decision.at)
    ),
  };
};
