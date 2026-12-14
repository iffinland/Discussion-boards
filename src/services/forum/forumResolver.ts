import type { Post, PostPoll, SubTopic, Topic } from '../../types';
import type { ForumRecordResult, ForumResource } from '../qdn/forumRecords';
import {
  LEGACY_COPIES_UNTIL,
  NO_MODERATION,
  parseActivity,
  parsePollVote,
  applyThreadModeration,
  type TipReference,
  type ThreadModeration,
} from './forumActions';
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
 * - likes, votes and tips count only for the person who published them.
 *
 * Until 1.3.0 such actions were copies of the whole post, so older copies are
 * still read. New ones are described in forumActions.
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
  read: ReadRecord,
  moderation: ThreadModeration = NO_MODERATION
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
  const legacy = await readNewest(
    resources.filter(
      (item) =>
        roleOfName(roles, item.name) === 'Moderator' &&
        item.publishedAt < LEGACY_COPIES_UNTIL &&
        (!base.isByAdmin || item.publishedAt > resource.publishedAt)
    ),
    read,
    parse,
    creator
  );
  const moderated = legacy.version?.payload?.subTopic;
  if (moderated) {
    subTopic = {
      ...subTopic,
      status: moderated.status,
      isSolved: moderated.isSolved,
      solvedAt: moderated.solvedAt,
      solvedByUserId: moderated.solvedByUserId,
      lastModerationAction: moderated.lastModerationAction,
      lastModerationReason: moderated.lastModerationReason,
      lastModeratedByUserId: legacy.version?.resource.name ?? null,
      lastModeratedAt: moderated.lastModeratedAt,
    };
  }

  return resolved(
    applyThreadModeration(subTopic, moderation.thread),
    base.isIncomplete || legacy.isIncomplete
  );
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

export type PostActions = {
  likeKeys?: string[];
  moderation?: ThreadModeration;
};

