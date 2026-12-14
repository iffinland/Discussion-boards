import type { Post, PostPoll, SubTopic, Topic } from '../../types';
import type { ForumRecordResult, ForumResource } from '../qdn/forumRecords';
import {
  canBeCreatorOf,
  parseEntityIdentifier,
  parsePostIdentifier,
  SUBTOPIC_PREFIX,
  toThreadPartition,
  TOPIC_PREFIX,
} from './forumIdentifiers';
import {
  isWithdrawnPayload,
  parsePostPayload,
  parseSubTopicPayload,
  parseThreadIndexLikes,
  parseTopicPayload,
} from './forumPayloads';
import {
  isAdminRole,
  isModeratorRole,
  roleOfName,
  type RolesByName,
} from './forumRoles';

/*
 * Anyone can publish any identifier under their own name, and can write any
 * author into the document. The only trustworthy facts are the publisher name
 * and the times reported by the node. This module turns the published copies of
 * an item into the one the forum shows:
 *
 * - the author is the first publisher whose name matches the hash in the id;
 * - text comes only from the author (topics and sub-topics also from admins);
 * - moderation and deletion by others need the matching role;
 * - everyone else's copy counts only for their own like, vote or tip.
 */

export type ReadRecord = (
  resource: ForumResource
) => Promise<ForumRecordResult>;

export type AddressOf = (name: string) => Promise<string | null>;

export type Resolution<T> = {
  item: T | null;
  /** Published, but the node does not have enough data to show it yet. */
  isPending: boolean;
  /** Something that could change the result has not been downloaded yet. */
  isIncomplete: boolean;
};

type Version<T> = {
  resource: ForumResource;
  payload: T | null;
  isWithdrawn: boolean;
};

const newestFirst = (a: ForumResource, b: ForumResource) =>
  b.publishedAt - a.publishedAt;

const isSameName = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

export const findCreator = (entityId: string, resources: ForumResource[]) =>
  resources
    .filter((resource) => canBeCreatorOf(entityId, resource.name))
    .reduce<ForumResource | null>(
      (first, resource) =>
        !first || resource.createdAt < first.createdAt ? resource : first,
      null
    );

const groupByEntity = (
  resources: ForumResource[],
  idOf: (resource: ForumResource) => string | null
) => {
  const groups = new Map<string, ForumResource[]>();
  resources.forEach((resource) => {
    const id = idOf(resource);
    if (id) {
      groups.set(id, [...(groups.get(id) ?? []), resource]);
    }
  });
  return groups;
};

export const groupTopicResources = (resources: ForumResource[]) =>
  groupByEntity(resources, (resource) =>
    parseEntityIdentifier(resource.identifier, TOPIC_PREFIX)
  );

export const groupSubTopicResources = (resources: ForumResource[]) =>
  groupByEntity(resources, (resource) =>
    parseEntityIdentifier(resource.identifier, SUBTOPIC_PREFIX)
  );

export const groupPostResources = (
  resources: ForumResource[],
  subTopicId: string
) => {
  const partition = toThreadPartition(subTopicId);
  return groupByEntity(resources, (resource) => {
    const parsed = parsePostIdentifier(resource.identifier);
    return parsed &&
      (parsed.partition === null || parsed.partition === partition)
      ? parsed.postId
      : null;
  });
};

/**
 * Reads versions from newest to oldest until one is usable. Only the creator
 * can withdraw an item; others merely withdraw their own copy of it.
 */
const readNewest = async <T>(
  resources: ForumResource[],
  read: ReadRecord,
  parse: (data: unknown) => T | null,
  creator: ForumResource | null
): Promise<{ version: Version<T> | null; isIncomplete: boolean }> => {
  let isIncomplete = false;

  for (const resource of [...resources].sort(newestFirst)) {
    const result = await read(resource);
    if (result.state === 'pending') {
      isIncomplete = true;
      continue;
    }
    if (result.state === 'unavailable') {
      continue;
    }

    const isWithdrawn =
      isWithdrawnPayload(result.data) &&
      creator !== null &&
      isSameName(resource.name, creator.name);
    const payload = parse(result.data);
    if (isWithdrawn || payload) {
      return { version: { resource, payload, isWithdrawn }, isIncomplete };
    }
  }

  return { version: null, isIncomplete };
};

