import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GatewayError, ErrorCodes } from '../core/errors.js';
import { createLogger, type Logger } from '../core/logger.js';
import type { GatewayConfig } from '../core/config.js';
import type {
  CatalogRepository,
  McpClient,
  RawToolDefinition,
  SubServerLogLine,
  Supervisor,
  VaultService,
} from '../core/ports.js';
import type { CredentialRef } from '../core/types.js';
import type { ServerRecord, ServerStatus, ToolDescriptor } from '../core/types.js';
import { HttpMcpClient } from './transport/http.js';
import { StdioMcpClient } from './transport/stdio.js';

const MAX_LOG_LINES = 500;

interface ManagedServer {
  record: ServerRecord;
  client: McpClient | null;
  logs: SubServerLogLine[];
}

export interface ProfileRuntimeConfig {
  env: Record<string, string>;
  headers: Record<string, string>;
  credentialRefs?: CredentialRef[];
}

export interface SupervisorOptions {
  repository: CatalogRepository;
  config: GatewayConfig;
  vault?: VaultService;
  /** Resolves attached configuration profiles (env/headers/envFile) per server. */
  profileResolver?: (serverId: string) => ProfileRuntimeConfig | Promise<ProfileRuntimeConfig>;
  /** Resolves external password-manager references at process start. */
  credentialResolver?: (refs: CredentialRef[]) => Promise<Record<string, string>>;
  /**
   * Built-in, in-process MCP clients (v0.9 computer use). Returning a client
   * skips process spawn / HTTP transport for that server; null means "use the
   * normal transport for this record".
   */
  clientFactory?: (record: ServerRecord) => McpClient | null;
  logger?: Logger;
}

/**
 * Owns the lifecycle of every sub-server process: spawn, MCP handshake,
 * tool discovery, restart, log ring buffers and status transitions.
 */
export class DefaultSupervisor implements Supervisor {
  private readonly managed = new Map<string, ManagedServer>();
  private readonly starting = new Map<string, Promise<ServerRecord>>();
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly logListeners = new Set<(line: SubServerLogLine & { serverId: string }) => void>();
  private readonly logger: Logger;

  constructor(private readonly options: SupervisorOptions) {
    this.logger = options.logger ?? createLogger('supervisor');
  }

  async start(serverId: string): Promise<ServerRecord> {
    const stopping = this.stopping.get(serverId);
    if (stopping) {
      await stopping;
      return this.start(serverId);
    }
    const inflight = this.starting.get(serverId);
    if (inflight) return inflight;

    const promise = this.doStart(serverId).finally(() => this.starting.delete(serverId));
    this.starting.set(serverId, promise);
    return promise;
  }

  private async doStart(serverId: string): Promise<ServerRecord> {
    const existing = this.managed.get(serverId);
    if (existing?.client && existing.record.status === 'running') return existing.record;

    const record = this.options.repository.getServer(serverId);
    if (!record) throw new GatewayError(ErrorCodes.INVALID_PARAMS, `Unknown server '${serverId}'`);

    this.updateStatus(record.id, 'starting', { lastError: null });
    const managed: ManagedServer = {
      record: { ...record, status: 'starting' },
      client: null,
      logs: existing?.logs ?? [],
    };
    this.managed.set(serverId, managed);
    this.pushLog(serverId, 'system', `starting server '${record.name}' (${record.runtime}/${record.transport})`);

    try {
      const client = await this.createClient(record, (line) => this.pushLog(serverId, line.stream, line.line));
      managed.client = client;
      this.pushLog(serverId, 'system', 'performing MCP initialize handshake');
      const info = await client.initialize();
      this.pushLog(serverId, 'system', `initialized ${info.serverInfo.name}@${info.serverInfo.version} (protocol ${info.protocolVersion})`);

      const rawTools = await client.listTools();
      const tools = this.toDescriptors(record, rawTools);
      this.options.repository.upsertTools(serverId, tools);
      this.pushLog(serverId, 'system', `discovered ${tools.length} tool(s)`);

      await this.discoverExtras(serverId, client, info);

      const pid = client instanceof StdioMcpClient ? (client.pid ?? null) : null;
      const updated = this.updateStatus(serverId, 'running', { pid, lastError: null });
      this.logger.info('sub-server started', { serverId, name: record.name, tools: tools.length, pid });
      return updated ?? managed.record;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.pushLog(serverId, 'system', `start failed: ${message}`);
      this.logger.error('sub-server start failed', { serverId, error: message });
      try {
        await managed.client?.close();
      } catch {
        /* ignore */
      }
      managed.client = null;
      this.updateStatus(serverId, 'failed', { lastError: message });
      throw error instanceof GatewayError ? error : new GatewayError(ErrorCodes.UPSTREAM_ERROR, message, { cause: error });
    }
  }

