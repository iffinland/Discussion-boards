import type { Post, SubTopic, Topic } from '../../types';
import { generateForumEntityId } from '../forum/forumId';
import {
  assertIdentifierLength,
  ATTACHMENT_PREFIX,
  FORUM_SERVICE,
  IMAGE_PREFIX,
  LEGACY_POST_PREFIX,
  POST_PREFIX,
  SUBTOPIC_PREFIX,
  THREAD_INDEX_PREFIX,
  TOPIC_PREFIX,
  toPostIdentifier,
  toThreadPartition,
} from '../forum/forumIdentifiers';
import type {
  PostPayload,
  SubTopicPayload,
  TopicPayload,
} from '../forum/forumPayloads';
import {
  groupPostResources,
  groupSubTopicResources,
  groupTopicResources,
  resolvePost,
  resolveSubTopic,
  resolveTopic,
  summarizeActivity,
  findCreator,
  readIndexLikes,
  type Resolution,
  type ThreadActivity,
} from '../forum/forumResolver';
import type { RolesByName } from '../forum/forumRoles';
import { perfDebugTimeStart } from '../perf/perfDebug';
import {
  requestQortal,
  type QortalResourceToPublish,
} from '../qortal/qortalClient';
import { resolveNameWalletAddress } from '../qortal/walletService';
import {
  listForumResources,
  readForumRecord,
  type ForumResource,
} from './forumRecords';
import {
  forumSearchIndexService,
  type TopicDirectoryHint,
} from './forumSearchIndexService';
import { encodeBase64Json } from './publishEncoding';
import { ensureQdnResourceReady, mapWithConcurrency } from './qdnReadiness';

const FORUM_IMAGE_SERVICE =
  import.meta.env.VITE_QORTAL_QDN_IMAGE_SERVICE ?? 'IMAGE';
const imageUrlCache = new Map<string, string>();

export type ForumPostImageReference = {
  service: string;
  name: string;
  identifier: string;
  filename: string;
};

export type ForumPostAttachmentReference = {
  service: string;
  name: string;
  identifier: string;
  filename: string;
  mimeType: string;
  size: number;
};

/** A document that is ready to be published, with its readable content. */
export type ForumPublication = {
  resource: QortalResourceToPublish;
  payload: TopicPayload | SubTopicPayload | PostPayload;
};

export type ForumStructure = {
  topics: Topic[];
  subTopics: SubTopic[];
  postCounts: Record<string, number>;
  /** Number of published topics and sub-topics without readable data. */
  pendingCount: number;
  isIncomplete: boolean;
  /** Items whose newest version may not have been read yet. */
  incompleteIds: string[];
};

export type ForumThread = {
  posts: Post[];
  pendingCount: number;
  isIncomplete: boolean;
  /** Everything needed to write a complete thread index has been read. */
  canPublishIndex: boolean;
};

const INDEX_LIKES_TIMEOUT_MS = 4000;

/** Older likes are an extra, so they may not hold up the posts for long. */
const loadIndexLikes = async (
  subTopicId: string
): Promise<Awaited<ReturnType<typeof readIndexLikes>>> => {
  const load = async () => {
    const identifier = `${THREAD_INDEX_PREFIX}${subTopicId}`;
    const resources = (await listForumResources(identifier)).filter(
      (resource) => resource.identifier === identifier
    );
    return readIndexLikes(resources, readForumRecord, addressOf);
  };
  const unread = { likeKeys: new Map<string, string[]>(), isIncomplete: true };
  return Promise.race([
    load().catch(() => unread),
    new Promise<typeof unread>((resolve) => {
      setTimeout(resolve, INDEX_LIKES_TIMEOUT_MS, unread);
    }),
  ]);
};

const addressOf = async (name: string) => {
  try {
    return await resolveNameWalletAddress(name);
  } catch {
    return null;
  }
};

const toPublication = (
  ownerName: string,
  identifier: string,
  payload: ForumPublication['payload'],
  metadata: { title: string; description: string; tags: string[] }
): ForumPublication => {
  assertIdentifierLength(identifier);
  return {
    payload,
    resource: {
      service: FORUM_SERVICE,
      name: ownerName,
      identifier,
      ...metadata,
      data64: encodeBase64Json(payload),
    },
  };
};

const withActivity = (
  subTopic: SubTopic,
  activity: ThreadActivity | undefined
): SubTopic => {
  // Early posts are not listed by thread, so the stored time is kept as well.
  const storedMs = Date.parse(subTopic.lastPostAt) || 0;
  const createdMs = Date.parse(subTopic.createdAt) || 0;
  if (activity && activity.lastPostAt >= storedMs) {
    return {
      ...subTopic,
      lastPostAt: new Date(activity.lastPostAt).toISOString(),
      lastPostAuthorUserId: activity.lastPostAuthorUserId,
    };
  }
  return storedMs >= createdMs
    ? subTopic
    : { ...subTopic, lastPostAt: subTopic.createdAt };
};

type StructureEntry<T> = {
  id: string;
  resources: ForumResource[];
  result: Resolution<T>;
};

