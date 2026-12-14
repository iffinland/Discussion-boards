import type { Post, PostAttachment, SubTopic, Topic } from '../../types';

export type EntityStatus = 'active' | 'deleted';

export type TopicPayload = {
  version: 1;
  type: 'topic';
  status: EntityStatus;
  updatedAt: number;
  topic: Topic;
};

export type SubTopicPayload = {
  version: 1;
  type: 'subtopic';
  status: EntityStatus;
  updatedAt: number;
  subTopic: SubTopic;
};

export type PostPayload = {
  version: 1;
  type: 'post';
  status: EntityStatus;
  updatedAt: number;
  post: Post;
};

export const isObject = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null;
};

const sanitizePostAttachments = (value: unknown): PostAttachment[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item) => isObject(item))
    .map((item) => ({
      id: typeof item.id === 'string' ? item.id : '',
      service: typeof item.service === 'string' ? item.service : 'FILE',
      name: typeof item.name === 'string' ? item.name : '',
      identifier: typeof item.identifier === 'string' ? item.identifier : '',
      filename: typeof item.filename === 'string' ? item.filename : '',
      mimeType:
        typeof item.mimeType === 'string'
          ? item.mimeType
          : 'application/octet-stream',
      size:
        typeof item.size === 'number' && Number.isFinite(item.size)
          ? item.size
          : 0,
    }))
    .filter((attachment) =>
      Boolean(
        attachment.id &&
          attachment.name &&
          attachment.identifier &&
          attachment.filename
      )
    );
};

const sanitizeAddressList = (value: unknown) => {
  if (!Array.isArray(value)) {
    return [];
  }

  const seen = new Set<string>();
  const next: string[] = [];

  value.forEach((entry) => {
    if (typeof entry !== 'string') {
      return;
    }

    const normalized = entry.trim();
    if (!normalized || seen.has(normalized)) {
      return;
    }

    seen.add(normalized);
    next.push(normalized);
  });

  return next;
};

const sanitizePostPoll = (value: unknown): Post['poll'] => {
  if (!isObject(value)) {
    return null;
  }

  const options = Array.isArray(value.options)
    ? value.options
        .filter((item) => isObject(item))
        .map((item) => ({
          id: typeof item.id === 'string' ? item.id : '',
          label: typeof item.label === 'string' ? item.label.trim() : '',
        }))
        .filter((option) => option.id && option.label)
        .slice(0, 6)
    : [];

  if (
    typeof value.id !== 'string' ||
    typeof value.question !== 'string' ||
    !value.question.trim() ||
    options.length < 2
  ) {
    return null;
  }

  const validOptionIds = new Set(options.map((option) => option.id));
  const votes = Array.isArray(value.votes)
    ? value.votes
        .filter((item) => isObject(item))
        .map((item) => ({
          voterId: typeof item.voterId === 'string' ? item.voterId : '',
          optionIds: sanitizeAddressList(item.optionIds).filter((optionId) =>
            validOptionIds.has(optionId)
          ),
          votedAt: typeof item.votedAt === 'string' ? item.votedAt : '',
        }))
        .filter(
          (vote) => vote.voterId && vote.optionIds.length > 0 && vote.votedAt
        )
    : [];

  return {
    id: value.id,
    question: value.question.trim(),
    description:
      typeof value.description === 'string' ? value.description.trim() : '',
    mode: value.mode === 'multiple' ? 'multiple' : 'single',
    options,
    votes,
    closesAt:
      typeof value.closesAt === 'string' && value.closesAt.trim()
        ? value.closesAt
        : null,
    closedAt:
      typeof value.closedAt === 'string' && value.closedAt.trim()
        ? value.closedAt
        : null,
    closedByUserId:
      typeof value.closedByUserId === 'string' && value.closedByUserId.trim()
        ? value.closedByUserId
        : null,
  };
};

