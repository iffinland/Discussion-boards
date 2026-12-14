import type { ForumRoleRegistry, UserRole } from '../../types';
import {
  assertIdentifierLength,
  FORUM_SERVICE,
  ROLE_PREFIX,
  ROLE_REGISTRY_IDENTIFIER,
  toRoleIdentifier,
} from '../forum/forumIdentifiers';
import { isObject } from '../forum/forumPayloads';
import {
  resolveRegistry,
  resolveRoleForAddress,
  type RoleDecision,
  type RolesByName,
} from '../forum/forumRoles';
import { requestQortal } from '../qortal/qortalClient';
import { getAccountNames } from '../qortal/walletService';
import {
  listForumResources,
  readForumRecord,
  rememberPublication,
  type ForumResource,
} from './forumRecords';
import { encodeBase64Json } from './publishEncoding';

export const PRIMARY_SYSOP_ADDRESS = 'QiY1TzA7WYAN8DQpNLFpnWLqFnwnwyviLE';
const LAST_KNOWN_STORAGE_KEY = 'forum-roles:v1';

const ASSIGNABLE_ROLES: UserRole[] = [
  'SuperAdmin',
  'Admin',
  'Moderator',
  'Member',
];

/** The list used before 1.3.0. It is still the starting point. */
type RoleRegistryPayload = {
  version: 1;
  type: 'role-registry';
  updatedAt: number;
  registry: {
    primarySysOpAddress?: string;
    superAdminAddress?: string;
    sysOps?: string[];
    admins: string[];
    moderators: string[];
  };
};

/** The roles the forum works with, and whether they are known to be current. */
export type ForumAuthority = {
  registry: ForumRoleRegistry;
  rolesByName: RolesByName;
  isCurrent: boolean;
};

const normalizeAddressList = (input: unknown) => {
  if (!Array.isArray(input)) {
    return [];
  }

  const seen = new Set<string>();
  const next: string[] = [];

  input.forEach((value) => {
    if (typeof value !== 'string') {
      return;
    }

    const normalized = value.trim();
    if (
      !normalized ||
      normalized === PRIMARY_SYSOP_ADDRESS ||
      seen.has(normalized)
    ) {
      return;
    }

    seen.add(normalized);
    next.push(normalized);
  });

  return next;
};

export const createDefaultRoleRegistry = (): ForumRoleRegistry => ({
  primarySysOpAddress: PRIMARY_SYSOP_ADDRESS,
  sysOps: [],
  admins: [],
  moderators: [],
  updatedAt: null,
});

const parseRoleRegistryPayload = (raw: unknown): RoleRegistryPayload | null => {
  if (
    !isObject(raw) ||
    raw.type !== 'role-registry' ||
    !isObject(raw.registry)
  ) {
    return null;
  }

  return {
    version: 1,
    type: 'role-registry',
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    registry: {
      sysOps: normalizeAddressList(raw.registry.sysOps),
      admins: normalizeAddressList(raw.registry.admins),
      moderators: normalizeAddressList(raw.registry.moderators),
    },
  };
};

const toForumRoleRegistry = (
  payload: RoleRegistryPayload
): ForumRoleRegistry => {
  const sysOps = payload.registry.sysOps ?? [];

  return {
    primarySysOpAddress: PRIMARY_SYSOP_ADDRESS,
    sysOps,
    admins: payload.registry.admins.filter(
      (address) =>
        !payload.registry.moderators.includes(address) &&
        !sysOps.includes(address)
    ),
    moderators: payload.registry.moderators.filter(
      (address) =>
        !payload.registry.admins.includes(address) && !sysOps.includes(address)
    ),
    updatedAt: payload.updatedAt,
  };
};