export const resolvePost = async (
  postId: string,
  allResources: ForumResource[],
  roles: RolesByName,
  read: ReadRecord,
  addressOf: AddressOf,
  { likeKeys: newLikeKeys = [], moderation }: PostActions = {}
): Promise<Resolution<Post>> => {
  const resources = allResources.filter(
    (resource) =>
      canBeCreatorOf(postId, resource.name) ||
      resource.publishedAt < LEGACY_COPIES_UNTIL
  );
  const decisions = moderation?.posts.get(postId) ?? {};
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
    (decisions.removed?.value ?? isDeletedByAdmin) ||
    own?.isWithdrawn ||
    own?.payload?.status === 'deleted'
  ) {
    return resolved<Post>(null, isIncomplete);
  }
  if (!own?.payload) {
    return resolved<Post>(null, isIncomplete, isIncomplete);
  }

  const { post } = own.payload;
  const { pinned, pollClosed } = decisions;
  const copies = usable.flatMap((entry) =>
    entry.payload
      ? [{ resource: entry.resource, post: entry.payload.post }]
      : []
  );
  const moderatorCopies = copies
    .filter((copy) => isModeratorRole(roleOfName(roles, copy.resource.name)))
    .sort((a, b) => newestFirst(a.resource, b.resource));

  const likedBy = new Set(newLikeKeys);
  const votes = new Map<string, PostPoll['votes'][number]>();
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
      const voterId = address ?? name;
      votes.set(voterId, {
        ...vote,
        voterId,
        optionIds:
          post.poll?.mode === 'single' ? optionIds.slice(0, 1) : optionIds,
      });
    }
  }

  const tippers = copies.filter(
    (copy) =>
      copy.post.tips > 0 && !isSameName(copy.resource.name, creator.name)
  );
  const legacyPin = moderatorCopies[0]?.post;
  const pin = pinned
    ? {
        isPinned: pinned.value,
        pinnedAt: pinned.value ? new Date(pinned.at).toISOString() : null,
        pinnedByUserId: pinned.value ? pinned.by : null,
      }
    : {
        isPinned: legacyPin?.isPinned === true,
        pinnedAt: legacyPin?.isPinned ? legacyPin.pinnedAt : null,
        pinnedByUserId: legacyPin?.isPinned ? legacyPin.pinnedByUserId : null,
      };

  return resolved(
    {
      ...post,
      authorUserId: creator.name,
      createdAt: createdAtOf(creator),
      poll: post.poll
        ? {
            ...post.poll,
            votes: [...votes.values()],
            closedAt: pollClosed?.value
              ? new Date(pollClosed.at).toISOString()
              : (closedCopy?.post.poll?.closedAt ?? null),
            closedByUserId: pollClosed?.value
              ? pollClosed.by
              : (closedCopy?.post.poll?.closedByUserId ?? null),
          }
        : null,
      ...pin,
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

const addTo = <T>(map: Map<string, T[]>, key: string, value: T) =>
  map.set(key, [...(map.get(key) ?? []), value]);

export type ClaimedTip = TipReference & { by: string };

/** Reads what each person has published about the thread under their own name. */
export const readActivity = async (
  resources: ForumResource[],
  read: ReadRecord,
  addressOf: AddressOf
) => {
  const likeKeys = new Map<string, string[]>();
  const tips: ClaimedTip[] = [];
  let isIncomplete = false;

  await Promise.all(
    resources.map(async (resource) => {
      const result = await read(resource);
      isIncomplete = isIncomplete || result.state === 'pending';
      const activity =
        result.state === 'ready' ? parseActivity(result.data) : null;
      if (!activity) {
        return;
      }

      const [likeKey] = likeKeysOf(
        resource.name,
        await addressOf(resource.name)
      );
      activity.likes.forEach((postId) => addTo(likeKeys, postId, likeKey));
      activity.tips.forEach((tip) => tips.push({ ...tip, by: resource.name }));
    })
  );

  return { likeKeys, tips, isIncomplete };
};

/**
 * Adds the votes published as separate documents. The node states when each
 * of them was published, so a vote after the end of the poll does not count.
 */
export const addPollVotes = async (
  post: Post,
  resources: ForumResource[],
  read: ReadRecord,
  addressOf: AddressOf
): Promise<{ post: Post; isIncomplete: boolean }> => {
  const { poll } = post;
  if (!poll || resources.length === 0) {
    return { post, isIncomplete: false };
  }

  const endsAt = Math.min(
    ...[poll.closesAt, poll.closedAt].map(
      (time) => (time && Date.parse(time)) || Infinity
    )
  );
  const inTime = resources
    .filter((resource) => resource.publishedAt <= endsAt)
    .sort(newestFirst);
  let isIncomplete = false;
  const votes = await Promise.all(
    inTime.map(async (resource) => {
      const result = await read(resource);
      isIncomplete = isIncomplete || result.state === 'pending';
      const vote = result.state === 'ready' ? parsePollVote(result.data) : null;
      const optionIds = vote?.optionIds.filter((id) =>
        poll.options.some((option) => option.id === id)
      );
      return vote?.postId === post.id && optionIds?.length
        ? {
            voterId: (await addressOf(resource.name)) ?? resource.name,
            optionIds:
              poll.mode === 'single' ? optionIds.slice(0, 1) : optionIds,
            votedAt: new Date(resource.publishedAt).toISOString(),
          }
        : null;
    })
  );

  // One vote for each wallet, whatever number of names it has.
  const byVoter = new Map<string, PostPoll['votes'][number]>();
  [...votes, ...poll.votes].forEach((vote) => {
    if (vote && !byVoter.has(vote.voterId)) {
      byVoter.set(vote.voterId, vote);
    }
  });
  return {
    post: { ...post, poll: { ...poll, votes: [...byVoter.values()] } },
    isIncomplete,
  };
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
