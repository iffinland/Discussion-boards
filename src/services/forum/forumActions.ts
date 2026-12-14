import type { SubTopic } from '../../types';
import type { ForumResource } from '../qdn/forumRecords';
import { isObject } from './forumPayloads';
import {
  isAdminRole,
  isModeratorRole,
  roleOfName,
  type RolesByName,
} from './forumRoles';

/*
 * Since 1.3.0 nobody publishes a copy of someone else's post. Everyone writes
 * only their own actions:
 *
 * - thread activity: one person's likes and tips in one thread;
 * - poll vote: one person's answer to one poll;
 * - thread moderation: one staff member's decisions in one thread.
 */

/**
 * Before 1.3.0 likes, votes, tips and moderation were copies of the post. Such
 * copies count only up to this date, so old writes cannot be added for ever.
 */
export const LEGACY_COPIES_UNTIL = Date.UTC(2027, 1, 1);

const MAX_ENTRIES = 5000;
const MAX_REASON_LENGTH = 500;

export type TipReference = { postId: string; signature: string };

export type ThreadActivityPayload = {
  version: 1;
  type: 'thread-activity';
  updatedAt: number;
  likes: string[];
  tips: TipReference[];
};

export type PollVotePayload = {
  version: 1;
  type: 'poll-vote';
  updatedAt: number;
  postId: string;
  optionIds: string[];
};

export type Decision = { value: boolean; at: number; reason: string | null };

const THREAD_FIELDS = ['locked', 'solved', 'hidden', 'pinned'] as const;
const POST_FIELDS = ['removed', 'pinned', 'pollClosed'] as const;
export type ThreadField = (typeof THREAD_FIELDS)[number];
export type PostField = (typeof POST_FIELDS)[number];
type Decisions<TField extends string> = Partial<Record<TField, Decision>>;

export type ThreadModerationPayload = {
  version: 1;
  type: 'thread-moderation';
  updatedAt: number;
  thread: Decisions<ThreadField>;
  posts: Record<string, Decisions<PostField>>;
};

const toStrings = (value: unknown) =>
  Array.isArray(value)
    ? [
        ...new Set(
          value
            .slice(0, MAX_ENTRIES)
            .filter(
              (item): item is string => typeof item === 'string' && item !== ''
            )
        ),
      ]
    : [];

const toTime = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

export const emptyActivity = (): ThreadActivityPayload => ({
  version: 1,
  type: 'thread-activity',
  updatedAt: 0,
  likes: [],
  tips: [],
});

export const parseActivity = (raw: unknown): ThreadActivityPayload | null => {
  if (!isObject(raw) || raw.type !== 'thread-activity') {
    return null;
  }

  const tips = Array.isArray(raw.tips) ? raw.tips : [];
  return {
    version: 1,
    type: 'thread-activity',
    updatedAt: toTime(raw.updatedAt),
    likes: toStrings(raw.likes),
    tips: tips
      .slice(0, MAX_ENTRIES)
      .filter(isObject)
      .flatMap(({ postId, signature }) =>
        typeof postId === 'string' && typeof signature === 'string' && signature
          ? [{ postId, signature }]
          : []
      ),
  };
};

export const parsePollVote = (raw: unknown): PollVotePayload | null => {
  if (
    !isObject(raw) ||
    raw.type !== 'poll-vote' ||
    typeof raw.postId !== 'string'
  ) {
    return null;
  }
  return {
    version: 1,
    type: 'poll-vote',
    updatedAt: toTime(raw.updatedAt),
    postId: raw.postId,
    optionIds: toStrings(raw.optionIds),
  };
};

export const emptyModeration = (): ThreadModerationPayload => ({
  version: 1,
  type: 'thread-moderation',
  updatedAt: 0,
  thread: {},
  posts: {},
});

const parseDecisions = <TField extends string>(
  raw: unknown,
  fields: readonly TField[]
): Decisions<TField> => {
  const decisions: Decisions<TField> = {};
  if (isObject(raw)) {
    fields.forEach((field) => {
      const entry = raw[field];
      if (isObject(entry) && typeof entry.value === 'boolean') {
        decisions[field] = {
          value: entry.value,
          at: toTime(entry.at),
          reason:
            typeof entry.reason === 'string' && entry.reason.trim()
              ? entry.reason.trim().slice(0, MAX_REASON_LENGTH)
              : null,
        };
      }
    });
  }
  return decisions;
};