const resolved = <T>(
  item: T | null,
  isIncomplete: boolean,
  isPending = false
): Resolution<T> => ({ item, isIncomplete, isPending });

const createdAtOf = (resource: ForumResource) =>
  new Date(resource.createdAt).toISOString();

type ManagedPayload = { status: 'active' | 'deleted' };

/**
 * Topics and sub-topics: the newest copy by an admin counts. The creator's own
 * copy counts until an admin has published one, and can always withdraw it.
 */
const resolveManaged = async <T extends ManagedPayload>(
  creator: ForumResource | null,
  resources: ForumResource[],
  roles: RolesByName,
  read: ReadRecord,
  parse: (data: unknown) => T | null
) => {
  const byAdmins = resources.filter((resource) =>
    isAdminRole(roleOfName(roles, resource.name))
  );
  const admin = await readNewest(byAdmins, read, parse, creator);
  const adminVersion = admin.version;

  const own =
    creator &&
    !byAdmins.includes(creator) &&
    (!adminVersion || creator.publishedAt > adminVersion.resource.publishedAt)
      ? await readNewest([creator], read, parse, creator)
      : { version: null, isIncomplete: false };

  const isIncomplete = admin.isIncomplete || own.isIncomplete;
  const version = adminVersion ?? own.version;
  const isRemoved = [own.version, version].some(
    (entry) => entry?.isWithdrawn || entry?.payload?.status === 'deleted'
  );

  return {
    version: isRemoved ? null : version,
    isByAdmin: Boolean(adminVersion),
    isIncomplete,
    isPending: !version && isIncomplete,
  };
};

export const resolveTopic = async (
  topicId: string,
  resources: ForumResource[],
  roles: RolesByName,
  read: ReadRecord
): Promise<Resolution<Topic>> => {
  const creator = findCreator(topicId, resources);
  // Only admins create main topics, so a member's copy never counts.
  const trusted = resources.filter((resource) =>
    isAdminRole(roleOfName(roles, resource.name))
  );
  if (trusted.length === 0) {
    return resolved<Topic>(null, false);
  }

  const { version, isIncomplete, isPending } = await resolveManaged(
    creator && trusted.includes(creator) ? creator : null,
    trusted,
    roles,
    read,
    (data) => {
      const payload = parseTopicPayload(data);
      return payload?.topic.id === topicId ? payload : null;
    }
  );
  if (!version?.payload) {
    return resolved<Topic>(null, isIncomplete, isPending);
  }

  const { topic } = version.payload;
  return resolved(
    {
      ...topic,
      createdByUserId: creator?.name ?? version.resource.name,
      createdAt: createdAtOf(creator ?? version.resource),
    },
    isIncomplete
  );
};

const MEMBER_SUBTOPIC_STATE = {
  isPinned: false,
  pinnedAt: null,
  isSolved: false,
  solvedAt: null,
  solvedByUserId: null,
  status: 'open',
  visibility: 'visible',
  lastModerationAction: null,
  lastModerationReason: null,
  lastModeratedByUserId: null,
  lastModeratedAt: null,
} as const;

