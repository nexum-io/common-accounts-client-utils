const axios = require('axios');

const { CoreAccountsStorageError } = require('./core-accounts-storage-error');
const { outboundTraceHeaders } = require('./outbound-trace-headers');
const { withRetry } = require('./with-retry');

const BARE_ORIGIN_TRAP_RE = /\/api(\/v\d+)?\/?$/;

/**
 * HTTP transport to `core-accounts-storage-ms`.
 *
 * Trust-boundary: constructor reads NO global config — container resolves
 * appConfig → constructor args. `baseUrl` is bare origin only; this client
 * appends `/api/v1` once. Paths below are either `/internal/...` (api-key)
 * or user routes that also forward `X-Delegation-JWT` (when `getDelegationJwt` is set)
 * or legacy `X-User-Subject` (Escrow carve-out when callback is absent).
 *
 * Retry classes (DEV-2793):
 *   - READ  (`GET`, plus idempotent-by-construction writes: `registerOwned`,
 *     `replaceOwnedMembers`, `syncAccountBalances`, `reconcileAccount`) → `maxRetries`
 *     (default 2).
 *   - WRITE (`createAccount`, `patchAccount`, `patchAccountMeta`, `archiveAccount`,
 *     `provisionAccount`): a 5xx / timeout does not prove nothing was applied (a repeat
 *     could create or deploy a second Safe) → `writeMaxRetries` (default 0). A caller may
 *     pass `options.maxRetries` per call to override.
 */
class CoreAccountsStorageClient {
  constructor({
    baseUrl,
    apiKey,
    logger,
    timeoutMs = 30000,
    maxRetries = 2,
    writeMaxRetries = 0,
    retryBaseDelayMs = 250,
    apiPath = '/api/v1',
    getDelegationJwt = null,
  } = {}) {
    const resolvedBaseUrl = (baseUrl ?? '').trim().replace(/\/+$/, '');
    const resolvedApiKey = apiKey ?? null;

    if (!logger) {
      throw new Error('Logger is required for CoreAccountsStorageClient');
    }

    if (resolvedBaseUrl && BARE_ORIGIN_TRAP_RE.test(resolvedBaseUrl)) {
      throw new Error(
        `Accounts storage client baseUrl must be the bare service origin, not pre-suffixed with `
        + `/api or /api/vN (got "${resolvedBaseUrl}") — this client appends `
        + `"${apiPath}" itself`
      );
    }

    this.logger = logger;
    this.baseUrl = resolvedBaseUrl;
    this.apiKey = resolvedApiKey;
    this.enabled = Boolean(resolvedBaseUrl && resolvedApiKey);
    this.apiRoot = this.enabled ? `${resolvedBaseUrl}${apiPath}` : null;
    this.defaultTimeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.writeMaxRetries = writeMaxRetries;
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.getDelegationJwt = typeof getDelegationJwt === 'function' ? getDelegationJwt : null;
  }