const sanitizeTopic = (value: unknown): Topic | null => {
  if (!isObject(value)) {
    return null;
  }

  if (
    typeof value.id !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.description !== 'string' ||
    typeof value.createdByUserId !== 'string' ||
    typeof value.createdAt !== 'string'
  ) {
    return null;
  }

  return {
    id: value.id,
    title: value.title,
    description: value.description,
    createdByUserId: value.createdByUserId,
    createdAt: value.createdAt,
    sortOrder:
      typeof value.sortOrder === 'number' && Number.isFinite(value.sortOrder)
        ? value.sortOrder
        : new Date(value.createdAt).getTime(),
    status: value.status === 'locked' ? 'locked' : 'open',
    visibility: value.visibility === 'hidden' ? 'hidden' : 'visible',
    subTopicAccess:
      value.subTopicAccess === 'moderators' ||
      value.subTopicAccess === 'admins' ||
      value.subTopicAccess === 'custom'
        ? value.subTopicAccess
        : 'everyone',
    allowedAddresses: sanitizeAddressList(value.allowedAddresses),
  };
};

const sanitizeSubTopic = (value: unknown): SubTopic | null => {
  if (!isObject(value)) {
    return null;
  }

  if (
    typeof value.id !== 'string' ||
    typeof value.topicId !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.description !== 'string' ||
    typeof value.authorUserId !== 'string' ||
    typeof value.createdAt !== 'string' ||
    typeof value.lastPostAt !== 'string'
  ) {
    return null;
  }

  return {
    id: value.id,
    topicId: value.topicId,
    title: value.title,
    description: value.description,
    authorUserId: value.authorUserId,
    createdAt: value.createdAt,
    lastPostAt: value.lastPostAt,
    lastPostAuthorUserId:
      typeof value.lastPostAuthorUserId === 'string' &&
      value.lastPostAuthorUserId.trim()
        ? value.lastPostAuthorUserId
        : value.authorUserId,
    isPinned: value.isPinned === true,
    pinnedAt:
      typeof value.pinnedAt === 'string' && value.pinnedAt.trim()
        ? value.pinnedAt
        : null,
    isSolved: value.isSolved === true,
    solvedAt:
      typeof value.solvedAt === 'string' && value.solvedAt.trim()
        ? value.solvedAt
        : null,
    solvedByUserId:
      typeof value.solvedByUserId === 'string' && value.solvedByUserId.trim()
        ? value.solvedByUserId
        : null,
    isPoll: value.isPoll === true,
    access:
      value.access === 'moderators' ||
      value.access === 'admins' ||
      value.access === 'custom'
        ? value.access
        : 'everyone',
    allowedAddresses: sanitizeAddressList(value.allowedAddresses),
    status: value.status === 'locked' ? 'locked' : 'open',
    visibility: value.visibility === 'hidden' ? 'hidden' : 'visible',
    lastModerationAction:
      typeof value.lastModerationAction === 'string' &&
      value.lastModerationAction.trim()
        ? value.lastModerationAction
        : null,
    lastModerationReason:
      typeof value.lastModerationReason === 'string' &&
      value.lastModerationReason.trim()
        ? value.lastModerationReason
        : null,
    lastModeratedByUserId:
      typeof value.lastModeratedByUserId === 'string' &&
      value.lastModeratedByUserId.trim()
        ? value.lastModeratedByUserId
        : null,
    lastModeratedAt:
      typeof value.lastModeratedAt === 'string' && value.lastModeratedAt.trim()
        ? value.lastModeratedAt
        : null,
  };
};