const readLastKnown = (): ForumAuthority | null => {
  try {
    const raw = window.localStorage.getItem(LAST_KNOWN_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (
      !isObject(parsed) ||
      !isObject(parsed.registry) ||
      !isObject(parsed.rolesByName)
    ) {
      return null;
    }
    return {
      registry: {
        primarySysOpAddress: PRIMARY_SYSOP_ADDRESS,
        sysOps: normalizeAddressList(parsed.registry.sysOps),
        admins: normalizeAddressList(parsed.registry.admins),
        moderators: normalizeAddressList(parsed.registry.moderators),
        updatedAt: null,
      },
      rolesByName: parsed.rolesByName as Record<string, UserRole>,
      isCurrent: false,
    };
  } catch {
    return null;
  }
};

const writeLastKnown = (authority: ForumAuthority) => {
  try {
    window.localStorage.setItem(
      LAST_KNOWN_STORAGE_KEY,
      JSON.stringify(authority)
    );
  } catch {
    // Storage is optional.
  }
};

const loadRegistry = async (
  sysOpNames: string[]
): Promise<{ registry: ForumRoleRegistry; publishedAt: number }> => {
  if (sysOpNames.length === 0) {
    throw new Error('The name of the forum SysOp could not be read.');
  }

  const trusted = new Set(sysOpNames.map((name) => name.trim().toLowerCase()));
  const newest = (await listForumResources(ROLE_REGISTRY_IDENTIFIER))
    .filter(
      (resource) =>
        resource.identifier === ROLE_REGISTRY_IDENTIFIER &&
        trusted.has(resource.name.trim().toLowerCase())
    )
    .sort((a, b) => b.publishedAt - a.publishedAt)[0];
  if (!newest) {
    return { registry: createDefaultRoleRegistry(), publishedAt: 0 };
  }

  // An older list must never replace the newest one, so there is no fallback.
  const result = await readForumRecord(newest);
  const payload =
    result.state === 'ready' ? parseRoleRegistryPayload(result.data) : null;
  if (!payload) {
    throw new Error('The forum role list is not available on this node yet.');
  }
  return {
    registry: toForumRoleRegistry(payload),
    publishedAt: newest.publishedAt,
  };
};

const parseRoleDecision = (
  raw: unknown,
  resource: ForumResource
): RoleDecision | null =>
  isObject(raw) &&
  raw.type === 'role-decision' &&
  typeof raw.address === 'string' &&
  toRoleIdentifier(raw.address) === resource.identifier &&
  ASSIGNABLE_ROLES.some((role) => role === raw.role)
    ? {
        address: raw.address,
        role: raw.role as UserRole,
        by: resource.name,
        at: resource.publishedAt,
      }
    : null;

const namesOf = async (addresses: string[]) =>
  (await Promise.all(addresses.map(getAccountNames))).flat();

/** Reads the decisions of the given people. A missing one could change roles. */
const readDecisions = async (resources: ForumResource[], names: Set<string>) =>
  (
    await Promise.all(
      resources
        .filter((resource) => names.has(resource.name.trim().toLowerCase()))
        .map(async (resource) => {
          const result = await readForumRecord(resource);
          if (result.state === 'pending') {
            throw new Error(
              'A role decision is not available on this node yet.'
            );
          }
          const decision =
            result.state === 'ready'
              ? parseRoleDecision(result.data, resource)
              : null;
          return decision ? [decision] : [];
        })
    )
  ).flat();

const resolveRolesByName = async (registry: ForumRoleRegistry) => {
  const addresses = [
    registry.primarySysOpAddress,
    ...registry.sysOps,
    ...registry.admins,
    ...registry.moderators,
  ];
  const entries = await Promise.all(
    addresses.map(async (address) => {
      const names = await getAccountNames(address);
      const role = resolveRoleForAddress(address, registry);
      return names.map((name) => [name.trim().toLowerCase(), role] as const);
    })
  );
  return Object.fromEntries(entries.flat());
};

export const forumRolesService = {
  async loadAuthority(): Promise<ForumAuthority> {
    const sysOpNames = await getAccountNames(PRIMARY_SYSOP_ADDRESS).catch(
      () => []
    );
    try {
      const [base, decisions] = await Promise.all([
        loadRegistry(sysOpNames),
        listForumResources(ROLE_PREFIX),
      ]);
      const registry = await resolveRegistry(
        base.registry,
        base.publishedAt,
        (names) => readDecisions(decisions, names),
        namesOf
      );
      const authority: ForumAuthority = {
        registry,
        rolesByName: await resolveRolesByName(registry),
        isCurrent: true,
      };
      writeLastKnown(authority);
      return authority;
    } catch {
      return (
        readLastKnown() ?? {
          registry: createDefaultRoleRegistry(),
          rolesByName: Object.fromEntries(
            sysOpNames.map((name) => [name.trim().toLowerCase(), 'SysOp'])
          ),
          isCurrent: false,
        }
      );
    }
  },

  async publishRole(address: string, role: UserRole, ownerName: string) {
    const updatedAt = Date.now();
    const identifier = toRoleIdentifier(address);
    assertIdentifierLength(identifier);
    const payload = {
      version: 1,
      type: 'role-decision',
      updatedAt,
      address,
      role,
    };

    await requestQortal<unknown>({
      action: 'PUBLISH_QDN_RESOURCE',
      service: FORUM_SERVICE,
      name: ownerName,
      identifier,
      title: 'Forum role',
      description: 'Role of one wallet on the discussion board',
      tags: ['forum', 'role', 'qforum'],
      data64: encodeBase64Json(payload),
    });
    rememberPublication({
      name: ownerName,
      identifier,
      payload,
      publishedAt: updatedAt,
    });
  },
};
