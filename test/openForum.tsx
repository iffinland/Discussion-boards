import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, vi } from 'vitest';

/** Starts the app as after a page reload: only localStorage is kept. */
export const openForum = async () => {
  vi.resetModules();
  const { ForumProvider, useForumActionsContext, useForumDataContext } =
    await import('../src/context/ForumContext');
  const view = renderHook(
    () => ({ data: useForumDataContext(), actions: useForumActionsContext() }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <ForumProvider>{children}</ForumProvider>
      ),
    }
  );

  const forum = {
    get data() {
      return view.result.current.data;
    },
    get actions() {
      return view.result.current.actions;
    },
    close: view.unmount,
    untilReady: () =>
      waitFor(() => expect(forum.data.loadStatus).toBe('ready'), {
        timeout: 8000,
      }),
    contents: () => forum.data.posts.map((post) => post.content).sort(),
    post: (id: string) => forum.data.posts.find((post) => post.id === id),
  };
  return forum;
};

export const openThread = async (subTopicId: string) => {
  const forum = await openForum();
  await forum.untilReady();
  await perform(() => forum.actions.loadThreadPosts(subTopicId));
  return forum;
};

export const perform = async <T,>(command: () => Promise<T>) => {
  let result: T | undefined;
  await act(async () => {
    result = await command();
  });
  return result as T;
};