/** The preview supplies texts; author and time still come from the node. */
const withCreator = <T extends { createdAt: string }>(
  item: T | undefined,
  field: keyof T,
  { id, resources }: StructureEntry<T>
): T | null => {
  const creator = findCreator(id, resources);
  return item && creator
    ? {
        ...item,
        [field]: creator.name,
        createdAt: new Date(creator.createdAt).toISOString(),
      }
    : null;
};

const buildStructure = (
  topicEntries: StructureEntry<Topic>[],
  subTopicEntries: StructureEntry<SubTopic>[],
  hint: TopicDirectoryHint | null,
  activity: Map<string, ThreadActivity>
): ForumStructure => {
  const topics: Topic[] = [];
  const subTopics: SubTopic[] = [];
  let pendingCount = 0;

  topicEntries.forEach((entry) => {
    const { id, result } = entry;
    const hinted = result.isIncomplete
      ? withCreator(hint?.topics.get(id), 'createdByUserId', entry)
      : null;
    const item = hinted ?? result.item;
    if (item) {
      topics.push(item);
    } else if (result.isPending) {
      pendingCount += 1;
    }
  });
  const topicIds = new Set(topics.map((topic) => topic.id));
  subTopicEntries.forEach((entry) => {
    const { id, result } = entry;
    const hinted = result.isIncomplete
      ? withCreator(hint?.subTopics.get(id), 'authorUserId', entry)
      : null;
    const item = hinted ?? result.item;
    if (item && topicIds.has(item.topicId)) {
      subTopics.push(withActivity(item, activity.get(toThreadPartition(id))));
    } else if (!item && result.isPending) {
      pendingCount += 1;
    }
  });

  const incompleteIds = [...topicEntries, ...subTopicEntries]
    .filter((entry) => entry.result.isIncomplete)
    .map((entry) => entry.id);

  return {
    topics: topics.sort((a, b) => a.sortOrder - b.sortOrder),
    subTopics,
    postCounts: Object.fromEntries(
      subTopics.map((subTopic) => [
        subTopic.id,
        activity.get(toThreadPartition(subTopic.id))?.postCount ?? 0,
      ])
    ),
    pendingCount,
    isIncomplete: incompleteIds.length > 0,
    incompleteIds,
  };
};

const NOT_READ_YET: Resolution<never> = {
  item: null,
  isPending: true,
  isIncomplete: true,
};

