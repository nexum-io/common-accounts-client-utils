jest.mock('axios');
jest.mock('@nexum-io/common-observability-logging-package', () => {
  const { AsyncLocalStorage } = require('async_hooks');
  const als = new AsyncLocalStorage();
  return {
    getCorrelationContext: () => als.getStore() || {},
    runWithCorrelation: (context, fn) => als.run({ ...(als.getStore() || {}), ...context }, fn),
  };
}, { virtual: true });
const axios = require('axios');
const { CoreAccountsStorageClient, CoreAccountsStorageError } = require('../../src');

const logger = { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() };

function buildClient(overrides = {}) {
  return new CoreAccountsStorageClient({
    baseUrl: 'http://accounts-storage.example:8093',
    apiKey: 'test-api-key',
    logger,
    maxRetries: 2,
    retryBaseDelayMs: 1,
    ...overrides,
  });
}

describe('CoreAccountsStorageClient', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('construction', () => {
    test('requires a logger', () => {
      expect(() => new CoreAccountsStorageClient({ baseUrl: 'http://x:8093', apiKey: 'k' }))
        .toThrow(/Logger is required/);
    });

    test('is enabled when baseUrl and apiKey resolve', () => {
      const client = buildClient();
      expect(client.enabled).toBe(true);
      expect(client.apiRoot).toBe('http://accounts-storage.example:8093/api/v1');
    });

    test('is disabled when endpoint/apiKey missing', () => {
      const client = new CoreAccountsStorageClient({ baseUrl: '', apiKey: '', logger });
      expect(client.enabled).toBe(false);
      expect(client.apiRoot).toBeNull();
    });

    test.each([
      'http://accounts-storage.example:8093/api',
      'http://accounts-storage.example:8093/api/v1',
    ])('rejects baseUrl already ending in /api suffix: %s', (baseUrl) => {
      expect(() => new CoreAccountsStorageClient({ baseUrl, apiKey: 'k', logger }))
        .toThrow(/bare service origin/);
    });
  });

  describe('registerOwned', () => {
    test('rejects when disabled', async () => {
      const client = new CoreAccountsStorageClient({ baseUrl: '', apiKey: '', logger });
      await expect(client.registerOwned({ ownedType: 'company', externalId: 'x' }))
        .rejects.toThrow(/not configured/);
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('POSTs /internal/owned without X-User-Subject and unwraps data', async () => {
      axios.post.mockResolvedValue({
        data: { success: true, data: { id: 'owned-1', ownedType: 'company' } },
      });
      const client = buildClient();
      const result = await client.registerOwned({ ownedType: 'company', externalId: 'ext-1' });
      expect(result).toEqual({ id: 'owned-1', ownedType: 'company' });
      expect(axios.post).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/internal/owned',
        { ownedType: 'company', externalId: 'ext-1' },
        expect.objectContaining({
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            'api-key': 'test-api-key',
          }),
        })
      );
      const headers = axios.post.mock.calls[0][2].headers;
      expect(headers['X-User-Subject']).toBeUndefined();
    });
  });

  describe('getOwned', () => {
    test('GETs /internal/owned with query params and no X-User-Subject', async () => {
      axios.get.mockResolvedValue({ data: { data: { id: 'owned-1' } } });
      const client = buildClient();
      const result = await client.getOwned({ ownedType: 'user', externalId: 'u1' });
      expect(result).toEqual({ id: 'owned-1' });
      expect(axios.get).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/internal/owned',
        expect.objectContaining({
          params: { ownedType: 'user', externalId: 'u1' },
          headers: expect.objectContaining({ 'api-key': 'test-api-key' }),
        })
      );
      expect(axios.get.mock.calls[0][1].headers['X-User-Subject']).toBeUndefined();
    });
  });

  describe('getBySafeAddress', () => {
    const safeAddress = '0x1111111111111111111111111111111111111111';

    test('GETs /internal/safes/by-address/:address and unwraps data', async () => {
      axios.get.mockResolvedValue({
        data: { success: true, data: { id: 'safe-1', safeAddress } },
      });
      const client = buildClient();
      const result = await client.getBySafeAddress(safeAddress);
      expect(result).toEqual({ id: 'safe-1', safeAddress });
      expect(axios.get).toHaveBeenCalledWith(
        `http://accounts-storage.example:8093/api/v1/internal/safes/by-address/${encodeURIComponent(safeAddress)}`,
        expect.objectContaining({
          headers: expect.objectContaining({ 'api-key': 'test-api-key' }),
        })
      );
      expect(axios.get.mock.calls[0][1].params).toBeUndefined();
      expect(axios.get.mock.calls[0][1].headers['X-User-Subject']).toBeUndefined();
    });

    test('GETs with subject query when option is a non-empty string', async () => {
      axios.get.mockResolvedValue({ data: { data: { id: 'safe-1' } } });
      const client = buildClient();
      await client.getBySafeAddress(safeAddress, { subject: ' user-subject-1 ' });
      expect(axios.get).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ params: { subject: 'user-subject-1' } })
      );
    });

    test('returns null on HTTP 404 without throwing', async () => {
      axios.get.mockRejectedValue({
        response: {
          status: 404,
          data: { error: { code: 'NOT_FOUND', message: 'safe not found' } },
        },
      });
      const client = buildClient({ maxRetries: 0 });
      const result = await client.getBySafeAddress(safeAddress);
      expect(result).toBeNull();
    });

    test('throws when safeAddress is missing or blank', async () => {
      const client = buildClient();
      await expect(client.getBySafeAddress()).rejects.toThrow('safeAddress is required');
      await expect(client.getBySafeAddress('   ')).rejects.toThrow('safeAddress is required');
      expect(axios.get).not.toHaveBeenCalled();
    });

    test('throws when subject option is present but empty after trim', async () => {
      const client = buildClient();
      await expect(client.getBySafeAddress(safeAddress, { subject: '' }))
        .rejects.toThrow('subject must be a non-empty string');
      await expect(client.getBySafeAddress(safeAddress, { subject: '   ' }))
        .rejects.toThrow('subject must be a non-empty string');
      expect(axios.get).not.toHaveBeenCalled();
    });

    test('throws CoreAccountsStorageError on non-404 5xx', async () => {
      axios.get.mockRejectedValue({
        response: {
          status: 500,
          data: { error: { code: 'INTERNAL', message: 'server error' } },
        },
      });
      const client = buildClient({ maxRetries: 0 });
      await expect(client.getBySafeAddress(safeAddress)).rejects.toBeInstanceOf(CoreAccountsStorageError);
    });
  });

  describe('replaceOwnedMembers', () => {
    test('PUTs /internal/owned/:id/members without X-User-Subject', async () => {
      axios.put.mockResolvedValue({ data: { data: { id: 'owned-1', members: [] } } });
      const client = buildClient();
      await client.replaceOwnedMembers('owned-1', { members: ['0x1111111111111111111111111111111111111111'] });
      expect(axios.put).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/internal/owned/owned-1/members',
        { members: ['0x1111111111111111111111111111111111111111'] },
        expect.objectContaining({
          headers: expect.objectContaining({ 'api-key': 'test-api-key' }),
        })
      );
      expect(axios.put.mock.calls[0][2].headers['X-User-Subject']).toBeUndefined();
    });
  });

  describe('listNetworks', () => {
    test('GETs /networks with X-User-Subject (legacy, no getDelegationJwt)', async () => {
      axios.get.mockResolvedValue({ data: { data: [{ id: 'polygon' }] } });
      const client = buildClient();
      const result = await client.listNetworks('user-1', { active: true });
      expect(result).toEqual([{ id: 'polygon' }]);
      expect(axios.get).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/networks',
        expect.objectContaining({
          params: { active: true },
          headers: expect.objectContaining({ 'X-User-Subject': 'user-1' }),
        })
      );
      expect(axios.get.mock.calls[0][1].headers['X-Delegation-JWT']).toBeUndefined();
    });

    test('GETs /networks with X-Delegation-JWT when getDelegationJwt is set', async () => {
      axios.get.mockResolvedValue({ data: { data: [{ id: 'polygon' }] } });
      const getDelegationJwt = jest.fn(async () => 'test-delegation-jwt');
      const client = buildClient({ getDelegationJwt });
      await client.listNetworks('user-1');
      expect(getDelegationJwt).toHaveBeenCalledWith({ userSubject: 'user-1' });
      expect(axios.get).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/networks',
        expect.objectContaining({
          headers: expect.objectContaining({
            'api-key': 'test-api-key',
            'X-Delegation-JWT': 'test-delegation-jwt',
          }),
        })
      );
      expect(axios.get.mock.calls[0][1].headers['X-User-Subject']).toBeUndefined();
    });

    test('fails closed when getDelegationJwt returns empty', async () => {
      const client = buildClient({ getDelegationJwt: async () => null });
      await expect(client.listNetworks('user-1')).rejects.toThrow(/X-Delegation-JWT is required/);
      expect(axios.get).not.toHaveBeenCalled();
    });
  });

  describe('createAccount', () => {
    test('forwards X-User-Subject and posts /accounts/ (trailing slash)', async () => {
      axios.post.mockResolvedValue({
        data: { success: true, data: { id: 'acct-1', status: 'PENDING' } },
      });
      const client = buildClient();
      await client.createAccount('user-1', {
        ownedType: 'company',
        externalId: 'ext-1',
        network: 'polygon',
        owners: ['0x1111111111111111111111111111111111111111'],
        threshold: 1,
      });
      expect(axios.post).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/accounts/',
        expect.any(Object),
        expect.objectContaining({
          maxRedirects: 0,
          headers: expect.objectContaining({
            'api-key': 'test-api-key',
            'X-User-Subject': 'user-1',
          }),
        })
      );
    });
  });

  describe('listAccounts', () => {
    test('GETs /accounts/ with query params (trailing slash)', async () => {
      axios.get.mockResolvedValue({ data: { data: [{ id: 'a1' }] } });
      const client = buildClient();
      const result = await client.listAccounts('user-1', {
        ownedType: 'user',
        externalId: 'user-1',
      });
      expect(result).toEqual([{ id: 'a1' }]);
      expect(axios.get).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/accounts/',
        expect.objectContaining({
          maxRedirects: 0,
          params: { ownedType: 'user', externalId: 'user-1' },
          headers: expect.objectContaining({ 'X-User-Subject': 'user-1' }),
        })
      );
    });
  });

  describe('getAccount', () => {
    test('GETs /accounts/:id with X-User-Subject', async () => {
      axios.get.mockResolvedValue({ data: { data: { id: 'acct-1' } } });
      const client = buildClient();
      const result = await client.getAccount('user-1', 'acct-1');
      expect(result).toEqual({ id: 'acct-1' });
      expect(axios.get).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/accounts/acct-1',
        expect.objectContaining({
          headers: expect.objectContaining({ 'X-User-Subject': 'user-1' }),
        })
      );
    });
  });

  describe('patchAccount', () => {
    test('PATCHes /accounts/:id with body and X-User-Subject', async () => {
      axios.patch.mockResolvedValue({ data: { data: { id: 'acct-1' } } });
      const client = buildClient();
      await client.patchAccount('user-1', 'acct-1', { owners: ['0xabc'] });
      expect(axios.patch).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/accounts/acct-1',
        { owners: ['0xabc'] },
        expect.objectContaining({
          headers: expect.objectContaining({ 'X-User-Subject': 'user-1' }),
        })
      );
    });
  });

  describe('patchAccountMeta', () => {
    test('PATCHes /accounts/:id/meta with name/label and X-User-Subject', async () => {
      axios.patch.mockResolvedValue({
        data: { data: { id: 'acct-1', meta: { shortId: 'acc_AAAAAAAA', name: 'Treasury' } } },
      });
      const client = buildClient();
      await client.patchAccountMeta('user-1', 'acct-1', { name: 'Treasury', label: null });
      expect(axios.patch).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/accounts/acct-1/meta',
        { name: 'Treasury', label: null },
        expect.objectContaining({
          headers: expect.objectContaining({ 'X-User-Subject': 'user-1' }),
        })
      );
    });
  });

  describe('provisionAccount', () => {
    test('POSTs /accounts/:id/provision', async () => {
      axios.post.mockResolvedValue({ data: { data: { account: { status: 'DEPLOYED' } } } });
      const client = buildClient();
      await client.provisionAccount('user-1', 'acct-1');
      expect(axios.post).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/accounts/acct-1/provision',
        {},
        expect.any(Object)
      );
    });
  });

  describe('syncAccountBalances', () => {
    test('POSTs /accounts/:id/balances/sync', async () => {
      axios.post.mockResolvedValue({ data: { data: { snapshot: { source: 'SYNC' } } } });
      const client = buildClient();
      await client.syncAccountBalances('user-1', 'acct-1');
      expect(axios.post).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/accounts/acct-1/balances/sync',
        {},
        expect.any(Object)
      );
    });
  });

  describe('reconcileAccount', () => {
    test('POSTs /accounts/:id/reconcile', async () => {
      axios.post.mockResolvedValue({ data: { data: { status: 'RECONCILED' } } });
      const client = buildClient();
      await client.reconcileAccount('user-1', 'acct-1');
      expect(axios.post).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/accounts/acct-1/reconcile',
        {},
        expect.any(Object)
      );
    });
  });

  describe('archiveAccount', () => {
    test('DELETEs /accounts/:id', async () => {
      axios.delete = jest.fn().mockResolvedValue({ data: { data: { id: 'acct-1', status: 'ARCHIVED' } } });
      const client = buildClient();
      await client.archiveAccount('user-1', 'acct-1');
      expect(axios.delete).toHaveBeenCalledWith(
        'http://accounts-storage.example:8093/api/v1/accounts/acct-1',
        expect.any(Object)
      );
    });
  });

  describe('errors', () => {
    test('wraps upstream envelope into CoreAccountsStorageError', async () => {
      axios.get.mockRejectedValue({
        response: {
          status: 404,
          data: { error: { code: 'NOT_FOUND', message: 'missing', details: ['x'] } },
        },
      });
      const client = buildClient({ maxRetries: 0 });
      await expect(client.getOwned({ ownedType: 'user', externalId: 'u1' })).rejects.toBeInstanceOf(
        CoreAccountsStorageError
      );
    });
  });

  describe('retry classes (DEV-2793)', () => {
    const err503 = { response: { status: 503, data: { error: { code: 'X', message: 'down' } } } };

    test('write routes default to a single attempt on 5xx', async () => {
      axios.post.mockRejectedValue(err503);
      axios.patch = jest.fn().mockRejectedValue(err503);
      axios.delete = jest.fn().mockRejectedValue(err503);
      const client = buildClient();

      await expect(client.createAccount('u', { name: 'a' })).rejects.toBeInstanceOf(CoreAccountsStorageError);
      await expect(client.provisionAccount('u', 'acct-1')).rejects.toBeInstanceOf(CoreAccountsStorageError);
      await expect(client.patchAccount('u', 'acct-1', {})).rejects.toBeInstanceOf(CoreAccountsStorageError);
      await expect(client.patchAccountMeta('u', 'acct-1', {})).rejects.toBeInstanceOf(CoreAccountsStorageError);
      await expect(client.archiveAccount('u', 'acct-1')).rejects.toBeInstanceOf(CoreAccountsStorageError);

      expect(axios.post).toHaveBeenCalledTimes(2);
      expect(axios.patch).toHaveBeenCalledTimes(2);
      expect(axios.delete).toHaveBeenCalledTimes(1);
    });

    test('idempotent-by-construction routes and GET keep maxRetries', async () => {
      axios.post.mockRejectedValue(err503);
      axios.put = jest.fn().mockRejectedValue(err503);
      axios.get.mockRejectedValue(err503);
      const client = buildClient();

      await expect(client.registerOwned({})).rejects.toBeInstanceOf(CoreAccountsStorageError);
      await expect(client.syncAccountBalances('u', 'acct-1')).rejects.toBeInstanceOf(CoreAccountsStorageError);
      await expect(client.reconcileAccount('u', 'acct-1')).rejects.toBeInstanceOf(CoreAccountsStorageError);
      await expect(client.replaceOwnedMembers('o-1', {})).rejects.toBeInstanceOf(CoreAccountsStorageError);
      await expect(client.getAccount('u', 'acct-1')).rejects.toBeInstanceOf(CoreAccountsStorageError);

      expect(axios.post).toHaveBeenCalledTimes(9); // 3 attempts x 3 POST routes
      expect(axios.put).toHaveBeenCalledTimes(3);
      expect(axios.get).toHaveBeenCalledTimes(3);
    });

    test('writeMaxRetries and per-call options.maxRetries override the write default', async () => {
      axios.post.mockRejectedValue(err503);

      await expect(buildClient({ writeMaxRetries: 1 }).createAccount('u', {}))
        .rejects.toBeInstanceOf(CoreAccountsStorageError);
      expect(axios.post).toHaveBeenCalledTimes(2);

      axios.post.mockClear();
      await expect(buildClient().provisionAccount('u', 'acct-1', { maxRetries: 2 }))
        .rejects.toBeInstanceOf(CoreAccountsStorageError);
      expect(axios.post).toHaveBeenCalledTimes(3);
    });
  });

  test('sends the same correlation id and a new request id on each call', async () => {
    const { runWithCorrelation } = require('@nexum-io/common-observability-logging-package');
    axios.post.mockResolvedValue({ data: { data: { id: 'owned-1' } } });
    const client = buildClient();

    await runWithCorrelation({ correlation_id: 'corr-accounts' }, async () => {
      await client.registerOwned({ ownedType: 'user', externalId: 'u1' });
      await client.registerOwned({ ownedType: 'user', externalId: 'u2' });
    });

    const first = axios.post.mock.calls[0][2].headers;
    const second = axios.post.mock.calls[1][2].headers;
    expect(first['x-correlation-id']).toBe('corr-accounts');
    expect(second['x-correlation-id']).toBe('corr-accounts');
    expect(first['x-request-id']).not.toBe(second['x-request-id']);
    expect(first['api-key']).toBe('test-api-key');
    expect(first['X-User-Subject']).toBeUndefined();
  });
});