  #assertEnabled() {
    if (!this.enabled) {
      throw new Error(
        'Accounts storage client is not configured '
        + '(CORE_ACCOUNTS_STORAGE_API_ENDPOINT / CORE_ACCOUNTS_STORAGE_API_KEY)'
      );
    }
  }

  async #headers(userSubject, { delegationJwt } = {}) {
    const headers = {
      'Content-Type': 'application/json',
      'api-key': this.apiKey,
      ...outboundTraceHeaders(),
    };
    if (!userSubject) {
      return headers;
    }

    if (this.getDelegationJwt || delegationJwt) {
      let token = typeof delegationJwt === 'string' ? delegationJwt.trim() : '';
      if (!token && this.getDelegationJwt) {
        const resolved = await this.getDelegationJwt({ userSubject });
        token = typeof resolved === 'string' ? resolved.trim() : '';
      }
      if (!token) {
        throw new Error(
          'X-Delegation-JWT is required for user-scoped Core accounts-storage calls '
          + '(pass options.delegationJwt or constructor getDelegationJwt)',
        );
      }
      headers['X-Delegation-JWT'] = token;
      return headers;
    }

    headers['X-User-Subject'] = userSubject;
    return headers;
  }

  #unwrapResponse(response) {
    const body = response.data;
    if (body && Object.prototype.hasOwnProperty.call(body, 'data')) {
      return body.data;
    }
    return body;
  }

  #wrapError(error, method, path) {
    const response = error.response;
    const envelope = response?.data?.error;
    const statusCode = response?.status ?? 502;
    const fallbackMessage = envelope?.message ?? error.message ?? 'Accounts storage request failed';
    const details = Array.isArray(envelope?.details) && envelope.details.length > 0
      ? envelope.details
      : [fallbackMessage];

    return new CoreAccountsStorageError(
      `Accounts storage ${method} ${path} failed (${statusCode}): ${fallbackMessage}`,
      statusCode,
      details,
      {
        storageCode: envelope?.code ?? null,
        storageMessage: envelope?.message ?? error.message ?? null,
        noResponse: !response,
      }
    );
  }

  async #withRetry(method, path, requestFn, { maxRetries = this.maxRetries } = {}) {
    return withRetry(
      async () => {
        try {
          return await requestFn();
        } catch (error) {
          throw this.#wrapError(error, method, path);
        }
      },
      {
        maxRetries,
        baseDelay: this.retryBaseDelayMs,
        shouldRetry: (error) => error.statusCode === 429 || error.statusCode >= 500,
        onRetry: (attempt, error, delayMs) => {
          this.logger.warn('Accounts storage HTTP request retry', {
            context: {
              method,
              path,
              attempt,
              delayMs,
              statusCode: error.statusCode,
              message: error.message,
            },
          });
        },
      }
    );
  }

  async #request(method, path, {
    userSubject, body, params, options = {}, retryClass,
  } = {}) {
    this.#assertEnabled();
    const timeout = options.timeoutMs ?? this.defaultTimeoutMs;
    // Default class: GET retries like a read; every other verb is a write unless the
    // route opts in with `retryClass: 'read'` (idempotent by construction).
    const defaultRetries = (retryClass ?? (method === 'GET' ? 'read' : 'write')) === 'read'
      ? this.maxRetries
      : this.writeMaxRetries;
    const maxRetries = options.maxRetries ?? defaultRetries;
    const url = `${this.apiRoot}${path}`;
    const headers = await this.#headers(userSubject, {
      delegationJwt: options.delegationJwt,
    });
    // maxRedirects: 0 — Stage edge has rewritten POST /accounts → GET /accounts/
    // (301/302), which then fails list query validation (ownedType/externalId).
    // Collection calls use a trailing slash (see createAccount/listAccounts) so the
    // edge does not redirect; if a redirect still appears, fail closed instead of
    // silently converting POST→GET.
    const config = {
      headers,
      timeout,
      params,
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 300,
    };

    return this.#withRetry(method, path, () => {
      let promise;
      switch (method) {
        case 'GET':
          promise = axios.get(url, config);
          break;
        case 'POST':
          promise = axios.post(url, body ?? {}, config);
          break;
        case 'PUT':
          promise = axios.put(url, body ?? {}, config);
          break;
        case 'PATCH':
          promise = axios.patch(url, body ?? {}, config);
          break;
        case 'DELETE':
          promise = axios.delete(url, config);
          break;
        default:
          throw new Error(`Unsupported HTTP method: ${method}`);
      }
      return promise.then((response) => this.#unwrapResponse(response));
    }, { maxRetries });
  }

  registerOwned(body) {
    return this.#request('POST', '/internal/owned', { body, retryClass: 'read' });
  }

  getOwned(query) {
    return this.#request('GET', '/internal/owned', { params: query });
  }

  replaceOwnedMembers(ownedId, body) {
    return this.#request('PUT', `/internal/owned/${ownedId}/members`, { body, retryClass: 'read' });
  }

  listNetworks(userSubject, query = {}) {
    return this.#request('GET', '/networks', { userSubject, params: query });
  }

  createAccount(userSubject, body) {
    // Trailing slash: avoid edge 301/302 on /accounts that axios would follow as GET.
    return this.#request('POST', '/accounts/', { userSubject, body });
  }

  listAccounts(userSubject, query) {
    return this.#request('GET', '/accounts/', { userSubject, params: query });
  }

  getAccount(userSubject, accountId) {
    return this.#request('GET', `/accounts/${accountId}`, { userSubject });
  }

  patchAccount(userSubject, accountId, body) {
    return this.#request('PATCH', `/accounts/${accountId}`, { userSubject, body });
  }

  patchAccountMeta(userSubject, accountId, body) {
    return this.#request('PATCH', `/accounts/${accountId}/meta`, { userSubject, body });
  }

  archiveAccount(userSubject, accountId) {
    return this.#request('DELETE', `/accounts/${accountId}`, { userSubject });
  }

  provisionAccount(userSubject, accountId, options = {}) {
    return this.#request('POST', `/accounts/${accountId}/provision`, {
      userSubject,
      body: {},
      options,
    });
  }

  syncAccountBalances(userSubject, accountId) {
    return this.#request('POST', `/accounts/${accountId}/balances/sync`, {
      userSubject,
      body: {},
      retryClass: 'read',
    });
  }

  reconcileAccount(userSubject, accountId) {
    return this.#request('POST', `/accounts/${accountId}/reconcile`, {
      userSubject,
      body: {},
      retryClass: 'read',
    });
  }

  async getBySafeAddress(safeAddress, { subject } = {}) {
    const address = String(safeAddress || '').trim();
    if (!address) throw new Error('safeAddress is required');
    const scoped = subject !== undefined;
    const ownerSubject = scoped && typeof subject === 'string' ? subject.trim() : '';
    if (scoped && !ownerSubject) throw new Error('subject must be a non-empty string');
    const path = `/internal/safes/by-address/${encodeURIComponent(address)}`;
    const params = scoped ? { subject: ownerSubject } : undefined;
    try {
      return await this.#request('GET', path, { params });
    } catch (error) {
      if (error && error.statusCode === 404) return null;
      throw error;
    }
  }
}

module.exports = { CoreAccountsStorageClient };
