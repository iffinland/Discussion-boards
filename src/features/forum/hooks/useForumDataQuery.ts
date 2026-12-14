import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createAvatarLink, useAuth } from 'qapp-core';

import { resolveRoleForAddress } from '../../../services/forum/forumRoles';
import {
  forumQdnService,
  type ForumStructure,
} from '../../../services/qdn/forumQdnService';
import { removeObsoleteStorage } from '../../../services/qdn/forumRecords';
import {
  createDefaultRoleRegistry,
  forumRolesService,
  type ForumAuthority,
} from '../../../services/qdn/forumRolesService';
import { isQortalRequestAvailable } from '../../../services/qortal/qortalClient';
import { getAccountNames } from '../../../services/qortal/walletService';
import type { Post, User } from '../../../types';

export type ForumLoadStatus =
  | 'initializing'
  | 'waiting-qortal'
  | 'loading-roles'
  | 'loading-qdn'
  | 'ready'
  | 'empty-confirmed'
  | 'error';

const GUEST_USER: User = {
  id: 'qortal-guest',
  username: 'qortal-guest',
  displayName: 'Guest',
  address: null,
  avatarUrl: null,
  role: 'Member',
  avatarColor: 'bg-slate-400',
  joinedAt: new Date(0).toISOString(),
};

const BRIDGE_PROBE_DELAY_MS = 250;
const BRIDGE_PROBES_BEFORE_NOTICE = 16;
const EMPTY_RECHECK_DELAY_MS = 2000;
/** While documents are still being downloaded, look again after these waits. */
const PENDING_RETRY_DELAYS_MS = [3000, 5000, 10_000, 20_000, 30_000];
const REFRESH_DELAYS_MS = [3000, 6000, 12_000, 30_000, 60_000, 120_000];

const EMPTY_STRUCTURE: ForumStructure = {
  topics: [],
  subTopics: [],
  postCounts: {},
  pendingCount: 0,
  isIncomplete: false,
  incompleteIds: [],
};

const UNKNOWN_AUTHORITY: ForumAuthority = {
  registry: createDefaultRoleRegistry(),
  rolesByName: {},
  isCurrent: false,
};

const sleep = (durationMs: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, durationMs);
  });

const toUniqueNames = (input: Array<string | null | undefined>) => {
  const byKey = new Map<string, string>();
  input.forEach((value) => {
    const name = value?.trim();
    if (name && !byKey.has(name.toLowerCase())) {
      byKey.set(name.toLowerCase(), name);
    }
  });
  return [...byKey.values()];
};

const hasContent = (structure: ForumStructure) =>
  structure.topics.length > 0 || structure.subTopics.length > 0;

const toErrorMessage = (error: unknown) =>
  error instanceof Error && error.message
    ? error.message
    : 'Failed to load forum data. This might be due to QDN sync delays or network issues.';

const useForumIdentity = () => {
  const { address, name, primaryName, authenticateUser } = useAuth();
  const authenticatedAddress = address?.trim() || null;
  const [accountNames, setAccountNames] = useState<{
    address: string;
    names: string[];
  } | null>(null);
  const [selectedName, setActiveAuthName] = useState<string | null>(null);

  useEffect(() => {
    if (!authenticatedAddress) {
      return;
    }

    let active = true;
    getAccountNames(authenticatedAddress)
      .then((names) => {
        if (active) {
          setAccountNames({ address: authenticatedAddress, names });
        }
      })
      .catch(() => {
        // The names reported by Hub are still available.
      });
    return () => {
      active = false;
    };
  }, [authenticatedAddress]);

  const availableAuthNames = useMemo(
    () =>
      toUniqueNames([
        primaryName,
        name,
        ...(accountNames?.address === authenticatedAddress
          ? accountNames.names
          : []),
      ]),
    [accountNames, authenticatedAddress, name, primaryName]
  );
  const activeAuthName =
    availableAuthNames.find((item) => item === selectedName) ??
    availableAuthNames[0] ??
    null;

  return {
    authenticatedAddress,
    availableAuthNames,
    activeAuthName,
    setActiveAuthName,
    authenticate: authenticateUser,
    hasAuthSignal: Boolean(authenticatedAddress || name || primaryName),
  };
};

