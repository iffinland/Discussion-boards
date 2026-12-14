import type { Post, SubTopic, Topic } from '../../types';
import {
  applyThreadModeration,
  mergeModeration,
  parseModeration,
  type PollVotePayload,
  type ThreadActivityPayload,
  type ThreadModeration,
  type ThreadModerationPayload,
} from '../forum/forumActions';
import { generateForumEntityId } from '../forum/forumId';
import {
  assertIdentifierLength,
  ATTACHMENT_PREFIX,
  FORUM_SERVICE,
  IMAGE_PREFIX,
  LEGACY_POST_PREFIX,
  MODERATION_PREFIX,
  POST_PREFIX,
  SUBTOPIC_PREFIX,
  THREAD_INDEX_PREFIX,
  TOPIC_PREFIX,
  toActivityIdentifier,
  toModerationIdentifier,
  toPostIdentifier,
  toThreadPartition,
  toVoteIdentifier,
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
  addPollVotes,
  readActivity,
  readIndexLikes,
  type ClaimedTip,
  type Resolution,
  type ThreadActivity,
} from '../forum/forumResolver';
import {
  isModeratorRole,
  roleOfName,
  type RolesByName,
} from '../forum/forumRoles';
import { perfDebugTimeStart } from '../perf/perfDebug';
import {
  requestQortal,
  type QortalResourceToPublish,
} from '../qortal/qortalClient';
import { verifyPayments } from '../qortal/paymentService';
import { resolveNameWalletAddress } from '../qortal/walletService';
import {
  listExactResources,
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
  payload:
    | TopicPayload
    | SubTopicPayload
    | PostPayload
    | ThreadActivityPayload
    | PollVotePayload
    | ThreadModerationPayload;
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
};

const addressOf = async (name: string) => {
  try {
    return await resolveNameWalletAddress(name);
  } catch {
    return null;
  }
};

/** Tip checks need extra requests, so they may not hold up the posts. */
const TIP_CHECK_WAIT_MS = 4000;

/** Counts the claimed tips that are real payments to the author of the post. */
const countTips = async (posts: Post[], tips: ClaimedTip[]) => {
  const counts = new Map<string, number>();
  const counted = new Set<string>();
  const bySender = new Map<string, ClaimedTip[]>();
  tips.forEach((tip) =>
    bySender.set(tip.by, [...(bySender.get(tip.by) ?? []), tip])
  );

  const check = Promise.all(
    [...bySender].map(async ([name, claims]) => {
      const sender = await addressOf(name);
      if (!sender) {
        return;
      }
      const withRecipient = (
        await Promise.all(
          claims.map(async (claim) => {
            const post = posts.find((item) => item.id === claim.postId);
            const recipient = post && (await addressOf(post.authorUserId));
            return recipient ? [{ ...claim, recipient }] : [];
          })
        )
      ).flat();
      const verified = await verifyPayments(sender, withRecipient);
      withRecipient.forEach(({ postId, signature }) => {
        if (verified.has(signature) && !counted.has(signature)) {
          counted.add(signature);
          counts.set(postId, (counts.get(postId) ?? 0) + 1);
        }
      });
    })
  ).catch(() => undefined);

  await Promise.race([
    check,
    new Promise((resolve) => {
      setTimeout(resolve, TIP_CHECK_WAIT_MS);
    }),
  ]);
  return counts;
};

type ModerationEntry = {
  resource: ForumResource;
  payload: ThreadModerationPayload;
};