export const parseModeration = (
  raw: unknown
): ThreadModerationPayload | null => {
  if (!isObject(raw) || raw.type !== 'thread-moderation') {
    return null;
  }
  return {
    version: 1,
    type: 'thread-moderation',
    updatedAt: toTime(raw.updatedAt),
    thread: parseDecisions(raw.thread, THREAD_FIELDS),
    posts: isObject(raw.posts)
      ? Object.fromEntries(
          Object.entries(raw.posts)
            .slice(0, MAX_ENTRIES)
            .map(([postId, entry]) => [
              postId,
              parseDecisions(entry, POST_FIELDS),
            ])
        )
      : {},
  };
};

/** A decision that counts, with the person who made it. */
export type EffectiveDecision = Decision & { by: string };

export type ThreadModeration = {
  thread: Partial<Record<ThreadField, EffectiveDecision>>;
  posts: Map<string, Partial<Record<PostField, EffectiveDecision>>>;
};

export const NO_MODERATION: ThreadModeration = { thread: {}, posts: new Map() };

/** What moderators may decide. Everything else needs an admin. */
const MODERATOR_THREAD_FIELDS: ThreadField[] = ['locked', 'solved'];
const MODERATOR_POST_FIELDS: PostField[] = ['pinned', 'pollClosed'];

/**
 * Joins the decisions of all staff members. For each setting the newest one
 * counts. Its time cannot be later than the publication that contains it.
 */
export const mergeModeration = (
  entries: Array<{ resource: ForumResource; payload: ThreadModerationPayload }>,
  roles: RolesByName
): ThreadModeration => {
  const merged: ThreadModeration = { thread: {}, posts: new Map() };

  const apply = <TField extends ThreadField | PostField>(
    target: Partial<Record<TField, EffectiveDecision>>,
    decisions: Decisions<TField>,
    resource: ForumResource,
    isAllowed: (field: TField) => boolean
  ) => {
    (Object.keys(decisions) as TField[]).filter(isAllowed).forEach((field) => {
      const decision = decisions[field];
      if (!decision) {
        return;
      }
      const at = Math.min(decision.at, resource.publishedAt);
      const current = target[field];
      if (
        !current ||
        at > current.at ||
        (at === current.at && resource.name < current.by)
      ) {
        target[field] = { ...decision, at, by: resource.name };
      }
    });
  };

  entries.forEach(({ resource, payload }) => {
    const role = roleOfName(roles, resource.name);
    if (!isModeratorRole(role)) {
      return;
    }
    const isAdmin = isAdminRole(role);

    apply<ThreadField>(
      merged.thread,
      payload.thread,
      resource,
      (field) => isAdmin || MODERATOR_THREAD_FIELDS.includes(field)
    );
    Object.entries(payload.posts).forEach(([postId, decisions]) => {
      const target = merged.posts.get(postId) ?? {};
      apply<PostField>(
        target,
        decisions,
        resource,
        (field) => isAdmin || MODERATOR_POST_FIELDS.includes(field)
      );
      merged.posts.set(postId, target);
    });
  });

  return merged;
};

const ACTION_LABELS: Record<ThreadField, [on: string, off: string]> = {
  locked: ['lock', 'unlock'],
  solved: ['mark-solved', 'clear-solved'],
  hidden: ['hide', 'show'],
  pinned: ['pin', 'unpin'],
};

const toIsoTime = (time: number) => new Date(time).toISOString();

/** Decisions replace what an older copy of the sub-topic says. */
export const applyThreadModeration = (
  subTopic: SubTopic,
  { locked, solved, hidden, pinned }: ThreadModeration['thread']
): SubTopic => {
  const next = { ...subTopic };
  if (locked) {
    next.status = locked.value ? 'locked' : 'open';
  }
  if (hidden) {
    next.visibility = hidden.value ? 'hidden' : 'visible';
  }
  if (solved) {
    next.isSolved = solved.value;
    next.solvedAt = solved.value ? toIsoTime(solved.at) : null;
    next.solvedByUserId = solved.value ? solved.by : null;
  }
  if (pinned) {
    next.isPinned = pinned.value;
    next.pinnedAt = pinned.value ? toIsoTime(pinned.at) : null;
  }

  const newest = Object.entries({ locked, solved, hidden, pinned })
    .flatMap(([field, decision]) =>
      decision ? [{ field: field as ThreadField, decision }] : []
    )
    .sort((a, b) => b.decision.at - a.decision.at)[0];
  return newest
    ? {
        ...next,
        lastModerationAction:
          ACTION_LABELS[newest.field][newest.decision.value ? 0 : 1],
        lastModerationReason: newest.decision.reason,
        lastModeratedByUserId: newest.decision.by,
        lastModeratedAt: toIsoTime(newest.decision.at),
      }
    : next;
};
