import type { Post, PostAttachment, SubTopic, Topic } from '../../types';
import {
  assertIdentifierLength,
  FORUM_SERVICE,
  THREAD_INDEX_PREFIX,
  TOPIC_DIRECTORY_IDENTIFIER,
} from '../forum/forumIdentifiers';
import { isObject } from '../forum/forumPayloads';
import { isAdminRole, roleOfName, type RolesByName } from '../forum/forumRoles';
import type { QortalResourceToPublish } from '../qortal/qortalClient';
import { listForumResources, readForumRecord } from './forumRecords';
import { encodeBase64Json } from './publishEncoding';

/*
 * Index documents repeat forum content in one file. Versions before 1.2.0 read
 * them, so they are still published. This version reads only the topic index,
 * only from admins, and only until the documents themselves have been read.
 */

type TopicDirectorySnapshot = {
  updatedAt: number;
  topics: Array<{
    topicId: string;
    title: string;
    description: string;
    sortOrder: number;
    status: Topic['status'];
    visibility: Topic['visibility'];
    subTopicAccess: Topic['subTopicAccess'];
    allowedAddresses: string[];
  }>;
  subTopics: Array<{
    subTopicId: string;
    topicId: string;
    title: string;
    description: string;
    isPinned: boolean;
    pinnedAt: string | null;
    isSolved: boolean;
    solvedAt: string | null;
    solvedByUserId: string | null;
    isPoll: boolean;
    access: SubTopic['access'];
    allowedAddresses: string[];
    status: SubTopic['status'];
    visibility: SubTopic['visibility'];
    authorUserId: string;
    lastPostAt: string;
    lastPostAuthorUserId: string;
    lastModerationAction?: string | null;
    lastModerationReason?: string | null;
    lastModeratedByUserId?: string | null;
    lastModeratedAt?: string | null;
  }>;
};

type ThreadSearchSnapshot = {
  subTopicId: string;
  updatedAt: number;
  posts: Array<{
    postId: string;
    authorUserId: string;
    parentPostId: string | null;
    content: string;
    attachments: PostAttachment[];
    poll?: Post['poll'];
    createdAt: string;
    updatedAt?: string | null;
    editedAt?: string | null;
    isPinned?: boolean;
    pinnedAt?: string | null;
    pinnedByUserId?: string | null;
    likes: number;
    tips: number;
    likedByAddresses: string[];
  }>;
};

type TopicDirectoryPayload = {
  version: 1;
  type: 'topic-directory-index';
  updatedAt: number;
  snapshot: TopicDirectorySnapshot;
};

type ThreadIndexPayload = {
  version: 1;
  type: 'thread-search-index';
  updatedAt: number;
  snapshot: ThreadSearchSnapshot;
};

export type TopicDirectoryHint = {
  topics: Map<string, Topic>;
  subTopics: Map<string, SubTopic>;
};

