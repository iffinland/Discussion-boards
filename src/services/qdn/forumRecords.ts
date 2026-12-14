import { FORUM_SERVICE } from '../forum/forumIdentifiers';
import { isObject } from '../forum/forumPayloads';
import { requestQortal } from '../qortal/qortalClient';

/** One published version of a forum document, as listed by the node. */
export type ForumResource = {
  name: string;
  identifier: string;
  createdAt: number;
  publishedAt: number;
  version: string;
  localData?: unknown;
};

export type ForumRecordResult =
  | { state: 'ready'; data: unknown }
  /** Published, but this node does not have the data yet. */
  | { state: 'pending' }
  /** Blocked, unsupported or damaged: waiting will not help. */
  | { state: 'unavailable' };

type LocalPublication = {
  name: string;
  identifier: string;
  payload: unknown;
  publishedAt: number;
};

const SEARCH_PAGE_SIZE = 500;
const SEARCH_MAX_PAGES = 40;
const FETCH_TIMEOUT_MS = 30_000;
/**
 * A node can hold a request for missing data for a long time. After this wait
 * the rest is shown, and the document is added once it has arrived.
 */
const READ_WAIT_MS = 4000;
// The bridge runs 30 requests at a time; some must stay free for other work.
const MAX_RUNNING_READS = 20;
const UNAVAILABLE_TTL_MS = 10 * 60 * 1000;
const LOCAL_PUBLICATION_TTL_MS = 24 * 60 * 60 * 1000;
const LOCAL_PUBLICATION_LIMIT = 200;
const LOCAL_PUBLICATION_STORAGE_KEY = 'forum-local-publications:v1';
const OBSOLETE_STORAGE_PREFIXES = [
  'forum-thread-index:',
  'forum-thread-posts:',
  'forum-post-reconciliation:',
  'forum-missing-qdn-resources',
  'forum-broken-thread-quarantine',
];
const PERMANENT_STATUSES = new Set([
  'BLOCKED',
  'UNSUPPORTED',
  'NOT_PUBLISHED',
  'BUILD_FAILED',
]);

// A published version never changes, so its content can be kept for the session.
const contentCache = new Map<string, unknown>();
const unavailableUntil = new Map<string, number>();
const inflight = new Map<string, Promise<ForumRecordResult>>();
const waitingReads: Array<() => void> = [];
let runningReads = 0;
let localPublications: LocalPublication[] | null = null;

const toKey = (resource: ForumResource) =>
  `${resource.name}\n${resource.identifier}\n${resource.version}`;

const parseJsonLike = (raw: unknown): unknown => {
  if (typeof raw !== 'string') {
    return raw;
  }

  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const bytes = Uint8Array.from(atob(trimmed), (char) => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  }
};