export const useForumDataQuery = () => {
  const {
    authenticatedAddress,
    availableAuthNames,
    activeAuthName,
    setActiveAuthName,
    authenticate: authenticateUser,
    hasAuthSignal,
  } = useForumIdentity();
  const [structure, setStructure] = useState(EMPTY_STRUCTURE);
  const [authority, setAuthority] = useState(UNKNOWN_AUTHORITY);
  const [posts, setPosts] = useState<Post[]>([]);
  const [loadStatus, setLoadStatus] = useState<ForumLoadStatus>('initializing');
  const [loadingStage, setLoadingStage] = useState('Initializing...');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [isBridgeFound, setIsBridgeFound] = useState(isQortalRequestAvailable);
  // Loads can overlap; a result never replaces one that was started later.
  const lastStartedRef = useRef(0);
  const lastAppliedRef = useRef(0);
  const isBridgeReady = isBridgeFound || hasAuthSignal;

  useEffect(removeObsoleteStorage, []);

  useEffect(() => {
    if (isBridgeReady) {
      return;
    }

    setLoadStatus('waiting-qortal');
    setLoadingStage('Waiting for Qortal bridge...');
    let probes = 0;
    const intervalId = window.setInterval(() => {
      probes += 1;
      if (isQortalRequestAvailable()) {
        setIsBridgeFound(true);
      } else if (probes === BRIDGE_PROBES_BEFORE_NOTICE) {
        setLoadingStage('No Qortal environment detected.');
        setLoadStatus('empty-confirmed');
      }
    }, BRIDGE_PROBE_DELAY_MS);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [isBridgeReady, loadAttempt]);

  const applyStructure = useCallback((ticket: number, next: ForumStructure) => {
    if (ticket < lastAppliedRef.current) {
      return;
    }
    lastAppliedRef.current = ticket;
    setStructure(next);
  }, []);

  /** Reads the current state of the forum again and shows it. */
  const reloadStructure = useCallback(
    async (roles: ForumAuthority['rolesByName']) => {
      lastStartedRef.current += 1;
      const ticket = lastStartedRef.current;
      const next = await forumQdnService.loadForumStructure(roles);
      applyStructure(ticket, next);
      return next;
    },
    [applyStructure]
  );

  const reloadAuthority = useCallback(async () => {
    const next = await forumRolesService.loadAuthority();
    // Keep the object while nothing changed, so open threads are not reloaded.
    setAuthority((current) =>
      JSON.stringify(current) === JSON.stringify(next) ? current : next
    );
    return next;
  }, []);

  useEffect(() => {
    if (!isBridgeReady) {
      return;
    }

    let active = true;
    let refreshTimeout: ReturnType<typeof setTimeout> | null = null;

    const scheduleRefresh = (attempt: number) => {
      refreshTimeout = setTimeout(
        async () => {
          try {
            const nextAuthority = await reloadAuthority();
            if (!active) {
              return;
            }
            const next = await reloadStructure(nextAuthority.rolesByName);
            if (!active || (nextAuthority.isCurrent && !next.isIncomplete)) {
              return;
            }
          } catch {
            // Keep what is shown and try again later.
          }
          if (active) {
            scheduleRefresh(attempt + 1);
          }
        },
        REFRESH_DELAYS_MS[Math.min(attempt, REFRESH_DELAYS_MS.length - 1)]
      );
    };

    const load = async () => {
      let isPreviewShown = false;
      setLoadError(null);
      setLoadStatus('loading-roles');
      setLoadingStage('Loading forum roles...');

      try {
        for (let attempt = 0; active; attempt += 1) {
          const nextAuthority = await reloadAuthority();
          if (!active) {
            return;
          }

          setLoadStatus('loading-qdn');
          setLoadingStage('Loading topics from QDN...');
          lastStartedRef.current += 1;
          const ticket = lastStartedRef.current;
          const next = await forumQdnService.loadForumStructure(
            nextAuthority.rolesByName,
            (preview) => {
              if (active && hasContent(preview)) {
                isPreviewShown = true;
                applyStructure(ticket, preview);
                setLoadStatus('ready');
                setLoadingStage('Ready');
              }
            }
          );
          if (!active) {
            return;
          }

          if (hasContent(next)) {
            applyStructure(ticket, next);
            setLoadStatus('ready');
            setLoadingStage('Ready');
            if (next.isIncomplete || !nextAuthority.isCurrent) {
              scheduleRefresh(0);
            }
            return;
          }

          const isWaitingForData =
            next.isIncomplete || !nextAuthority.isCurrent;
          if (!isWaitingForData && attempt > 0) {
            applyStructure(ticket, next);
            setLoadStatus('empty-confirmed');
            setLoadingStage(
              'No forum topics were found after QDN sync checks.'
            );
            return;
          }
          if (attempt >= PENDING_RETRY_DELAYS_MS.length) {
            throw new Error(
              nextAuthority.isCurrent
                ? 'Forum QDN resources were found but are not readable yet. This node may still be syncing or building QDN data.'
                : 'The forum role list could not be read from QDN yet. This node may still be syncing QDN data.'
            );
          }

          setLoadingStage(
            isWaitingForData
              ? 'Waiting for this node to download the forum data...'
              : 'No topics found yet, rechecking QDN resources...'
          );
          await sleep(
            isWaitingForData
              ? PENDING_RETRY_DELAYS_MS[attempt]
              : EMPTY_RECHECK_DELAY_MS
          );
        }
      } catch (error) {
        if (!active) {
          return;
        }
        if (isPreviewShown) {
          scheduleRefresh(0);
          return;
        }
        setLoadError(toErrorMessage(error));
        setLoadStatus('error');
        setLoadingStage('Error');
      }
    };

    void load();

    return () => {
      active = false;
      if (refreshTimeout) {
        clearTimeout(refreshTimeout);
      }
    };
  }, [
    applyStructure,
    isBridgeReady,
    loadAttempt,
    reloadAuthority,
    reloadStructure,
  ]);

  const currentUser = useMemo<User>(() => {
    // An account without a registered name can read but not publish.
    const identity = activeAuthName ?? authenticatedAddress;
    if (!identity) {
      return GUEST_USER;
    }

    return {
      id: identity,
      username: identity,
      displayName: identity,
      address: authenticatedAddress,
      avatarUrl: activeAuthName ? createAvatarLink(activeAuthName) : null,
      role: resolveRoleForAddress(authenticatedAddress, authority.registry),
      avatarColor: 'bg-cyan-600',
      joinedAt: new Date(0).toISOString(),
    };
  }, [activeAuthName, authenticatedAddress, authority.registry]);

  const { topics, subTopics } = structure;
  const users = useMemo<User[]>(() => {
    const authorIds = new Set<string>([
      ...topics.map((topic) => topic.createdByUserId),
      ...subTopics.flatMap((subTopic) => [
        subTopic.authorUserId,
        subTopic.lastPostAuthorUserId,
      ]),
      ...posts.map((post) => post.authorUserId),
    ]);
    authorIds.delete(currentUser.id);

    return [
      currentUser,
      ...[...authorIds].filter(Boolean).map((id) => ({
        id,
        username: id,
        displayName: id,
        address: null,
        avatarUrl: createAvatarLink(id),
        role: 'Member' as const,
        avatarColor: 'bg-cyan-500',
        joinedAt: new Date(0).toISOString(),
      })),
    ];
  }, [currentUser, posts, subTopics, topics]);

  const authenticate = useCallback(async () => {
    await authenticateUser();
  }, [authenticateUser]);

  const retryLoadData = useCallback(() => {
    setLoadError(null);
    setLoadStatus('initializing');
    setLoadingStage('Initializing...');
    setLoadAttempt((current) => current + 1);
  }, []);

  return {
    users,
    topics,
    subTopics,
    postCounts: structure.postCounts,
    pendingStructureCount: structure.pendingCount,
    posts,
    setPosts,
    currentUser,
    publishingName: activeAuthName,
    isAuthReady:
      loadStatus === 'ready' ||
      loadStatus === 'empty-confirmed' ||
      loadStatus === 'error',
    isAuthenticated: currentUser.id !== GUEST_USER.id,
    authenticate,
    authenticatedAddress,
    authority,
    reloadAuthority,
    reloadStructure,
    availableAuthNames,
    activeAuthName,
    setActiveAuthName,
    loadError,
    isRetrying: loadAttempt > 0 && loadStatus === 'initializing',
    loadingStage,
    loadStatus,
    retryLoadData,
  };
};