const parseTopicDirectoryPayload = (
  raw: unknown
): TopicDirectoryPayload | null => {
  if (
    !isObject(raw) ||
    raw.type !== 'topic-directory-index' ||
    !isObject(raw.snapshot)
  ) {
    return null;
  }

  const topics = Array.isArray(raw.snapshot.topics) ? raw.snapshot.topics : [];
  const subTopics = Array.isArray(raw.snapshot.subTopics)
    ? raw.snapshot.subTopics
    : [];

  return {
    version: 1,
    type: 'topic-directory-index',
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    snapshot: {
      updatedAt:
        typeof raw.snapshot.updatedAt === 'number' ? raw.snapshot.updatedAt : 0,
      topics: topics
        .filter((item) => isObject(item))
        .map((item) => ({
          topicId: typeof item.topicId === 'string' ? item.topicId : '',
          title: typeof item.title === 'string' ? item.title : '',
          description:
            typeof item.description === 'string' ? item.description : '',
          sortOrder:
            typeof item.sortOrder === 'number' &&
            Number.isFinite(item.sortOrder)
              ? item.sortOrder
              : Number.MAX_SAFE_INTEGER,
          status: (item.status === 'locked'
            ? 'locked'
            : 'open') as Topic['status'],
          visibility: (item.visibility === 'hidden'
            ? 'hidden'
            : 'visible') as Topic['visibility'],
          subTopicAccess: (item.subTopicAccess === 'moderators' ||
          item.subTopicAccess === 'admins' ||
          item.subTopicAccess === 'custom'
            ? item.subTopicAccess
            : 'everyone') as Topic['subTopicAccess'],
          allowedAddresses: Array.isArray(item.allowedAddresses)
            ? item.allowedAddresses.filter(
                (address): address is string =>
                  typeof address === 'string' && Boolean(address.trim())
              )
            : [],
        }))
        .filter((item) => item.topicId)
        .sort((a, b) => a.sortOrder - b.sortOrder),
      subTopics: subTopics
        .filter((item) => isObject(item))
        .map((item) => ({
          subTopicId:
            typeof item.subTopicId === 'string' ? item.subTopicId : '',
          topicId: typeof item.topicId === 'string' ? item.topicId : '',
          title: typeof item.title === 'string' ? item.title : '',
          description:
            typeof item.description === 'string' ? item.description : '',
          isPinned: item.isPinned === true,
          pinnedAt:
            typeof item.pinnedAt === 'string' && item.pinnedAt.trim()
              ? item.pinnedAt
              : null,
          isSolved: item.isSolved === true,
          solvedAt:
            typeof item.solvedAt === 'string' && item.solvedAt.trim()
              ? item.solvedAt
              : null,
          solvedByUserId:
            typeof item.solvedByUserId === 'string' &&
            item.solvedByUserId.trim()
              ? item.solvedByUserId
              : null,
          isPoll: item.isPoll === true,
          access: (item.access === 'moderators' ||
          item.access === 'admins' ||
          item.access === 'custom'
            ? item.access
            : 'everyone') as SubTopic['access'],
          allowedAddresses: Array.isArray(item.allowedAddresses)
            ? item.allowedAddresses.filter(
                (address): address is string =>
                  typeof address === 'string' && Boolean(address.trim())
              )
            : [],
          status: (item.status === 'locked'
            ? 'locked'
            : 'open') as SubTopic['status'],
          visibility: (item.visibility === 'hidden'
            ? 'hidden'
            : 'visible') as SubTopic['visibility'],
          authorUserId:
            typeof item.authorUserId === 'string' ? item.authorUserId : '',
          lastPostAt:
            typeof item.lastPostAt === 'string' ? item.lastPostAt : '',
          lastPostAuthorUserId:
            typeof item.lastPostAuthorUserId === 'string' &&
            item.lastPostAuthorUserId.trim()
              ? item.lastPostAuthorUserId
              : typeof item.authorUserId === 'string'
                ? item.authorUserId
                : '',
          lastModerationAction:
            typeof item.lastModerationAction === 'string' &&
            item.lastModerationAction.trim()
              ? item.lastModerationAction
              : null,
          lastModerationReason:
            typeof item.lastModerationReason === 'string' &&
            item.lastModerationReason.trim()
              ? item.lastModerationReason
              : null,
          lastModeratedByUserId:
            typeof item.lastModeratedByUserId === 'string' &&
            item.lastModeratedByUserId.trim()
              ? item.lastModeratedByUserId
              : null,
          lastModeratedAt:
            typeof item.lastModeratedAt === 'string' &&
            item.lastModeratedAt.trim()
              ? item.lastModeratedAt
              : null,
        }))
        .filter((item) => item.subTopicId && item.topicId),
    },
  };
};

const toPublishResource = (
  ownerName: string,
  identifier: string,
  payload: TopicDirectoryPayload | ThreadIndexPayload,
  title: string,
  description: string,
  tags: string[]
): QortalResourceToPublish => {
  assertIdentifierLength(identifier);

  return {
    service: FORUM_SERVICE,
    name: ownerName,
    identifier,
    title,
    description,
    tags,
    data64: encodeBase64Json(payload),
  };
};

const UNKNOWN_TIME = new Date(0).toISOString();

const toHint = (snapshot: TopicDirectorySnapshot): TopicDirectoryHint => ({
  topics: new Map(
    snapshot.topics.map(({ topicId, ...topic }) => [
      topicId,
      {
        ...topic,
        id: topicId,
        createdByUserId: '',
        createdAt: UNKNOWN_TIME,
      },
    ])
  ),
  subTopics: new Map(
    snapshot.subTopics.map(({ subTopicId, ...subTopic }) => [
      subTopicId,
      {
        ...subTopic,
        id: subTopicId,
        createdAt: subTopic.lastPostAt || UNKNOWN_TIME,
        lastPostAt: subTopic.lastPostAt || UNKNOWN_TIME,
      },
    ])
  ),
});