  /**
   * Resolve attached configuration profiles for a server, including external
   * password-manager references (Vaultwarden / 1Password) that are fetched at
   * process start rather than stored in the gateway database.
   */
  private async resolveProfileRuntime(
    record: ServerRecord,
  ): Promise<{ env: Record<string, string>; headers: Record<string, string> }> {
    const profile = await this.options.profileResolver?.(record.id);
    const env: Record<string, string> = { ...(profile?.env ?? {}) };
    const headers: Record<string, string> = { ...(profile?.headers ?? {}) };
    const credentialRefs = profile?.credentialRefs ?? [];
    if (credentialRefs.length > 0) {
      if (!this.options.credentialResolver) {
        throw new GatewayError(
          ErrorCodes.INVALID_PARAMS,
          'Configuration profiles reference external credentials but no credential provider is wired',
        );
      }
      const resolved = await this.options.credentialResolver(credentialRefs);
      for (const ref of credentialRefs) {
        // Providers may key results by plain env/header name; prefer the
        // target-qualified key so env and header refs with the same name stay distinct.
        const value = resolved[`${ref.target}:${ref.key}`] ?? resolved[ref.key];
        if (value === undefined) {
          throw new GatewayError(ErrorCodes.INVALID_PARAMS, `Could not resolve ${ref.provider} credential for ${ref.key}`);
        }
        if (ref.target === 'header') headers[ref.key] = value;
        else env[ref.key] = value;
      }
      this.pushLog(record.id, 'system', `resolved ${credentialRefs.length} external credential reference(s)`);
    }
    return { env, headers };
  }

  private async createClient(record: ServerRecord, onLog: (line: SubServerLogLine) => void): Promise<McpClient> {
    // Built-in integrations (v0.9 computer use) provide their own in-process
    // client: no spawn, no remote transport, no token persisted on the record.
    const builtin = this.options.clientFactory?.(record) ?? null;
    if (builtin) {
      this.pushLog(record.id, 'system', `using built-in client for '${record.name}'`);
      return builtin;
    }
    const profileRuntime = await this.resolveProfileRuntime(record);
    const profileHeaders = profileRuntime.headers;
    if (record.transport === 'stdio') {
      if (!record.command) throw new GatewayError(ErrorCodes.INVALID_PARAMS, `Server '${record.name}' has no command`);
      const env: Record<string, string> = { ...profileRuntime.env };
      if (record.envFile) {
        Object.assign(env, readEnvFile(record.envFile));
        this.pushLog(record.id, 'system', `loaded env file ${record.envFile}`);
      }
      Object.assign(env, record.env);
      const requiredSecrets = record.manifest?.required_secrets ?? [];
      if (requiredSecrets.length > 0 && this.options.vault) {
        Object.assign(env, this.options.vault.resolveSecrets(requiredSecrets));
      }
      applySocialProxyOverride(record.name, this.options.config.dataDir, env);
      const client = new StdioMcpClient({
        serverId: record.id,
        command: record.command,
        args: record.args,
        cwd: record.workDir ?? undefined,
        env,
        onLog,
        requestTimeoutMs: this.options.config.defaultToolTimeoutMs,
      });
      return client.start();
    }

    if (!record.url) throw new GatewayError(ErrorCodes.INVALID_PARAMS, `Server '${record.name}' has no url`);
    const client = new HttpMcpClient({
      serverId: record.id,
      url: record.url,
      headers: { ...profileHeaders, ...(record.headers ?? {}) },
      requestTimeoutMs: this.options.config.defaultToolTimeoutMs,
      tlsPinSha256: record.tlsPinSha256 ?? null,
      tlsCaFile: record.tlsCaFile ?? null,
    });
    return client;
  }