const isPost = (value: unknown): value is Post => {
  if (!isObject(value)) {
    return false;
  }

  return (
    typeof value.id === 'string' &&
    typeof value.subTopicId === 'string' &&
    typeof value.authorUserId === 'string' &&
    (typeof value.parentPostId === 'string' ||
      value.parentPostId === null ||
      value.parentPostId === undefined) &&
    typeof value.content === 'string' &&
    (Array.isArray(value.attachments) || value.attachments === undefined) &&
    typeof value.createdAt === 'string' &&
    (typeof value.updatedAt === 'string' ||
      value.updatedAt === null ||
      value.updatedAt === undefined) &&
    (typeof value.editedAt === 'string' ||
      value.editedAt === null ||
      value.editedAt === undefined) &&
    (typeof value.isPinned === 'boolean' || value.isPinned === undefined) &&
    (typeof value.pinnedAt === 'string' ||
      value.pinnedAt === null ||
      value.pinnedAt === undefined) &&
    (typeof value.pinnedByUserId === 'string' ||
      value.pinnedByUserId === null ||
      value.pinnedByUserId === undefined) &&
    (typeof value.likes === 'number' || value.likes === undefined) &&
    (typeof value.tips === 'number' || value.tips === undefined) &&
    (Array.isArray(value.likedByAddresses) ||
      value.likedByAddresses === undefined)
  );
};

export const parseTopicPayload = (raw: unknown): TopicPayload | null => {
  if (!isObject(raw) || raw.type !== 'topic') {
    return null;
  }

  const topic = sanitizeTopic(raw.topic);
  if (!topic) {
    return null;
  }

  const status = raw.status === 'deleted' ? 'deleted' : 'active';
  return {
    version: 1,
    type: 'topic',
    status,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    topic,
  };
};

export const parseSubTopicPayload = (raw: unknown): SubTopicPayload | null => {
  if (!isObject(raw) || raw.type !== 'subtopic') {
    return null;
  }

  const subTopic = sanitizeSubTopic(raw.subTopic);
  if (!subTopic) {
    return null;
  }

  const status = raw.status === 'deleted' ? 'deleted' : 'active';
  return {
    version: 1,
    type: 'subtopic',
    status,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    subTopic,
  };
};

export const parsePostPayload = (raw: unknown): PostPayload | null => {
  if (!isObject(raw) || raw.type !== 'post' || !isPost(raw.post)) {
    return null;
  }

  const status = raw.status === 'deleted' ? 'deleted' : 'active';
  return {
    version: 1,
    type: 'post',
    status,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    post: {
      ...raw.post,
      // The earliest posts were published without this field.
      parentPostId: raw.post.parentPostId ?? null,
      attachments: sanitizePostAttachments(raw.post.attachments),
      poll: sanitizePostPoll(raw.post.poll),
      updatedAt:
        typeof raw.post.updatedAt === 'string'
          ? raw.post.updatedAt
          : (raw.post.editedAt ?? raw.post.createdAt),
      isPinned: raw.post.isPinned === true,
      pinnedAt:
        typeof raw.post.pinnedAt === 'string' ? raw.post.pinnedAt : null,
      pinnedByUserId:
        typeof raw.post.pinnedByUserId === 'string'
          ? raw.post.pinnedByUserId
          : null,
      likes:
        typeof raw.post.likes === 'number' && Number.isFinite(raw.post.likes)
          ? raw.post.likes
          : 0,
      tips:
        typeof raw.post.tips === 'number' && Number.isFinite(raw.post.tips)
          ? raw.post.tips
          : 0,
      likedByAddresses: sanitizeAddressList(raw.post.likedByAddresses),
    },
  };
};

/** The likes listed in a published thread index. */
export const parseThreadIndexLikes = (raw: unknown) => {
  if (!isObject(raw) || !isObject(raw.snapshot)) {
    return [];
  }

  const posts = Array.isArray(raw.snapshot.posts) ? raw.snapshot.posts : [];
  return posts.filter(isObject).flatMap((post) => {
    const likedBy = sanitizeAddressList(post.likedByAddresses);
    return typeof post.postId === 'string' && likedBy.length > 0
      ? [{ postId: post.postId, likedBy }]
      : [];
  });
};

/** Another app can withdraw a resource by overwriting it with this marker. */
export const isWithdrawnPayload = (raw: unknown) =>
  isObject(raw) &&
  raw.deleted === true &&
  isObject(raw.qassets) &&
  raw.qassets.tombstone === true;