/** Reads the decisions of staff members; other publishers are not even read. */
const loadModeration = async (
  resources: ForumResource[],
  roles: RolesByName
) => {
  let isIncomplete = false;
  const entries = await mapWithConcurrency(
    resources.filter((resource) =>
      isModeratorRole(roleOfName(roles, resource.name))
    ),
    async (resource): Promise<ModerationEntry[]> => {
      const result = await readForumRecord(resource);
      isIncomplete = isIncomplete || result.state === 'pending';
      const payload =
        result.state === 'ready' ? parseModeration(result.data) : null;
      return payload ? [{ resource, payload }] : [];
    }
  );
  return { entries: entries.flat(), isIncomplete };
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
  activity: Map<string, ThreadActivity>,
  moderationOf: (subTopicId: string) => ThreadModeration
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
    const item = hinted
      ? applyThreadModeration(hinted, moderationOf(id).thread)
      : result.item;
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
    const [topicResources, subTopicResources, postResources, moderation] =
      await Promise.all([
        listForumResources(TOPIC_PREFIX),
        listForumResources(SUBTOPIC_PREFIX),
        listForumResources(POST_PREFIX),
        listForumResources(MODERATION_PREFIX).then((resources) =>
          loadModeration(resources, roles)
        ),
      ]);
    const moderationOf = (subTopicId: string) =>
      mergeModeration(
        moderation.entries.filter(
          (entry) =>
            entry.resource.identifier === toModerationIdentifier(subTopicId)
        ),
        roles
      );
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
              activity,
              moderationOf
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
          result: await resolveSubTopic(
            id,
            resources,
            roles,
            readForumRecord,
            moderationOf(id)
          ),
        })),
      ]);
      const needsHint = [...topics, ...subTopics].some(
        (entry) => entry.result.isIncomplete
      );
      const structure = buildStructure(
        topics,
        subTopics,
        needsHint ? await hintPromise : null,
        activity,
        moderationOf
      );
      structure.isIncomplete ||= moderation.isIncomplete;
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
    const [lists, oldLikes, activity, moderation] = await Promise.all([
      Promise.all([
        listForumResources(`${POST_PREFIX}${toThreadPartition(subTopicId)}-`),
        listForumResources(LEGACY_POST_PREFIX),
      ]),
      listExactResources(`${THREAD_INDEX_PREFIX}${subTopicId}`).then(
        (resources) => readIndexLikes(resources, readForumRecord, addressOf)
      ),
      listExactResources(toActivityIdentifier(subTopicId)).then((resources) =>
        readActivity(resources, readForumRecord, addressOf)
      ),
      listExactResources(toModerationIdentifier(subTopicId)).then((resources) =>
        loadModeration(resources, roles)
      ),
    ]);
    const decisions = mergeModeration(moderation.entries, roles);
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
          {
            likeKeys: [
              ...(oldLikes.likeKeys.get(postId) ?? []),
              ...(activity.likeKeys.get(postId) ?? []),
            ],
            moderation: decisions,
          }
        )),
      })
    );
    // The thread of an unread early post is unknown, so it is not counted here.
    const relevant = entries.filter((entry) =>
      entry.item ? entry.item.subTopicId === subTopicId : !entry.isLegacyOnly
    );

    const posts = relevant.flatMap((entry) => (entry.item ? [entry.item] : []));
    const [withVotes, tipCounts] = await Promise.all([
      Promise.all(
        posts.map(async (post) =>
          post.poll
            ? addPollVotes(
                post,
                await listExactResources(toVoteIdentifier(post.id)),
                readForumRecord,
                addressOf
              )
            : { post, isIncomplete: false }
        )
      ),
      countTips(posts, activity.tips),
    ]);

    return {
      posts: withVotes.map(({ post }) => ({
        ...post,
        tips: post.tips + (tipCounts.get(post.id) ?? 0),
      })),
      pendingCount: relevant.filter((entry) => entry.isPending).length,
      isIncomplete:
        activity.isIncomplete ||
        moderation.isIncomplete ||
        [...entries, ...withVotes].some((entry) => entry.isIncomplete),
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

  buildActivityPublication(
    subTopicId: string,
    activity: ThreadActivityPayload,
    ownerName: string
  ): ForumPublication {
    return toPublication(
      ownerName,
      toActivityIdentifier(subTopicId),
      { ...activity, updatedAt: Date.now() },
      {
        title: 'Forum likes and tips',
        description: 'Likes and tips given by one person in one thread',
        tags: ['forum', 'activity', 'qforum'],
      }
    );
  },

  buildVotePublication(
    postId: string,
    optionIds: string[],
    ownerName: string
  ): ForumPublication {
    return toPublication(
      ownerName,
      toVoteIdentifier(postId),
      {
        version: 1,
        type: 'poll-vote',
        updatedAt: Date.now(),
        postId,
        optionIds,
      },
      {
        title: 'Forum poll vote',
        description: 'Vote of one person in one forum poll',
        tags: ['forum', 'vote', 'qforum'],
      }
    );
  },

  buildModerationPublication(
    subTopicId: string,
    moderation: ThreadModerationPayload,
    ownerName: string
  ): ForumPublication {
    return toPublication(
      ownerName,
      toModerationIdentifier(subTopicId),
      { ...moderation, updatedAt: Date.now() },
      {
        title: 'Forum moderation',
        description: 'Decisions of one staff member in one thread',
        tags: ['forum', 'moderation', 'qforum'],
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