const readLocalPublications = (): LocalPublication[] => {
  if (!localPublications) {
    localPublications = [];
    try {
      const raw = window.localStorage.getItem(LOCAL_PUBLICATION_STORAGE_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      if (Array.isArray(parsed)) {
        localPublications = parsed.filter(
          (entry): entry is LocalPublication =>
            isObject(entry) &&
            typeof entry.name === 'string' &&
            typeof entry.identifier === 'string' &&
            typeof entry.publishedAt === 'number'
        );
      }
    } catch {
      // Storage is optional; publications stay in memory.
    }
  }

  const oldest = Date.now() - LOCAL_PUBLICATION_TTL_MS;
  localPublications = localPublications.filter(
    (entry) => entry.publishedAt > oldest
  );
  return localPublications;
};

const writeLocalPublications = (entries: LocalPublication[]) => {
  localPublications = entries.slice(0, LOCAL_PUBLICATION_LIMIT);
  try {
    window.localStorage.setItem(
      LOCAL_PUBLICATION_STORAGE_KEY,
      JSON.stringify(localPublications)
    );
  } catch {
    // Storage is optional; publications stay in memory.
  }
};

const isSameResource = (
  a: { name: string; identifier: string },
  b: { name: string; identifier: string }
) =>
  a.identifier === b.identifier &&
  a.name.toLowerCase() === b.name.toLowerCase();

/**
 * Keeps a successful publication visible until the node lists it, which takes
 * until the transaction is confirmed.
 */
export const rememberPublication = (entry: LocalPublication) => {
  writeLocalPublications([
    entry,
    ...readLocalPublications().filter((item) => !isSameResource(item, entry)),
  ]);
};

const withLocalPublications = (
  resources: ForumResource[],
  matches: (identifier: string) => boolean
) => {
  const next = [...resources];
  const confirmed: LocalPublication[] = [];

  readLocalPublications()
    .filter((entry) => matches(entry.identifier))
    .forEach((entry) => {
      const index = next.findIndex((item) => isSameResource(item, entry));
      if (index >= 0 && next[index].publishedAt >= entry.publishedAt) {
        confirmed.push(entry);
        return;
      }

      const local: ForumResource = {
        name: entry.name,
        identifier: entry.identifier,
        createdAt: index >= 0 ? next[index].createdAt : entry.publishedAt,
        publishedAt: entry.publishedAt,
        version: `local-${entry.publishedAt}`,
        localData: entry.payload,
      };
      if (index >= 0) {
        next[index] = local;
      } else {
        next.push(local);
      }
    });

  if (confirmed.length > 0) {
    writeLocalPublications(
      readLocalPublications().filter((entry) => !confirmed.includes(entry))
    );
  }

  return next;
};

const toForumResource = (value: unknown): ForumResource | null => {
  if (
    !isObject(value) ||
    typeof value.name !== 'string' ||
    typeof value.identifier !== 'string'
  ) {
    return null;
  }

  const createdAt = typeof value.created === 'number' ? value.created : 0;
  const publishedAt =
    typeof value.updated === 'number' ? value.updated : createdAt;
  return {
    name: value.name,
    identifier: value.identifier,
    createdAt,
    publishedAt,
    version:
      typeof value.latestSignature === 'string'
        ? value.latestSignature
        : String(publishedAt),
  };
};

/** Lists every published document whose identifier starts with the prefix. */
export const listForumResources = async (
  prefix: string
): Promise<ForumResource[]> => {
  const found = new Map<string, ForumResource>();

  for (let page = 0; page < SEARCH_MAX_PAGES; page += 1) {
    const raw = await requestQortal<unknown>({
      action: 'SEARCH_QDN_RESOURCES',
      service: FORUM_SERVICE,
      identifier: prefix,
      prefix: true,
      mode: 'ALL',
      excludeBlocked: true,
      reverse: true,
      limit: SEARCH_PAGE_SIZE,
      offset: page * SEARCH_PAGE_SIZE,
    });
    if (!Array.isArray(raw)) {
      throw new Error('The node returned an invalid list of forum documents.');
    }

    raw.forEach((entry) => {
      const resource = toForumResource(entry);
      if (resource?.identifier.startsWith(prefix)) {
        found.set(`${resource.name}\n${resource.identifier}`, resource);
      }
    });

    if (raw.length < SEARCH_PAGE_SIZE) {
      break;
    }
  }

  return withLocalPublications([...found.values()], (identifier) =>
    identifier.startsWith(prefix)
  );
};

const fetchContent = (resource: ForumResource) =>
  requestQortal<unknown>(
    {
      action: 'FETCH_QDN_RESOURCE',
      service: FORUM_SERVICE,
      name: resource.name,
      identifier: resource.identifier,
    },
    { attempts: 1, timeoutMs: FETCH_TIMEOUT_MS }
  );

const readStatus = async (resource: ForumResource) => {
  try {
    const response = await requestQortal<unknown>(
      {
        action: 'GET_QDN_RESOURCE_STATUS',
        service: FORUM_SERVICE,
        name: resource.name,
        identifier: resource.identifier,
        build: true,
      },
      { attempts: 1, timeoutMs: FETCH_TIMEOUT_MS }
    );
    const status = isObject(response) ? response.status : response;
    return typeof status === 'string' ? status.toUpperCase() : '';
  } catch {
    return '';
  }
};

const loadRecord = async (
  resource: ForumResource,
  key: string
): Promise<ForumRecordResult> => {
  const accept = (raw: unknown): ForumRecordResult => {
    try {
      const data = parseJsonLike(raw);
      contentCache.set(key, data);
      return { state: 'ready', data };
    } catch {
      unavailableUntil.set(key, Date.now() + UNAVAILABLE_TTL_MS);
      return { state: 'unavailable' };
    }
  };

  try {
    return accept(await fetchContent(resource));
  } catch {
    // Asking for the status also makes the node start the download.
    const status = await readStatus(resource);
    if (PERMANENT_STATUSES.has(status)) {
      unavailableUntil.set(key, Date.now() + UNAVAILABLE_TTL_MS);
      return { state: 'unavailable' };
    }
    if (status === 'READY') {
      try {
        return accept(await fetchContent(resource));
      } catch {
        unavailableUntil.set(key, Date.now() + UNAVAILABLE_TTL_MS);
        return { state: 'unavailable' };
      }
    }
    return { state: 'pending' };
  }
};

const runInTurn = async <T>(task: () => Promise<T>): Promise<T> => {
  if (runningReads >= MAX_RUNNING_READS) {
    await new Promise<void>((resolve) => {
      waitingReads.push(resolve);
    });
  }

  runningReads += 1;
  try {
    return await task();
  } finally {
    runningReads -= 1;
    waitingReads.shift()?.();
  }
};

const waitBriefly = (
  request: Promise<ForumRecordResult>
): Promise<ForumRecordResult> => {
  let timeoutId: ReturnType<typeof setTimeout>;
  const limit = new Promise<ForumRecordResult>((resolve) => {
    timeoutId = setTimeout(resolve, READ_WAIT_MS, { state: 'pending' });
  });
  return Promise.race([request, limit]).finally(() => {
    clearTimeout(timeoutId);
  });
};

export const readForumRecord = async (
  resource: ForumResource
): Promise<ForumRecordResult> => {
  if (resource.localData !== undefined) {
    return { state: 'ready', data: resource.localData };
  }

  const key = toKey(resource);
  if (contentCache.has(key)) {
    return { state: 'ready', data: contentCache.get(key) };
  }
  if ((unavailableUntil.get(key) ?? 0) > Date.now()) {
    return { state: 'unavailable' };
  }

  const running = inflight.get(key);
  if (running) {
    return waitBriefly(running);
  }

  const request = runInTurn(() => loadRecord(resource, key)).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, request);
  return waitBriefly(request);
};

/** All published versions of one document, at most one for each name. */
export const listExactResources = async (identifier: string) =>
  (await listForumResources(identifier)).filter(
    (resource) => resource.identifier === identifier
  );

/**
 * Reads the person's own document before it is changed. Writing without its
 * current content would remove everything the person has published there.
 */
export const readOwnDocument = async (
  name: string,
  identifier: string
): Promise<unknown> => {
  const own = (await listExactResources(identifier)).find(
    (resource) => resource.name.toLowerCase() === name.trim().toLowerCase()
  );
  if (!own) {
    return null;
  }

  const result = await readForumRecord(own);
  if (result.state !== 'ready') {
    throw new Error(
      'Your earlier actions in this thread are still being downloaded to this node. Try again in a moment.'
    );
  }
  return result.data;
};

/** Removes copies written by versions before 1.2.0, which were not verified. */
export const removeObsoleteStorage = () => {
  try {
    Object.keys(window.localStorage)
      .filter((key) =>
        OBSOLETE_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix))
      )
      .forEach((key) => window.localStorage.removeItem(key));
  } catch {
    // Storage is optional.
  }
};
