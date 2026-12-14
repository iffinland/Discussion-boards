declare const qortalRequest: unknown;

const isObject = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null;
};

const REQUEST_TIMEOUT_MS = 120_000;
const MINUTE_MS = 60_000;
// Slightly longer than the limits of the Qortal bridge itself, so the app never
// reports a failure while Hub is still waiting for the user or the node.
const ACTION_TIMEOUTS_MS: Record<string, number> = {
  PUBLISH_QDN_RESOURCE: 61 * MINUTE_MS,
  PUBLISH_MULTIPLE_QDN_RESOURCES: 61 * MINUTE_MS,
  GET_USER_ACCOUNT: 61 * MINUTE_MS,
  SEND_COIN: 6 * MINUTE_MS,
};
const QORTAL_REQUEST_WAIT_MS = 4000;
const QORTAL_REQUEST_POLL_MS = 200;
const READ_RETRY_COUNT = 2;
const READ_RETRY_DELAY_MS = 500;
// Reads that never open a Hub permission window and can be repeated safely.
const READ_ACTIONS = new Set([
  'FETCH_QDN_RESOURCE',
  'SEARCH_QDN_RESOURCES',
  'GET_QDN_RESOURCE_STATUS',
  'GET_QDN_RESOURCE_PROPERTIES',
  'GET_QDN_RESOURCE_METADATA',
  'GET_QDN_RESOURCE_URL',
  'GET_ACCOUNT_NAMES',
  'GET_NAME_DATA',
  'SEARCH_TRANSACTIONS',
]);

interface QortalRequestOptions {
  timeoutMs?: number;
  attempts?: number;
}

export class QortalRequestError extends Error {
  readonly details: unknown;

  constructor(message: string, details?: unknown) {
    super(message);
    this.name = 'QortalRequestError';
    this.details = details;
  }
}

/** The request may still complete in Hub; its result is unknown. */
export class QortalTimeoutError extends QortalRequestError {
  constructor(message: string) {
    super(message);
    this.name = 'QortalTimeoutError';
  }
}

export type QortalResourceToPublish = {
  service: string;
  identifier: string;
  name?: string;
  title?: string;
  description?: string;
  category?: string;
  tags?: string[];
  data64: string;
  filename?: string;
  disableEncrypt?: boolean;
};

const parseRequestError = (response: unknown): string | null => {
  if (response === null || response === undefined) {
    return 'Qortal request returned an empty response.';
  }

  if (typeof response === 'string') {
    const trimmed = response.trim();

    if (!trimmed) {
      return 'Qortal request returned an empty response.';
    }

    if (
      trimmed.toLowerCase() === 'false' ||
      trimmed.toLowerCase().startsWith('error')
    ) {
      return trimmed;
    }

    return null;
  }

  if (!isObject(response)) {
    return null;
  }

  if (typeof response.error === 'string' && response.error.trim()) {
    return response.error;
  }

  if (typeof response.message === 'string' && response.message.trim()) {
    return response.message;
  }

  if (response.error === true || response.success === false) {
    return 'Qortal request failed.';
  }

  return null;
};

// The bridge rejects with plain objects such as {error: 1401, message: '...'}.
const toRequestError = (error: unknown): Error => {
  if (error instanceof Error) {
    return error;
  }

  if (typeof error === 'string' && error.trim()) {
    return new QortalRequestError(error.trim(), error);
  }

  if (isObject(error)) {
    const message = [error.message, error.error].find(
      (value): value is string =>
        typeof value === 'string' && Boolean(value.trim())
    );
    return new QortalRequestError(message ?? 'Qortal request failed.', error);
  }

  return new QortalRequestError('Qortal request failed.', error);
};

const getQortalRequest = () => {
  if (typeof qortalRequest === 'function') {
    return qortalRequest;
  }

  const globalRequest = (
    globalThis as typeof globalThis & { qortalRequest?: unknown }
  ).qortalRequest;
  if (typeof globalRequest === 'function') {
    return globalRequest;
  }

  if (typeof window === 'undefined') {
    return null;
  }

  let parentRequest: unknown = null;
  try {
    parentRequest = (
      window as Window & { parent?: { qortalRequest?: unknown } }
    ).parent?.qortalRequest;
  } catch {
    parentRequest = null;
  }

  if (typeof parentRequest === 'function') {
    return parentRequest;
  }

  const localRequest = (window as Window & { qortalRequest?: unknown })
    .qortalRequest;
  if (typeof localRequest === 'function') {
    return localRequest;
  }

  let topRequest: unknown = null;
  try {
    topRequest = (window as Window & { top?: { qortalRequest?: unknown } }).top
      ?.qortalRequest;
  } catch {
    topRequest = null;
  }
  if (typeof topRequest === 'function') {
    return topRequest;
  }

  return null;
};

