import type { DatabaseSync } from 'node:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { GatewayConfig } from '../../src/core/config.js';
import { openDatabase } from '../../src/core/db.js';
import { ErrorCodes, GatewayError } from '../../src/core/errors.js';
import { createLogger } from '../../src/core/logger.js';
import { newId, nowIso } from '../../src/core/ids.js';
import type { ServerRecord } from '../../src/core/types.js';
import { createContainer, type GatewayContainer } from '../../src/container.js';
import { SqliteCatalogRepository } from '../../src/catalog/repository.js';
import { DefaultSupervisor } from '../../src/gateway/supervisor.js';
import { HttpMcpClient } from '../../src/gateway/transport/http.js';
import {
  parseTlsCaFile,
  parseTlsPinSha256,
  resolveTlsTrust,
} from '../../src/gateway/transport/tls-trust.js';
import {
  generateTlsMaterial,
  startHttpsMcpFixture,
  type HttpsMcpFixture,
  type TlsMaterial,
} from '../fixtures/tls-fixture.js';

const silent = createLogger('test-tls', 'silent');
const SECRET_HEADER = 'Bearer tls-test-secret-token';

const cleanup: Array<() => Promise<void> | void> = [];
let material: TlsMaterial;

beforeAll(() => {
  material = generateTlsMaterial(join(process.cwd(), '.test-data'));
});

afterAll(() => {
  material.cleanup();
});

afterEach(async () => {
  while (cleanup.length > 0) {
    const dispose = cleanup.pop();
    if (!dispose) continue;
    try {
      await dispose();
    } catch {
      // Best-effort teardown.
    }
  }
});

async function startFixture(cert: { certPath: string; keyPath: string }): Promise<HttpsMcpFixture> {
  const fixture = await startHttpsMcpFixture(cert);
  cleanup.push(() => fixture.close());
  return fixture;
}

function httpsClient(
  url: string,
  options: {
    tlsPinSha256?: string | null;
    tlsCaFile?: string | null;
    headers?: Record<string, string>;
    requestTimeoutMs?: number;
  } = {},
): HttpMcpClient {
  const client = new HttpMcpClient({
    serverId: `tls-fixture-${Math.floor(Math.random() * 1e6)}`,
    url,
    headers: options.headers ?? { Authorization: SECRET_HEADER },
    requestTimeoutMs: options.requestTimeoutMs ?? 5_000,
    tlsPinSha256: options.tlsPinSha256 ?? null,
    tlsCaFile: options.tlsCaFile ?? null,
    logger: silent,
  });
  cleanup.push(() => client.close());
  return client;
}

async function expectGatewayError(promise: Promise<unknown>): Promise<GatewayError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(GatewayError);
    return error as GatewayError;
  }
  throw new Error('Expected a GatewayError');
}

function baseConfig(dataDir: string): GatewayConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    dbPath: ':memory:',
    uiDistDir: join(dataDir, 'ui'),
    vaultSecret: null,
    bootstrapMasterKey: null,
    delegationMaxDepth: 3,
    gitImportAllowedPrefixes: [],
    reposDir: join(dataDir, 'repos'),
    logLevel: 'silent',
    requestBodyLimitBytes: 1_048_576,
    defaultToolTimeoutMs: 5_000,
    keyPepper: null,
    publicBaseUrl: 'http://127.0.0.1',
  };
}