export const resolveSubTopic = async (
  subTopicId: string,
  resources: ForumResource[],
  roles: RolesByName,
  read: ReadRecord
): Promise<Resolution<SubTopic>> => {
  const creator = findCreator(subTopicId, resources);
  const parse = (data: unknown) => {
    const payload = parseSubTopicPayload(data);
    return payload?.subTopic.id === subTopicId ? payload : null;
  };
  const base = await resolveManaged(creator, resources, roles, read, parse);
  if (!base.version?.payload) {
    return resolved<SubTopic>(null, base.isIncomplete, base.isPending);
  }

  const { resource, payload } = base.version;
  const author = creator?.name ?? payload.subTopic.authorUserId;
  let subTopic: SubTopic = {
    ...payload.subTopic,
    ...(base.isByAdmin ? {} : MEMBER_SUBTOPIC_STATE),
    authorUserId: author,
    createdAt: createdAtOf(creator ?? resource),
  };

  // Moderators may lock or solve a sub-topic, but not change anything else.
  const moderation = await readNewest(
    resources.filter(
      (item) =>
        roleOfName(roles, item.name) === 'Moderator' &&
        (!base.isByAdmin || item.publishedAt > resource.publishedAt)
    ),
    read,
    parse,
    creator
  );
  const moderated = moderation.version?.payload?.subTopic;
  if (moderated) {
    subTopic = {
      ...subTopic,
      status: moderated.status,
      isSolved: moderated.isSolved,
      solvedAt: moderated.solvedAt,
      solvedByUserId: moderated.solvedByUserId,
      lastModerationAction: moderated.lastModerationAction,
      lastModerationReason: moderated.lastModerationReason,
      lastModeratedByUserId: moderation.version?.resource.name ?? null,
      lastModeratedAt: moderated.lastModeratedAt,
    };
  }

  return resolved(subTopic, base.isIncomplete || moderation.isIncomplete);
};

/** A like is stored as the wallet address, or as the name without one. */
const likeKeysOf = (name: string, address: string | null) => [
  ...(address ? [`addr:${address.toLowerCase()}`] : []),
  `user:${name.toLowerCase()}`,
];

const findOwnVote = (poll: PostPoll, name: string, address: string | null) =>
  poll.votes.find(
    (vote) =>
      vote.voterId === address ||
      vote.voterId.toLowerCase() === name.toLowerCase()
  );

export const resolvePost = async (
  postId: string,
  resources: ForumResource[],
  roles: RolesByName,
  read: ReadRecord,
  addressOf: AddressOf,
  indexLikeKeys: string[] = []
): Promise<Resolution<Post>> => {
  const creator = findCreator(postId, resources);
  // Without the author's own document there is nothing to verify.
  if (!creator) {
    return resolved<Post>(null, false);
  }

  const parse = (data: unknown) => {
    const payload = parsePostPayload(data);
    return payload?.post.id === postId ? payload : null;
  };
  const byPublisher = new Map<string, ForumResource[]>();
  resources.forEach((resource) => {
    const key = resource.name.toLowerCase();
    byPublisher.set(key, [...(byPublisher.get(key) ?? []), resource]);
  });

  const versions = await Promise.all(
    [...byPublisher.values()].map((items) =>
      readNewest(items, read, parse, creator)
    )
  );
  const isIncomplete = versions.some((entry) => entry.isIncomplete);
  const usable = versions.flatMap((entry) =>
    entry.version ? [entry.version] : []
  );
  const own = usable.find((entry) =>
    isSameName(entry.resource.name, creator.name)
  );
  const isDeletedByAdmin = usable.some(
    (entry) =>
      entry.payload?.status === 'deleted' &&
      isAdminRole(roleOfName(roles, entry.resource.name))
  );

  if (
    isDeletedByAdmin ||
    own?.isWithdrawn ||
    own?.payload?.status === 'deleted'
  ) {
    return resolved<Post>(null, isIncomplete);
  }
  if (!own?.payload) {
    return resolved<Post>(null, isIncomplete, isIncomplete);
  }

  const { post } = own.payload;
  const copies = usable.flatMap((entry) =>
    entry.payload
      ? [{ resource: entry.resource, post: entry.payload.post }]
      : []
  );
  const moderatorCopies = copies
    .filter((copy) => isModeratorRole(roleOfName(roles, copy.resource.name)))
    .sort((a, b) => newestFirst(a.resource, b.resource));

  const likedBy = new Set(indexLikeKeys);
  const votes: PostPoll['votes'] = [];
  const closedCopy = [...copies]
    .filter(
      (copy) =>
        copy.post.poll?.closedAt &&
        (isSameName(copy.resource.name, creator.name) ||
          moderatorCopies.includes(copy))
    )
    .sort((a, b) => b.resource.publishedAt - a.resource.publishedAt)
    .pop();

  for (const copy of copies) {
    const { name } = copy.resource;
    const copyVotes = post.poll ? (copy.post.poll?.votes ?? []) : [];
    if (copy.post.likedByAddresses.length === 0 && copyVotes.length === 0) {
      continue;
    }

    const address = await addressOf(name);
    const likeKeys = likeKeysOf(name, address);
    if (
      copy.post.likedByAddresses.some((entry) =>
        likeKeys.includes(entry.toLowerCase())
      )
    ) {
      likedBy.add(likeKeys[0]);
    }

    const vote = copy.post.poll && findOwnVote(copy.post.poll, name, address);
    const optionIds = vote?.optionIds.filter((id) =>
      post.poll?.options.some((option) => option.id === id)
    );
    if (vote && optionIds?.length) {
      votes.push({
        ...vote,
        voterId: address ?? name,
        optionIds:
          post.poll?.mode === 'single' ? optionIds.slice(0, 1) : optionIds,
      });
    }
  }

  const tippers = copies.filter(
    (copy) =>
      copy.post.tips > 0 && !isSameName(copy.resource.name, creator.name)
  );
  const pinnedCopy = moderatorCopies[0];

  return resolved(
    {
      ...post,
      authorUserId: creator.name,
      createdAt: createdAtOf(creator),
      poll: post.poll
        ? {
            ...post.poll,
            votes,
            closedAt: closedCopy?.post.poll?.closedAt ?? null,
            closedByUserId: closedCopy?.post.poll?.closedByUserId ?? null,
          }
        : null,
      isPinned: pinnedCopy?.post.isPinned === true,
      pinnedAt: pinnedCopy?.post.isPinned ? pinnedCopy.post.pinnedAt : null,
      pinnedByUserId: pinnedCopy?.post.isPinned
        ? pinnedCopy.post.pinnedByUserId
        : null,
      likes: likedBy.size,
      likedByAddresses: [...likedBy],
      tips: Math.min(
        tippers.length,
        Math.max(0, ...tippers.map((copy) => copy.post.tips))
      ),
    },
    isIncomplete
  );
};