export const isQortalRequestAvailable = () => {
  return typeof getQortalRequest() === 'function';
};

const sleep = async (durationMs: number) => {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, durationMs);
  });
};

const waitForQortalRequest = async () => {
  const immediate = getQortalRequest();
  if (immediate) {
    return immediate;
  }

  const startedAt = Date.now();
  while (Date.now() - startedAt < QORTAL_REQUEST_WAIT_MS) {
    await sleep(QORTAL_REQUEST_POLL_MS);
    const request = getQortalRequest();
    if (request) {
      return request;
    }
  }

  return null;
};

export const requestQortal = async <TResponse>(
  payload: Record<string, unknown>,
  options?: QortalRequestOptions
): Promise<TResponse> => {
  const action =
    typeof payload.action === 'string' ? payload.action : 'UNKNOWN_ACTION';
  const service =
    typeof payload.service === 'string' ? payload.service : undefined;
  const identifier =
    typeof payload.identifier === 'string' ? payload.identifier : undefined;
  const label = [action, service, identifier].filter(Boolean).join(':');
  const timeoutMs =
    options?.timeoutMs ?? ACTION_TIMEOUTS_MS[action] ?? REQUEST_TIMEOUT_MS;
  const maxAttempts = Math.max(
    1,
    options?.attempts ?? (READ_ACTIONS.has(action) ? READ_RETRY_COUNT + 1 : 1)
  );

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const qortalRequest = await waitForQortalRequest();

    if (!qortalRequest) {
      throw new Error(
        'Qortal request interface is not available in this environment.'
      );
    }

    const baseRequestPromise = Promise.resolve(qortalRequest(payload as never));
    // A late rejection after the timeout has already been reported.
    baseRequestPromise.catch(() => undefined);

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(
          new QortalTimeoutError(
            `Qortal request timed out after ${timeoutMs / 1000} seconds (${label}).`
          )
        );
      }, timeoutMs);
    });

    try {
      const response = (await Promise.race([
        baseRequestPromise,
        timeoutPromise,
      ])) as unknown;

      const requestError = parseRequestError(response);
      if (requestError) {
        throw new QortalRequestError(requestError, response);
      }

      return response as TResponse;
    } catch (error) {
      if (attempt >= maxAttempts) {
        throw toRequestError(error);
      }

      await sleep(READ_RETRY_DELAY_MS * attempt);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  throw new Error(`Qortal request failed (${label}).`);
};

export type FailedPublication = { identifier: string; reason: string };

export type PublicationOutcome = {
  published: string[];
  failed: FailedPublication[];
};

const readFailedPublications = (
  value: unknown,
  depth = 0
): FailedPublication[] | null => {
  if (!isObject(value) || depth > 3) {
    return null;
  }

  if (Array.isArray(value.unsuccessfulPublishes)) {
    return value.unsuccessfulPublishes.filter(isObject).map((entry) => ({
      identifier:
        typeof entry.identifier === 'string' ? entry.identifier : 'default',
      reason:
        typeof entry.reason === 'string' && entry.reason.trim()
          ? entry.reason.trim()
          : 'Publishing failed.',
    }));
  }

  return readFailedPublications(value.error, depth + 1);
};

const toOutcome = (
  resources: QortalResourceToPublish[],
  failed: FailedPublication[]
): PublicationOutcome => {
  const failedIdentifiers = new Set(failed.map((entry) => entry.identifier));
  return {
    published: resources
      .map((resource) => resource.identifier)
      .filter((identifier) => !failedIdentifiers.has(identifier)),
    failed,
  };
};

/**
 * Publishes several resources with one approval and reports which of them were
 * published. Rejects only when nothing was published or the result is unknown.
 */
export const publishQortalResources = async (
  resources: QortalResourceToPublish[]
): Promise<PublicationOutcome> => {
  let response: unknown;
  try {
    response = await requestQortal<unknown>({
      action: 'PUBLISH_MULTIPLE_QDN_RESOURCES',
      resources,
    });
  } catch (error) {
    const failed =
      error instanceof QortalRequestError
        ? readFailedPublications(error.details)
        : null;
    if (!failed) {
      throw error;
    }

    const outcome = toOutcome(resources, failed);
    if (outcome.published.length === 0) {
      throw new QortalRequestError(failed[0]?.reason ?? 'Publishing failed.');
    }
    return outcome;
  }

  const failed = Array.isArray(response)
    ? response.flatMap((entry, index) => {
        const reason = parseRequestError(entry);
        const identifier = resources[index]?.identifier;
        return reason && identifier ? [{ identifier, reason }] : [];
      })
    : [];
  const outcome = toOutcome(resources, failed);
  if (outcome.published.length === 0) {
    throw new QortalRequestError(failed[0]?.reason ?? 'Publishing failed.');
  }
  return outcome;
};