function serverRecord(overrides: Partial<ServerRecord>): ServerRecord {
  const now = nowIso();
  return {
    id: newId('srv'),
    name: `https-${Math.floor(Math.random() * 1e6)}`,
    runtime: 'node',
    transport: 'http',
    status: 'stopped',
    command: null,
    args: [],
    url: null,
    env: {},
    headers: {},
    manifest: null,
    highPrivilegeTools: [],
    delegationSupported: false,
    sourceUrl: null,
    workDir: null,
    lastError: null,
    pid: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('TLS trust configuration validation', () => {
  it('accepts continuous and colon-separated pins and normalizes consistently', () => {
    const continuous = material.selfSigned.pinHex;
    const colon = material.selfSigned.pinColon;
    expect(parseTlsPinSha256(colon)).toBe(continuous);
    expect(parseTlsPinSha256(continuous)).toBe(continuous);
    expect(parseTlsPinSha256('  ')).toBeNull();
    expect(parseTlsPinSha256(null)).toBeNull();
  });

  it('rejects malformed pins', () => {
    for (const bad of [
      'not-a-pin',
      'aa:bb:cc',
      '0'.repeat(63),
      'g'.repeat(64),
      `${'aa:'.repeat(32)}`, // trailing separator
      'AA:BB:' + '0'.repeat(60),
      12345,
    ]) {
      expect(() => parseTlsPinSha256(bad as unknown)).toThrowError(GatewayError);
      try {
        parseTlsPinSha256(bad as unknown);
      } catch (error) {
        expect((error as GatewayError).code).toBe(ErrorCodes.INVALID_PARAMS);
      }
    }
  });

  it('validates CA file absolute path, existence, readability and PEM content', () => {
    expect(parseTlsCaFile(material.caFile)).toBe(material.caFile);
    expect(parseTlsCaFile(null)).toBeNull();
    expect(parseTlsCaFile('')).toBeNull();
  });

  it('rejects relative, missing and non-PEM CA paths', () => {
    const notCert = join(material.dir, 'not-a-cert.pem');
    const malformed = join(material.dir, 'malformed.pem');
    for (const bad of ['relative/ca.pem', join(material.dir, 'missing.pem'), notCert, malformed]) {
      expect(() => parseTlsCaFile(bad)).toThrowError(GatewayError);
    }
  });

  it('fails closed when TLS options are used with a non-https URL', () => {
    expect(() =>
      resolveTlsTrust({ tlsPinSha256: material.selfSigned.pinHex }, new URL('http://127.0.0.1:8080/mcp')),
    ).toThrowError(GatewayError);
  });
});

describe('HttpMcpClient per-connection TLS trust', () => {
  it('connects to a self-signed HTTPS MCP server with a matching pin and preserves session behavior', async () => {
    const fixture = await startFixture(material.selfSigned);
    const client = httpsClient(fixture.url, { tlsPinSha256: material.selfSigned.pinColon });

    const info = await client.initialize();
    expect(info.serverInfo).toEqual({ name: 'full-fixture', version: '1.0.0' });
    expect(await client.listTools()).toHaveLength(1);
    const result = await client.callTool('echo', { text: 'pinned' });
    expect(result.content[0]).toEqual({ type: 'text', text: 'pinned' });

    // mcp-session-id from initialize is propagated to subsequent requests.
    expect(fixture.requests.some((entry) => entry.headers['mcp-session-id'] === 'tls-session-1')).toBe(true);
    expect(fixture.authorizationHeaders.every((value) => value === SECRET_HEADER)).toBe(true);

    await client.close();
    const deleteRequest = fixture.requests.find((entry) => entry.method === 'DELETE');
    expect(deleteRequest).toBeDefined();
    expect(deleteRequest?.headers['mcp-session-id']).toBe('tls-session-1');
  });

  it('preserves SSE responses over the verified connection', async () => {
    const fixture = await startFixture(material.selfSigned);
    fixture.setSse(true);
    const client = httpsClient(fixture.url, { tlsPinSha256: material.selfSigned.pinHex });
    await client.initialize();
    const result = await client.callTool('echo', { text: 'sse' });
    expect(result.content[0]).toEqual({ type: 'text', text: 'sse' });
  });

  it('rejects a wrong pin with zero HTTP requests and zero Authorization headers sent', async () => {
    const fixture = await startFixture(material.selfSigned);
    const wrongPin = material.caServer.pinHex;
    const client = httpsClient(fixture.url, { tlsPinSha256: wrongPin });

    const error = await expectGatewayError(client.initialize());
    expect(error.code).toBe(ErrorCodes.UPSTREAM_ERROR);
    expect(error.data?.reason).toBe('TLS_PIN_MISMATCH');
    expect(fixture.requestCount()).toBe(0);
    expect(fixture.authorizationHeaders).toEqual([]);
  });

  it('rejects malformed pin configuration before any connection', async () => {
    const fixture = await startFixture(material.selfSigned);
    const client = httpsClient(fixture.url, { tlsPinSha256: 'malformed' });
    const error = await expectGatewayError(client.initialize());
    expect(error.code).toBe(ErrorCodes.INVALID_PARAMS);
    expect(fixture.requestCount()).toBe(0);
    expect(fixture.authorizationHeaders).toEqual([]);
  });

  it('fails closed on missing, invalid and wrong CA files without sending credentials', async () => {
    const fixture = await startFixture(material.caServer);

    for (const caFile of [
      join(material.dir, 'missing-ca.pem'),
      join(material.dir, 'not-a-cert.pem'),
      join(material.dir, 'malformed.pem'),
    ]) {
      const client = httpsClient(fixture.url, { tlsCaFile: caFile });
      const error = await expectGatewayError(client.initialize());
      expect(error.code).toBe(ErrorCodes.INVALID_PARAMS);
    }
    expect(fixture.requestCount()).toBe(0);

    const wrongCaClient = httpsClient(fixture.url, { tlsCaFile: material.caOtherFile });
    const wrongCaError = await expectGatewayError(wrongCaClient.initialize());
    expect(wrongCaError.code).toBe(ErrorCodes.UPSTREAM_ERROR);
    expect(fixture.requestCount()).toBe(0);
    expect(fixture.authorizationHeaders).toEqual([]);
  });

  it('verifies chain and hostname with a valid CA file', async () => {
    const fixture = await startFixture(material.caServer);
    const client = httpsClient(fixture.url, { tlsCaFile: material.caFile });
    const info = await client.initialize();
    expect(info.serverInfo.name).toBe('full-fixture');
    expect(fixture.authorizationHeaders.length).toBeGreaterThan(0);
    expect(fixture.authorizationHeaders.every((value) => value === SECRET_HEADER)).toBe(true);
  });

  it('rejects a certificate whose hostname does not match the URL', async () => {
    const fixture = await startFixture(material.wrongHost);
    const client = httpsClient(fixture.url, { tlsCaFile: material.caFile });
    const error = await expectGatewayError(client.initialize());
    expect(error.code).toBe(ErrorCodes.UPSTREAM_ERROR);
    expect(fixture.requestCount()).toBe(0);
    expect(fixture.authorizationHeaders).toEqual([]);
  });

  it('enforces pin and CA together: both must pass', async () => {
    const fixture = await startFixture(material.caServer);
    const goodPin = material.caServer.pinHex;
    const wrongPin = material.selfSigned.pinHex;

    const bothGood = httpsClient(fixture.url, { tlsCaFile: material.caFile, tlsPinSha256: goodPin });
    await bothGood.initialize();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fixture.authorizationHeaders.length).toBeGreaterThan(0);
    expect(fixture.authorizationHeaders.every((value) => value === SECRET_HEADER)).toBe(true);

    const before = fixture.requestCount();
    const authBefore = fixture.authorizationHeaders.length;

    const badPin = httpsClient(fixture.url, { tlsCaFile: material.caFile, tlsPinSha256: wrongPin });
    const pinError = await expectGatewayError(badPin.initialize());
    expect(pinError.data?.reason).toBe('TLS_PIN_MISMATCH');

    const badCa = httpsClient(fixture.url, { tlsCaFile: material.caOtherFile, tlsPinSha256: goodPin });
    const caError = await expectGatewayError(badCa.initialize());
    expect(caError.code).toBe(ErrorCodes.UPSTREAM_ERROR);

    expect(fixture.requestCount()).toBe(before);
    expect(fixture.authorizationHeaders).toHaveLength(authBefore);
  });
});

describe('DefaultSupervisor TLS trust wiring', () => {
  let db: DatabaseSync;
  let repository: SqliteCatalogRepository;
  let supervisor: DefaultSupervisor;

  function freshSupervisor(): void {
    db = openDatabase(':memory:');
    repository = new SqliteCatalogRepository(db);
    supervisor = new DefaultSupervisor({
      repository,
      config: baseConfig(join(process.cwd(), '.test-data', 'tls-supervisor')),
      logger: silent,
    });
    cleanup.push(async () => {
      await supervisor.shutdown();
      db.close();
    });
  }

  it('passes pin options from the server record and starts a pinned HTTPS server', async () => {
    freshSupervisor();
    const fixture = await startFixture(material.selfSigned);
    const record = serverRecord({
      name: 'pinned-canvas',
      url: fixture.url,
      headers: { Authorization: SECRET_HEADER },
      tlsPinSha256: material.selfSigned.pinColon,
    });
    repository.upsertServer(record);

    const started = await supervisor.start(record.id);
    expect(started.status).toBe('running');
    expect(fixture.authorizationHeaders.length).toBeGreaterThan(0);
    expect(fixture.authorizationHeaders.every((value) => value === SECRET_HEADER)).toBe(true);
    expect(repository.listToolsByServer(record.id).map((tool) => tool.name)).toEqual(['echo']);
  });

  it('fails closed on a wrong pin before any request is sent', async () => {
    freshSupervisor();
    const fixture = await startFixture(material.selfSigned);
    const record = serverRecord({
      name: 'wrong-pin',
      url: fixture.url,
      headers: { Authorization: SECRET_HEADER },
      tlsPinSha256: material.caServer.pinHex,
    });
    repository.upsertServer(record);

    const error = await expectGatewayError(supervisor.start(record.id));
    expect(error.data?.reason).toBe('TLS_PIN_MISMATCH');
    expect(fixture.requestCount()).toBe(0);
    expect(fixture.authorizationHeaders).toEqual([]);

    const failed = repository.getServer(record.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.lastError).toContain('tlsPinSha256');

    // PATCH-style update to the right pin lets the same server start later.
    repository.upsertServer({ ...failed!, tlsPinSha256: material.selfSigned.pinHex });
    const restarted = await supervisor.start(record.id);
    expect(restarted.status).toBe('running');
    expect(fixture.authorizationHeaders.length).toBeGreaterThan(0);
    expect(fixture.authorizationHeaders.every((value) => value === SECRET_HEADER)).toBe(true);
  });

  it('passes tlsCaFile from the server record for a CA-signed HTTPS server', async () => {
    freshSupervisor();
    const fixture = await startFixture(material.caServer);
    const record = serverRecord({
      name: 'ca-trusted',
      url: fixture.url,
      headers: { Authorization: SECRET_HEADER },
      tlsCaFile: material.caFile,
    });
    repository.upsertServer(record);
    const started = await supervisor.start(record.id);
    expect(started.status).toBe('running');
    expect(repository.listToolsByServer(record.id).map((tool) => tool.name)).toEqual(['echo']);
  });
});

describe('admin API TLS trust fields', () => {
  let container: GatewayContainer;
  let baseUrl: string;
  let masterKey: string;
  const rootDir = join(process.cwd(), '.test-data', `tls-admin-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);

  const headerCanary = 'Bearer audit-canary-do-not-leak';

  async function admin(method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
    const response = await fetch(`${baseUrl}/mcp/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${masterKey}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, text };
  }

  async function tlsAudit(serverId: string): Promise<Array<{ method: string; serverId: string | null; keyId: string | null; status: string; payload: any }>> {
    const result = await admin('GET', `/audit?serverId=${serverId}&method=admin.server.tls`);
    expect(result.status).toBe(200);
    expect(result.text).not.toContain(headerCanary);
    expect(result.text).not.toContain('audit-canary');
    return result.body.entries;
  }

  it('persists, validates and exposes TLS fields', async () => {
    mkdirSync(rootDir, { recursive: true });
    const config: GatewayConfig = {
      ...baseConfig(rootDir),
      dbPath: join(rootDir, 'gateway.db'),
      bootstrapMasterKey: `mcp_master_${'t'.repeat(48)}`,
    };
    container = createContainer({ config, logger: silent });
    baseUrl = (await container.start()).url;
    masterKey = config.bootstrapMasterKey as string;
    cleanup.push(async () => {
      await container.stop();
      rmSync(rootDir, { recursive: true, force: true });
    });

    // Valid remote HTTPS server with pin + CA persists normalized values.
    const created = await admin('POST', '/servers', {
      name: 'canvas-remote',
      runtime: 'node',
      transport: 'http',
      url: 'https://canvas.lan/api/mcp',
      headers: { Authorization: headerCanary },
      tlsPinSha256: material.selfSigned.pinColon,
      tlsCaFile: material.caFile,
    });
    expect(created.status).toBe(201);
    expect(created.body.server).toMatchObject({
      name: 'canvas-remote',
      tlsPinSha256: material.selfSigned.pinHex,
      tlsCaFile: material.caFile,
    });
    const serverId = created.body.server.id as string;

    // POST create with TLS config is audited with public field names only.
    const createdAudit = await tlsAudit(serverId);
    expect(createdAudit).toHaveLength(1);
    expect(createdAudit[0]).toMatchObject({
      method: 'admin.server.tls',
      serverId,
      status: 'ok',
      payload: { action: 'create', fields: ['tlsPinSha256', 'tlsCaFile'] },
    });
    expect(createdAudit[0]?.keyId).toBeTruthy();

    const listed = await admin('GET', '/servers');
    expect(listed.body.servers.find((server: ServerRecord) => server.id === serverId)).toMatchObject({
      tlsPinSha256: material.selfSigned.pinHex,
      tlsCaFile: material.caFile,
    });

    const inspector = await admin('GET', `/servers/${serverId}/inspector`);
    expect(inspector.status).toBe(200);
    expect(inspector.body.server.tlsPinSha256).toBe(material.selfSigned.pinHex);
    expect(inspector.body.server.tlsCaFile).toBe(material.caFile);

    // Safe update path: PATCH tls fields.
    const patched = await admin('PATCH', `/servers/${serverId}`, { tlsPinSha256: material.caServer.pinHex, tlsCaFile: null });
    expect(patched.status).toBe(200);
    expect(patched.body.server.tlsPinSha256).toBe(material.caServer.pinHex);
    expect(patched.body.server.tlsCaFile).toBeNull();

    const updatedAudit = await tlsAudit(serverId);
    expect(updatedAudit).toHaveLength(2);
    expect(updatedAudit.some((entry) => entry.payload?.action === 'update')).toBe(true);
    const updateEntry = updatedAudit.find((entry) => entry.payload?.action === 'update');
    expect(updateEntry?.payload.fields).toEqual(['tlsPinSha256', 'tlsCaFile']);

    // Invalid pin.
    const badPin = await admin('POST', '/servers', {
      name: 'bad-pin',
      runtime: 'node',
      transport: 'http',
      url: 'https://canvas.lan/api/mcp',
      tlsPinSha256: 'not-a-valid-pin',
    });
    expect(badPin.status).toBe(400);
    expect(badPin.body.error.code).toBe(ErrorCodes.INVALID_PARAMS);

    // Missing / non-PEM / relative CA path.
    const notCert = join(material.dir, 'not-a-cert.pem');
    for (const caFile of [join(material.dir, 'missing.pem'), notCert, 'relative/ca.pem']) {
      const badCa = await admin('POST', '/servers', {
        name: 'bad-ca',
        runtime: 'node',
        transport: 'http',
        url: 'https://canvas.lan/api/mcp',
        tlsCaFile: caFile,
      });
      expect(badCa.status).toBe(400);
    }

    // TLS options rejected for stdio and non-https URLs.
    const stdioWithPin = await admin('POST', '/servers', {
      name: 'stdio-pin',
      runtime: 'node',
      transport: 'stdio',
      command: process.execPath,
      args: ['tests/fixtures/mcp-echo-server.mjs'],
      tlsPinSha256: material.selfSigned.pinHex,
    });
    expect(stdioWithPin.status).toBe(400);

    const httpWithPin = await admin('POST', '/servers', {
      name: 'http-pin',
      runtime: 'node',
      transport: 'http',
      url: 'http://127.0.0.1:9999/mcp',
      tlsPinSha256: material.selfSigned.pinHex,
    });
    expect(httpWithPin.status).toBe(400);

    // Invalid PATCH fails closed, leaves the record unchanged and records no audit row.
    const badPatch = await admin('PATCH', `/servers/${serverId}`, { tlsPinSha256: 'bad' });
    expect(badPatch.status).toBe(400);
    const after = await admin('GET', `/servers/${serverId}/inspector`);
    expect(after.body.server.tlsPinSha256).toBe(material.caServer.pinHex);
    expect(await tlsAudit(serverId)).toHaveLength(2);

    // PATCH clear is audited as a clear and does not leak the header canary.
    const cleared = await admin('PATCH', `/servers/${serverId}`, { tlsPinSha256: null, tlsCaFile: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.server.tlsPinSha256).toBeNull();
    expect(cleared.body.server.tlsCaFile).toBeNull();

    const clearedAudit = await tlsAudit(serverId);
    expect(clearedAudit).toHaveLength(3);
    expect(clearedAudit.some((entry) => entry.payload?.action === 'clear')).toBe(true);
    const clearEntry = clearedAudit.find((entry) => entry.payload?.action === 'clear');
    expect(clearEntry).toMatchObject({
      method: 'admin.server.tls',
      serverId,
      status: 'ok',
      payload: { action: 'clear', fields: ['tlsPinSha256', 'tlsCaFile'] },
    });
    expect(JSON.stringify(clearedAudit)).not.toContain('audit-canary');
    expect(JSON.stringify(clearedAudit)).not.toContain(headerCanary);

    await container.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }, 30_000);
});