export const forumQdnService = {
  /**
   * Loads topics and sub-topics from the published documents. `onPreview` gets
   * a first version from the admins' topic index while the documents are read.
   */
  async loadForumStructure(
    roles: RolesByName,
    onPreview?: (structure: ForumStructure) => void
  ): Promise<ForumStructure> {
    const endTiming = perfDebugTimeStart('forum-structure-load');
    const hintPromise = forumSearchIndexService
      .loadTopicDirectoryHint(roles)
      .catch(() => null);
    const [topicResources, subTopicResources, postResources] =
      await Promise.all([
        listForumResources(TOPIC_PREFIX),
        listForumResources(SUBTOPIC_PREFIX),
        listForumResources(POST_PREFIX),
      ]);
    const topicGroups = [...groupTopicResources(topicResources)];
    const subTopicGroups = [...groupSubTopicResources(subTopicResources)];
    const activity = summarizeActivity(postResources);

    let isFinished = false;
    if (onPreview) {
      void hintPromise.then((hint) => {
        if (hint && !isFinished) {
          onPreview(
            buildStructure(
              topicGroups.map(([id, resources]) => ({
                id,
                resources,
                result: NOT_READ_YET,
              })),
              subTopicGroups.map(([id, resources]) => ({
                id,
                resources,
                result: NOT_READ_YET,
              })),
              hint,
              activity
            )
          );
        }
      });
    }

    try {
      const [topics, subTopics] = await Promise.all([
        mapWithConcurrency(topicGroups, async ([id, resources]) => ({
          id,
          resources,
          result: await resolveTopic(id, resources, roles, readForumRecord),
        })),
        mapWithConcurrency(subTopicGroups, async ([id, resources]) => ({
          id,
          resources,
          result: await resolveSubTopic(id, resources, roles, readForumRecord),
        })),
      ]);
      const needsHint = [...topics, ...subTopics].some(
        (entry) => entry.result.isIncomplete
      );
      const structure = buildStructure(
        topics,
        subTopics,
        needsHint ? await hintPromise : null,
        activity
      );
      endTiming({
        topicCount: structure.topics.length,
        subTopicCount: structure.subTopics.length,
        pendingCount: structure.pendingCount,
      });
      return structure;
    } finally {
      isFinished = true;
    }
  },

  async loadThread(
    subTopicId: string,
    roles: RolesByName
  ): Promise<ForumThread> {
    const [indexLikes, ...lists] = await Promise.all([
      loadIndexLikes(subTopicId),
      listForumResources(`${POST_PREFIX}${toThreadPartition(subTopicId)}-`),
      listForumResources(LEGACY_POST_PREFIX),
    ]);
    const groups = [...groupPostResources(lists.flat(), subTopicId)];
    const entries = await mapWithConcurrency(
      groups,
      async ([postId, resources]) => ({
        isLegacyOnly: !resources.some((resource) =>
          resource.identifier.startsWith(toPostIdentifier(subTopicId, ''))
        ),
        ...(await resolvePost(
          postId,
          resources,
          roles,
          readForumRecord,
          addressOf,
          indexLikes.likeKeys.get(postId)
        )),
      })
    );
    // The thread of an unread early post is unknown, so it is not counted here.
    const relevant = entries.filter((entry) =>
      entry.item ? entry.item.subTopicId === subTopicId : !entry.isLegacyOnly
    );

    const isIncomplete = entries.some((entry) => entry.isIncomplete);
    return {
      posts: relevant.flatMap((entry) => (entry.item ? [entry.item] : [])),
      pendingCount: relevant.filter((entry) => entry.isPending).length,
      isIncomplete,
      canPublishIndex: !isIncomplete && !indexLikes.isIncomplete,
    };
  },

  buildTopicPublication(topic: Topic, ownerName: string): ForumPublication {
    return toPublication(
      ownerName,
      `${TOPIC_PREFIX}${topic.id}`,
      {
        version: 1,
        type: 'topic',
        status: 'active',
        updatedAt: Date.now(),
        topic,
      },
      {
        title: topic.title,
        description: topic.description,
        tags: ['forum', 'topic', 'qforum'],
      }
    );
  },

  buildSubTopicPublication(
    subTopic: SubTopic,
    ownerName: string
  ): ForumPublication {
    return toPublication(
      ownerName,
      `${SUBTOPIC_PREFIX}${subTopic.id}`,
      {
        version: 1,
        type: 'subtopic',
        status: 'active',
        updatedAt: Date.now(),
        subTopic,
      },
      {
        title: subTopic.title,
        description: subTopic.description,
        tags: ['forum', 'subtopic', 'qforum'],
      }
    );
  },

  buildPostPublication(
    post: Post,
    ownerName: string,
    status: PostPayload['status'] = 'active'
  ): ForumPublication {
    const isDeleted = status === 'deleted';
    return toPublication(
      ownerName,
      toPostIdentifier(post.subTopicId, post.id),
      { version: 1, type: 'post', status, updatedAt: Date.now(), post },
      {
        title: `${isDeleted ? 'Delete forum post' : 'Forum post'} ${post.id}`,
        description: isDeleted
          ? 'Qortal discussion board delete marker'
          : 'Qortal discussion board post',
        tags: ['forum', 'post', 'qforum', ...(isDeleted ? ['delete'] : [])],
      }
    );
  },

  async publishPostImage(
    file: File,
    ownerName: string
  ): Promise<ForumPostImageReference> {
    const imageId = generateForumEntityId('image', ownerName);
    const identifier = `${IMAGE_PREFIX}${imageId}`;
    assertIdentifierLength(identifier);

    await requestQortal<unknown>({
      action: 'PUBLISH_QDN_RESOURCE',
      service: FORUM_IMAGE_SERVICE,
      name: ownerName,
      identifier,
      filename: file.name,
      file,
    });

    return {
      service: FORUM_IMAGE_SERVICE,
      name: ownerName,
      identifier,
      filename: file.name,
    };
  },

  async publishPostAttachment(
    file: File,
    ownerName: string
  ): Promise<ForumPostAttachmentReference> {
    const attachmentId = generateForumEntityId('attachment', ownerName);
    const identifier = `${ATTACHMENT_PREFIX}${attachmentId}`;
    assertIdentifierLength(identifier);

    await requestQortal<unknown>({
      action: 'PUBLISH_QDN_RESOURCE',
      service: 'FILE',
      name: ownerName,
      identifier,
      filename: file.name,
      file,
    });

    return {
      service: 'FILE',
      name: ownerName,
      identifier,
      filename: file.name,
      mimeType: file.type || 'application/octet-stream',
      size: file.size,
    };
  },

  async getQdnResourceUrl(reference: {
    service: string;
    name: string;
    identifier: string;
    filename?: string;
  }): Promise<string> {
    const cacheKey = `${reference.service}:${reference.name}:${reference.identifier}:${reference.filename ?? ''}`;
    const cached = imageUrlCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      await ensureQdnResourceReady(
        reference.service,
        reference.name,
        reference.identifier
      );
    } catch {
      // Continue with direct URL fetch when readiness polling fails.
    }

    const resourceUrl = await requestQortal<string>({
      action: 'GET_QDN_RESOURCE_URL',
      service: reference.service,
      name: reference.name,
      identifier: reference.identifier,
      path: reference.filename?.trim() || undefined,
    });
    imageUrlCache.set(cacheKey, resourceUrl);
    return resourceUrl;
  },

  async getPostImageResourceUrl(reference: {
    service: string;
    name: string;
    identifier: string;
    filename?: string;
  }): Promise<string> {
    return this.getQdnResourceUrl(reference);
  },
};