export const forumSearchIndexService = {
  async loadTopicDirectoryHint(
    roles: RolesByName
  ): Promise<TopicDirectoryHint | null> {
    const resources = (await listForumResources(TOPIC_DIRECTORY_IDENTIFIER))
      .filter(
        (resource) =>
          resource.identifier === TOPIC_DIRECTORY_IDENTIFIER &&
          isAdminRole(roleOfName(roles, resource.name))
      )
      .sort((a, b) => b.publishedAt - a.publishedAt);

    for (const resource of resources) {
      const result = await readForumRecord(resource);
      const payload =
        result.state === 'ready'
          ? parseTopicDirectoryPayload(result.data)
          : null;
      if (payload) {
        return toHint(payload.snapshot);
      }
    }
    return null;
  },

  buildTopicDirectoryIndexPublishResource(
    topics: Topic[],
    subTopics: SubTopic[],
    ownerName: string
  ) {
    const updatedAt = Date.now();
    const payload: TopicDirectoryPayload = {
      version: 1,
      type: 'topic-directory-index',
      updatedAt,
      snapshot: {
        updatedAt,
        topics: topics.map((topic) => ({
          topicId: topic.id,
          title: topic.title,
          description: topic.description,
          sortOrder: topic.sortOrder,
          status: topic.status,
          visibility: topic.visibility,
          subTopicAccess: topic.subTopicAccess,
          allowedAddresses: topic.allowedAddresses,
        })),
        subTopics: subTopics.map((subTopic) => ({
          subTopicId: subTopic.id,
          topicId: subTopic.topicId,
          title: subTopic.title,
          description: subTopic.description,
          isPinned: subTopic.isPinned,
          pinnedAt: subTopic.pinnedAt,
          isSolved: subTopic.isSolved,
          solvedAt: subTopic.solvedAt,
          solvedByUserId: subTopic.solvedByUserId,
          isPoll: subTopic.isPoll,
          access: subTopic.access,
          allowedAddresses: subTopic.allowedAddresses,
          status: subTopic.status,
          visibility: subTopic.visibility,
          authorUserId: subTopic.authorUserId,
          lastPostAt: subTopic.lastPostAt,
          lastPostAuthorUserId: subTopic.lastPostAuthorUserId,
          lastModerationAction: subTopic.lastModerationAction ?? null,
          lastModerationReason: subTopic.lastModerationReason ?? null,
          lastModeratedByUserId: subTopic.lastModeratedByUserId ?? null,
          lastModeratedAt: subTopic.lastModeratedAt ?? null,
        })),
      },
    };

    return toPublishResource(
      ownerName,
      TOPIC_DIRECTORY_IDENTIFIER,
      payload,
      'Forum topic directory index',
      'Persistent forum search index for topics and sub-topics',
      ['forum', 'search', 'index', 'qdb']
    );
  },

  buildThreadIndexPublishResource(
    subTopicId: string,
    posts: Post[],
    ownerName: string
  ) {
    const updatedAt = Date.now();
    const identifier = `${THREAD_INDEX_PREFIX}${subTopicId}`;
    const payload: ThreadIndexPayload = {
      version: 1,
      type: 'thread-search-index',
      updatedAt,
      snapshot: {
        subTopicId,
        updatedAt,
        posts: posts
          .filter((post) => post.subTopicId === subTopicId)
          .map((post) => ({
            postId: post.id,
            authorUserId: post.authorUserId,
            parentPostId: post.parentPostId,
            content: post.content,
            attachments: post.attachments,
            poll: post.poll ?? null,
            createdAt: post.createdAt,
            updatedAt: post.updatedAt ?? post.editedAt ?? post.createdAt,
            editedAt: post.editedAt ?? null,
            isPinned: post.isPinned === true,
            pinnedAt: post.pinnedAt ?? null,
            pinnedByUserId: post.pinnedByUserId ?? null,
            likes: post.likes,
            tips: post.tips,
            likedByAddresses: post.likedByAddresses,
          })),
      },
    };

    return toPublishResource(
      ownerName,
      identifier,
      payload,
      `Forum thread index ${subTopicId}`,
      'Persistent forum search index for a thread',
      ['forum', 'search', 'thread', 'index', 'qdb']
    );
  },
};