  /** Best-effort discovery of prompts/resources/instructions; failures are logged. */
  private async discoverExtras(
    serverId: string,
    client: McpClient,
    info: { capabilities: Record<string, unknown>; instructions?: string | null },
  ): Promise<void> {
    let prompts: import('../core/types.js').PromptDescriptor[] = [];
    let resources: import('../core/types.js').ResourceDescriptor[] = [];
    if (typeof client.listPrompts === 'function') {
      try {
        const raw = await client.listPrompts();
        prompts = raw.map((prompt) => ({
          name: prompt.name,
          description: prompt.description ?? '',
          arguments: prompt.arguments ?? [],
        }));
      } catch (error) {
        this.pushLog(serverId, 'system', `prompts/list unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (typeof client.listResources === 'function') {
      try {
        const raw = await client.listResources();
        resources = raw.map((resource) => ({
          uri: resource.uri,
          name: resource.name,
          description: resource.description ?? '',
          mimeType: resource.mimeType ?? null,
        }));
      } catch (error) {
        this.pushLog(serverId, 'system', `resources/list unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.options.repository.updateDiscovery(serverId, {
      capabilities: info.capabilities,
      instructions: info.instructions ?? null,
      prompts,
      resources,
    });
    this.pushLog(serverId, 'system', `discovered ${prompts.length} prompt(s), ${resources.length} resource(s)`);
  }

  private toDescriptors(record: ServerRecord, rawTools: RawToolDefinition[]): ToolDescriptor[] {
    const highPrivilege = new Set(record.highPrivilegeTools);
    return rawTools.map((tool) => ({
      id: `${record.id}:${tool.name}`,
      name: tool.name,
      description: tool.description,
      serverId: record.id,
      inputSchema: tool.inputSchema,
      highPrivilege: highPrivilege.has(tool.name),
      tags: [],
    }));
  }

  async stop(serverId: string): Promise<void> {
    const inflight = this.stopping.get(serverId);
    if (inflight) return inflight;
    const promise = this.doStop(serverId).finally(() => this.stopping.delete(serverId));
    this.stopping.set(serverId, promise);
    return promise;
  }

  private async doStop(serverId: string): Promise<void> {
    // A request may be starting this server while an operator stops it. Wait
    // until that start settles before closing its client; starts arriving while
    // this stop is in progress wait for it rather than spawning a second client.
    const starting = this.starting.get(serverId);
    if (starting) {
      try { await starting; } catch { /* a failed start still needs cleanup */ }
    }
    const managed = this.managed.get(serverId);
    const record = managed?.record ?? this.options.repository.getServer(serverId);
    if (!record) throw new GatewayError(ErrorCodes.INVALID_PARAMS, `Unknown server '${serverId}'`);

    this.updateStatus(serverId, 'stopping');
    if (managed?.client) {
      try {
        await managed.client.close();
      } catch (error) {
        this.logger.warn('error closing sub-server client', { serverId, error: String(error) });
      }
      managed.client = null;
    }
    if (managed) this.pushLog(serverId, 'system', 'server stopped');
    this.updateStatus(serverId, 'stopped', { pid: null });
  }

  async restart(serverId: string): Promise<ServerRecord> {
    await this.stop(serverId);
    return this.start(serverId);
  }

  status(serverId: string): ServerStatus {
    const managed = this.managed.get(serverId);
    if (managed) return managed.record.status;
    return this.options.repository.getServer(serverId)?.status ?? 'stopped';
  }

  client(serverId: string): McpClient | null {
    const managed = this.managed.get(serverId);
    if (!managed || managed.record.status !== 'running') return null;
    return managed.client;
  }

  logs(serverId: string, limit = 200): SubServerLogLine[] {
    const managed = this.managed.get(serverId);
    if (!managed) return [];
    return managed.logs.slice(Math.max(0, managed.logs.length - limit));
  }

  subscribeLogs(
    serverId: string | null,
    listener: (line: SubServerLogLine & { serverId: string }) => void,
  ): () => void {
    const wrapped = (line: SubServerLogLine & { serverId: string }): void => {
      if (serverId === null || line.serverId === serverId) listener(line);
    };
    this.logListeners.add(wrapped);
    return () => this.logListeners.delete(wrapped);
  }

  list(): ServerRecord[] {
    return this.options.repository.listServers();
  }

  async shutdown(): Promise<void> {
    const ids = this.options.repository.listServers().map((s) => s.id);
    await Promise.allSettled(ids.map((id) => this.stop(id)));
  }

  private updateStatus(serverId: string, status: ServerStatus, patch: Partial<ServerRecord> = {}): ServerRecord | null {
    const managed = this.managed.get(serverId);
    this.options.repository.setServerStatus(serverId, status, patch);
    const refreshed = this.options.repository.getServer(serverId);
    if (managed && refreshed) {
      managed.record = { ...refreshed, status };
      managed.record = refreshed;
    }
    return refreshed;
  }

  private pushLog(serverId: string, stream: SubServerLogLine['stream'], line: string): void {
    const managed = this.managed.get(serverId);
    if (!managed) return;
    const entry: SubServerLogLine = { ts: new Date().toISOString(), stream, line };
    managed.logs.push(entry);
    if (managed.logs.length > MAX_LOG_LINES) managed.logs.splice(0, managed.logs.length - MAX_LOG_LINES);
    for (const listener of this.logListeners) {
      try {
        listener({ ...entry, serverId });
      } catch {
        /* listener isolation */
      }
    }
  }
}


/**
 * Parses a simple `KEY=VALUE` env file (comments and blank lines ignored,
 * optional `export ` prefix and single/double quotes supported). Values are
 * returned only to the spawned child process and are never logged.
 */
/** The Instagram settings page is authoritative for the two Instagram processes. */
export function applySocialProxyOverride(name: string, dataDir: string, env: Record<string, string>): void {
  if (name !== 'instagram' && name !== 'social-watchers') return;
  const path = join(dataDir, 'secrets', 'instagram.env');
  if (!existsSync(path)) return;
  const settings = readEnvFile(path);
  if (Object.prototype.hasOwnProperty.call(settings, 'IG_PROXY')) env.IG_PROXY = settings.IG_PROXY ?? '';
}

export function readEnvFile(path: string): Record<string, string> {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new GatewayError(ErrorCodes.INVALID_PARAMS, `Unable to read env file: ${path}`, { cause: error });
  }
  const env: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed);
    if (!match) continue;
    const key = match[1] as string;
    let value = (match[2] as string).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}