/**
 * Before 1.2.0 a like could end up only in the thread index of the person who
 * gave it. Such an index proves the like of its publisher, and nothing else.
 */
export const readIndexLikes = async (
  resources: ForumResource[],
  read: ReadRecord,
  addressOf: AddressOf
): Promise<{ likeKeys: Map<string, string[]>; isIncomplete: boolean }> => {
  const likeKeys = new Map<string, string[]>();
  let isIncomplete = false;

  await Promise.all(
    resources.map(async (resource) => {
      const result = await read(resource);
      isIncomplete = isIncomplete || result.state === 'pending';
      const likes =
        result.state === 'ready' ? parseThreadIndexLikes(result.data) : [];
      if (likes.length === 0) {
        return;
      }

      const ownKeys = likeKeysOf(resource.name, await addressOf(resource.name));
      likes.forEach(({ postId, likedBy }) => {
        if (likedBy.some((key) => ownKeys.includes(key.toLowerCase()))) {
          likeKeys.set(postId, [...(likeKeys.get(postId) ?? []), ownKeys[0]]);
        }
      });
    })
  );

  return { likeKeys, isIncomplete };
};

export type ThreadActivity = {
  postCount: number;
  lastPostAt: number;
  lastPostAuthorUserId: string;
};

/** Post totals per thread partition, from the list of documents alone. */
export const summarizeActivity = (resources: ForumResource[]) => {
  const groups = groupByEntity(
    resources,
    (resource) => parsePostIdentifier(resource.identifier)?.postId ?? null
  );
  const activity = new Map<string, ThreadActivity>();

  groups.forEach((items, postId) => {
    const creator = findCreator(postId, items);
    const partition = items
      .map((item) => parsePostIdentifier(item.identifier)?.partition)
      .find(Boolean);
    if (!creator || !partition) {
      return;
    }

    const current = activity.get(partition);
    activity.set(partition, {
      postCount: (current?.postCount ?? 0) + 1,
      ...(current && current.lastPostAt >= creator.createdAt
        ? {
            lastPostAt: current.lastPostAt,
            lastPostAuthorUserId: current.lastPostAuthorUserId,
          }
        : {
            lastPostAt: creator.createdAt,
            lastPostAuthorUserId: creator.name,
          }),
    });
  });

  return activity;
};
