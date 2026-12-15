/**
 * Shared domain contracts for the MCP Gateway.
 *
 * Every module (rbac, catalog, gateway, delegation, vault, git_engine, ui)
 * depends on these types. Keep them stable and additive.
 */

// ---------------------------------------------------------------------------
// JSON-RPC 2.0
// ---------------------------------------------------------------------------

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

/** MCP / gateway notification (no id, no response). */
export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

// ---------------------------------------------------------------------------
// JSON Schema (subset used by guardrails + tool input schemas)
// ---------------------------------------------------------------------------

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  additionalProperties?: boolean | JsonSchema;
  description?: string;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// API keys & RBAC
// ---------------------------------------------------------------------------

export type KeyType = 'agent' | 'dev' | 'sub' | 'sup' | 'master';

export const KEY_PREFIX_BY_TYPE: Record<KeyType, string> = {
  agent: 'mcp_ag_',
  dev: 'mcp_dev_',
  sub: 'mcp_sub_',
  sup: 'mcp_sup_',
  master: 'mcp_master_',
};

export const KEY_TYPES: readonly KeyType[] = ['agent', 'dev', 'sub', 'sup', 'master'];

export type GuardrailKind = 'regex_applied_to_arguments' | 'json_schema';

export interface ToolGuardrail {
  /** Tool this rule applies to; omitted/null means every tool of the granted server. */
  tool?: string | null;
  kind: GuardrailKind;
  /** Regex source (for `regex_applied_to_arguments`). */
  pattern?: string;
  /** Regex flags, default "i". */
  flags?: string;
  /** If true the pattern must match; if false (default) a match is a denial. */
  mustMatch?: boolean;
  /** JSON Schema applied to tool arguments (for `json_schema`). */
  schema?: JsonSchema;
  message?: string;
}

export interface ServerGrant {
  serverId: string;
  /**
   * Tool whitelist. `null`/omitted = every non-high-privilege tool of the server.
   * `[]` = no tools granted.
   */
  tools?: string[] | null;
  /** High-privilege tool ids explicitly granted for this server. */
  highPrivilegeTools?: string[] | null;
  /** Argument guardrails applied to calls made under this grant. */
  guardrails?: ToolGuardrail[];
  /** Temporarily pause the whole server grant without deleting it. */
  paused?: boolean;
  /** Individual tool ids temporarily paused within this grant. */
  pausedTools?: string[] | null;
}

export interface ApiKeyRecord {
  id: string;
  name: string;
  keyType: KeyType;
  keyHash: string;
  /** First characters of the plaintext key, safe to display (e.g. `mcp_ag_ab12`). */
  keyPrefix: string;
  serverGrants: ServerGrant[];
  delegationAllowed: boolean;
  /** Whether this key may request transient scope escalation. */
  escalationAllowed: boolean;
  expiresAt: string | null;
  revokedAt: string | null;
  /** When set the key is paused: authentication is refused until resumed. */
  pausedAt: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  metadata: Record<string, unknown>;
}

/** Key context attached to an authenticated request (never contains the plaintext key). */
export type AuthenticatedKey = Omit<ApiKeyRecord, 'keyHash'> & {
  /** Plaintext key, only available on the request that presented it. */
  plaintext?: string;
};

export interface KeySummary {
  id: string;
  name: string;
  keyType: KeyType;
  keyPrefix: string;
  serverGrants: ServerGrant[];
  delegationAllowed: boolean;
  escalationAllowed: boolean;
  expiresAt: string | null;
  revokedAt: string | null;
  pausedAt: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface CreateKeyInput {
  name: string;
  keyType: KeyType;
  serverGrants?: ServerGrant[];
  delegationAllowed?: boolean;
  escalationAllowed?: boolean;
  /** ISO timestamp or relative duration in seconds. */
  expiresInSeconds?: number | null;
  expiresAt?: string | null;
  metadata?: Record<string, unknown>;
}

export interface IssuedKey {
  key: AuthenticatedKey;
  /** Full plaintext key. Shown exactly once at creation time. */
  plaintext: string;
}

export type PolicyDenialReason =
  | 'SERVER_NOT_PERMITTED'
  | 'TOOL_NOT_PERMITTED'
  | 'HIGH_PRIVILEGE_RESTRICTION'
  | 'GUARDRAIL_VIOLATION'
  | 'DELEGATION_NOT_PERMITTED'
  | 'ESCALATION_NOT_PERMITTED'
  | 'KEY_REVOKED'
  | 'KEY_EXPIRED'
  | 'KEY_PAUSED'
  | 'SERVER_PAUSED'
  | 'TOOL_PAUSED'
  | 'COMPUTER_USE_PAUSED'
  | 'COMPUTER_PAUSED';

export interface AuthorizationDecision {
  allowed: boolean;
  reason?: PolicyDenialReason;
  /** Human-readable detail (not exposed verbatim to agents for invisible denials). */
  detail?: string;
  ticketId?: string;
}

// ---------------------------------------------------------------------------
// Servers & catalog
// ---------------------------------------------------------------------------

export type RuntimeKind = 'node' | 'python' | 'binary' | 'remote-agent';
export type TransportKind = 'stdio' | 'http' | 'sse' | 'websocket';
export type ServerStatus = 'stopped' | 'starting' | 'running' | 'degraded' | 'failed' | 'stopping';

/** `mcp-manifest.json` produced by sub-server repositories. */
export interface ServerManifest {
  name: string;
  version: string;
  runtime: string;
  build_command?: string;
  start_command?: string;
  environment?: Record<string, string>;
  required_secrets?: string[];
  capabilities?: {
    high_privilege_tools?: string[];
    delegation_supported?: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface ServerRecord {
  id: string;
  name: string;
  runtime: RuntimeKind;
  transport: TransportKind;
  status: ServerStatus;
  command: string | null;
  args: string[];
  url: string | null;
  env: Record<string, string>;
  /** HTTP auth headers for remote transports (values only in DB/local, never exposed by discovery). */
  headers?: Record<string, string>;
  /** Optional pinned leaf-certificate DER SHA-256 (canonical 64 lowercase hex) for remote HTTPS servers. */
  tlsPinSha256?: string | null;
  /** Optional absolute path to a PEM CA bundle for remote HTTPS servers. */
  tlsCaFile?: string | null;
  manifest: ServerManifest | null;
  highPrivilegeTools: string[];
  delegationSupported: boolean;
  sourceUrl: string | null;
  workDir: string | null;
  /** Optional env file (KEY=VALUE lines) read at start; values are never persisted. */
  envFile?: string | null;
  /** Tools that require an approved escalation ticket before execution. */
  approvalRequiredTools?: string[];
  /** Config profiles applied to this server (merged into env/headers at start). */
  configProfileIds?: string[];
  /** MCP capabilities advertised by the sub-server (from initialize). */
  capabilities?: Record<string, unknown>;
  /** Optional server instructions returned by initialize. */
  instructions?: string | null;
  /** MCP prompts discovered from the sub-server. */
  prompts?: PromptDescriptor[];
  /** MCP resources discovered from the sub-server. */
  resources?: ResourceDescriptor[];
  lastError: string | null;
  pid: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface PromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface PromptDescriptor {
  name: string;
  description: string;
  arguments: PromptArgument[];
}

export interface ResourceDescriptor {
  uri: string;
  name: string;
  description: string;
  mimeType: string | null;
}

export interface ResourceTemplateDescriptor {
  uriTemplate: string;
  name: string;
  description: string;
  mimeType: string | null;
}

export interface ToolDescriptor {
  /** Globally unique id: `${serverId}:${name}`. */
  id: string;
  name: string;
  description: string;
  serverId: string;
  inputSchema: JsonSchema;
  highPrivilege: boolean;
  tags: string[];
}

export interface ToolSearchResult {
  tools: Array<{
    id: string;
    name: string;
    /** Present only when the exposed name differs from the upstream bare name. */
    upstream_name?: string;
    description: string;
    server_id: string;
    score: number;
  }>;
  total: number;
  censored: true;
}

export interface PermittedServerSummary {
  id: string;
  name: string;
  runtime: RuntimeKind;
  status: ServerStatus;
  delegation_supported: boolean;
  tool_count: number;
}

// ---------------------------------------------------------------------------
// Delegation / observer pattern
// ---------------------------------------------------------------------------

export interface DelegationTarget {
  id: string;
  name: string;
  url: string;
  protocol: 'http' | 'mcp';
  /** Name of the vault secret holding the bearer token, if any. */
  authSecretName?: string | null;
  timeoutMs: number;
}

export interface DelegationRequest {
  targetId: string;
  payload: unknown;
  mode?: 'delegate' | 'observe_and_verify';
}

export interface DelegationResult {
  targetId: string;
  status: 'approved' | 'denied' | 'error';
  verdict: string | null;
  approvalToken: string | null;
  output: unknown;
  latencyMs: number;
  depth: number;
  traceId: string;
}

// ---------------------------------------------------------------------------
// Audit / escalations
// ---------------------------------------------------------------------------

export type AuditStatus = 'ok' | 'error' | 'denied';

export interface AuditEntry {
  id: number;
  ts: string;
  requestId: string | null;
  keyId: string | null;
  method: string;
  serverId: string | null;
  toolId: string | null;
  status: AuditStatus;
  latencyMs: number;
  errorCode: number | null;
  delegationDepth: number;
  parentId: number | null;
  payload: unknown;
}

export type EscalationStatus = 'pending' | 'approved' | 'denied' | 'expired';

/** `scope` = transient privilege escalation; `tool_approval` = gated tool execution. */
export type EscalationTicketType = 'scope' | 'tool_approval';

export interface EscalationTicket {
  id: string;
  ticketId: string;
  keyId: string;
  toolId: string | null;
  serverId: string | null;
  reason: string;
  requestPayload: unknown;
  status: EscalationStatus;
  ticketType?: EscalationTicketType;
  /** Arguments captured for a gated tool call (executed only after approval). */
  toolArguments?: unknown;
  /** Result of the approved execution (may be a delivery path; never a secret value). */
  result?: unknown;
  consumedAt?: string | null;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  note: string | null;
}

// ---------------------------------------------------------------------------
// Vault
// ---------------------------------------------------------------------------

export interface VaultSecretMetadata {
  name: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Gateway principal / request context
// ---------------------------------------------------------------------------

export interface RequestContext {
  requestId: string;
  key: AuthenticatedKey | null;
  delegationDepth: number;
  parentAuditId: number | null;
  /** Resolved per-request metadata from HTTP headers. */
  headers: Record<string, string>;
  clientIp: string | null;
}


// ---------------------------------------------------------------------------
// v0.2 — plugin catalog (GitHub / private repos)
// ---------------------------------------------------------------------------

export type CatalogSourceKind = 'dsh-umbrella' | 'github-repo' | 'catalog-json';

export interface CatalogSource {
  id: string;
  label: string;
  kind: CatalogSourceKind;
  /** Repository URL (https) or raw catalog JSON URL for `catalog-json`. */
  repoUrl: string;
  ref: string | null;
  subpath: string | null;
  /** Name of the AES-256 vault secret holding the API/clone token. */
  tokenSecretName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CatalogEntry {
  id: string;
  sourceId: string;
  name: string;
  repoUrl: string;
  ref: string | null;
  /** Entry file inside the repository (e.g. `brain-mcp.js`). */
  entry: string | null;
  kind: 'mcp' | 'bundle';
  serverName: string | null;
  description: string | null;
  installCommand: string | null;
  supported: boolean;
  unsupportedReason: string | null;
  installedServerId: string | null;
}

export interface InstallTestResult {
  ok: boolean;
  toolCount: number;
  tools: string[];
  latencyMs: number;
  error: string | null;
}

export interface CatalogInstallResult {
  server: ServerRecord;
  test: InstallTestResult | null;
  buildLogTail: string[];
}

// ---------------------------------------------------------------------------
// v0.2 — local harness discovery (Claude / opencode / OpenMausBot / generic)
// ---------------------------------------------------------------------------

export interface HarnessSourceInfo {
  id: string;
  label: string;
  configPath: string;
  exists: boolean;
  serverCount: number;
}

export type HarnessTransport = 'stdio' | 'http' | 'sse' | 'websocket';

export interface HarnessEntry {
  id: string;
  harness: string;
  name: string;
  transport: HarnessTransport;
  command: string | null;
  args: string[];
  url: string | null;
  /** Env variable NAMES only — values are never returned by discovery. */
  envKeys: string[];
  /** Optional env file the harness loads (values stay on disk). */
  envFile: string | null;
  /** Header NAMES only for remote transports. */
  headerKeys: string[];
  enabled: boolean;
}

export interface HarnessScanResult {
  sources: HarnessSourceInfo[];
  entries: HarnessEntry[];
  errors: Array<{ harness: string; error: string }>;
}

export interface HarnessImportInput {
  harness: string;
  name: string;
  transport?: HarnessTransport;
  command?: string | null;
  args?: string[];
  url?: string | null;
  env?: Record<string, string>;
  envFile?: string | null;
  headers?: Record<string, string>;
  highPrivilegeTools?: string[];
  approvalRequiredTools?: string[];
}


// ---------------------------------------------------------------------------
// v0.4 — update tracking & reusable configuration profiles
// ---------------------------------------------------------------------------

export type UpdateStatus = 'unknown' | 'up-to-date' | 'update-available' | 'error';

export interface ServerSourceInfo {
  serverId: string;
  sourceKind: 'catalog' | 'git' | 'local';
  catalogSourceId: string | null;
  catalogEntryId: string | null;
  repoUrl: string | null;
  requestedRef: string | null;
  installedCommit: string | null;
  installedVersion: string | null;
  latestCommit: string | null;
  latestVersion: string | null;
  latestRef: string | null;
  updateAvailable: boolean;
  checkedAt: string | null;
  checkError: string | null;
  changelogUrl: string | null;
}

export interface UpdateCheckResult {
  serverId: string;
  serverName: string;
  status: UpdateStatus;
  updateAvailable: boolean;
  fromVersion: string | null;
  toVersion: string | null;
  fromCommit: string | null;
  toCommit: string | null;
  latestRef: string | null;
  checkedAt: string;
  error: string | null;
}

export interface ServerUpdateResult {
  server: ServerRecord;
  before: { version: string | null; commit: string | null };
  after: { version: string | null; commit: string | null };
  test: InstallTestResult | null;
  changed: boolean;
}

/**
 * A configuration/credential value stored entirely in the gateway's AES-256 vault.
 * `encrypted` values are profile-owned secrets; `vault-ref` points at an existing
 * named secret from the Vault page. Values are never returned by the API.
 */
export interface ConfigProfileValue {
  key: string;
  source: 'encrypted' | 'vault-ref' | 'credential-ref';
  /** Vault secret name when source is `vault-ref`. */
  ref: string | null;
  /** Credential provider + item reference when source is `credential-ref`. */
  provider?: CredentialProviderId;
  itemId?: string;
  field?: string | null;
}

export interface ConfigProfile {
  id: string;
  name: string;
  description: string | null;
  /** Environment variable names and where their encrypted values live. */
  entries: ConfigProfileValue[];
  /** HTTP header names and their encrypted value references. */
  headers: ConfigProfileValue[];
  createdAt: string;
  updatedAt: string;
}

export interface ConfigProfileInputValue {
  key: string;
  /** New plaintext value: encrypted into the gateway vault. Never returned. */
  value?: string;
  /** Reference to an existing gateway vault secret by name. */
  secretRef?: string;
  /** Reference to an item in an external password manager (Vaultwarden/1Password). */
  credentialRef?: {
    provider: CredentialProviderId;
    itemId: string;
    field?: string | null;
  };
}

export interface ConfigProfileInput {
  name: string;
  description?: string | null;
  entries?: ConfigProfileInputValue[];
  headers?: ConfigProfileInputValue[];
}

export interface ConfigProfileSummary extends ConfigProfile {
  attachedServerIds: string[];
}

export interface ConfigProfileApplyResult {
  serverId: string;
  serverName: string;
  applied: boolean;
  restarted: boolean;
  test: InstallTestResult | null;
  error: string | null;
}


// ---------------------------------------------------------------------------
// v0.5 — server inspector (full per-server view: tools/prompts/resources,
// encrypted configuration, update info, activity and credential reveal)
// ---------------------------------------------------------------------------

export interface InspectorEnvEntry {
  key: string;
  /** Masked entries can be revealed through the audited reveal endpoint. */
  masked: boolean;
  value: string | null;
  source: 'server' | 'header';
}

export interface InspectorProfileEntry {
  key: string;
  source: 'encrypted' | 'vault-ref' | 'credential-ref';
  ref: string | null;
  /** External password-manager reference (source `credential-ref`). */
  provider?: string;
  itemId?: string;
  field?: string | null;
}

export interface InspectorProfile {
  id: string;
  name: string;
  description: string | null;
  entries: InspectorProfileEntry[];
  headers: InspectorProfileEntry[];
}

export interface ServerUsageStats {
  total: number;
  ok: number;
  error: number;
  denied: number;
  errorRate: number;
  lastUsedAt: string | null;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  distinctKeys: number;
  toolUsage: Array<{ toolId: string; name: string; count: number; lastUsedAt: string | null; avgLatencyMs: number }>;
}

export interface ServerKeyUsage {
  keyId: string;
  keyName: string;
  keyPrefix: string;
  keyType: string;
  count: number;
  lastUsedAt: string | null;
}

export interface ServerInspectorOverview {
  server: ServerRecord;
  source: ServerSourceInfo | null;
  tools: ToolDescriptor[];
  prompts: PromptDescriptor[];
  resources: ResourceDescriptor[];
  config: {
    env: InspectorEnvEntry[];
    headers: InspectorEnvEntry[];
    profiles: InspectorProfile[];
    vaultRefs: string[];
  };
  stats: ServerUsageStats;
  keysUsed: ServerKeyUsage[];
  activity: AuditEntry[];
}

export interface ServerActivityPage {
  summary: ServerUsageStats;
  entries: AuditEntry[];
  total: number;
}


// ---------------------------------------------------------------------------
// v0.6 — first-run onboarding, settings and password-encrypted backups
// ---------------------------------------------------------------------------

export interface SetupStatus {
  setupRequired: boolean;
  /** Present when a backup restore is possible during first-run setup. */
  restoreSupported: boolean;
}

export interface BackupMetadata {
  id: string;
  fileName: string;
  createdAt: string;
  sizeBytes: number;
  gatewayVersion: string;
  includeAudit: boolean;
  counts: {
    users: number;
    keys: number;
    servers: number;
    tools: number;
    profiles: number;
    catalogSources: number;
    secrets: number;
    auditEntries: number;
  };
}

export interface RestoreResult {
  usersRestored: number;
  keysRestored: number;
  serversRestored: number;
  toolsRestored: number;
  profilesRestored: number;
  catalogSourcesRestored: number;
  secretsRestored: number;
  auditEntriesRestored: number;
  /** Servers whose checked-out code is missing after restore (reinstall needed). */
  reinstallRequired: Array<{ serverId: string; name: string }>;
}

/** Envelope stored on disk / downloaded; all payload material is encrypted. */
export interface BackupEnvelope {
  format: 'mcp-gateway-backup';
  version: 1;
  createdAt: string;
  gatewayVersion: string;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; saltB64: string };
  cipher: { name: 'aes-256-gcm'; ivB64: string; tagB64: string; dataB64: string };
}

export interface GatewaySettingsInfo {
  version: string;
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  reposDir: string;
  uiDistDir: string;
  vaultEnabled: boolean;
  gitImportEnabled: boolean;
  gitImportAllowedPrefixes: string[];
  delegationMaxDepth: number;
  autostart: string;
  logLevel: string;
  uiUsername: string | null;
  userCount: number;
  sessionCount: number;
  setupRequired: boolean;
}


// ---------------------------------------------------------------------------
// v0.7 — credential providers (Vaultwarden default, 1Password option)
// ---------------------------------------------------------------------------

export type CredentialProviderId = 'vaultwarden' | 'onepassword' | 'gateway';

export interface CredentialFieldSpec {
  key: string;
  label: string;
  secret: boolean;
  required: boolean;
  placeholder?: string;
  hint?: string;
}

export interface CredentialProviderDescriptor {
  id: CredentialProviderId;
  name: string;
  description: string;
  fields: CredentialFieldSpec[];
  docsHint: string;
}

export type CredentialProviderState = 'connected' | 'not-configured' | 'error' | 'unavailable';

export interface CredentialProviderStatus {
  id: CredentialProviderId;
  name: string;
  kind: 'password-manager' | 'builtin';
  configured: boolean;
  isDefault: boolean;
  available: boolean;
  state: CredentialProviderState;
  message: string;
  details: Record<string, unknown>;
}

export interface CredentialItem {
  provider: CredentialProviderId;
  /** Provider-specific opaque id (Vaultwarden alias/name, 1Password item id, vault secret name). */
  id: string;
  name: string;
  username: string | null;
  category: string | null;
  urls: string[];
  fields: string[];
}

export interface CredentialItemQuery {
  search?: string;
  limit?: number;
}

export interface CredentialRevealResult {
  provider: CredentialProviderId;
  itemId: string;
  field: string | null;
  value: string;
}

export interface CredentialRef {
  /** Env var / header name the resolved value is injected under. */
  key: string;
  target: 'env' | 'header';
  provider: CredentialProviderId;
  itemId: string;
  field?: string | null;
}


// ---------------------------------------------------------------------------
// v0.8 — RBAC key detail: rename, pause access, per-key activity
// ---------------------------------------------------------------------------

export interface UpdateKeyInput {
  name?: string;
  paused?: boolean;
  serverGrants?: ServerGrant[];
  expiresAt?: string | null;
}

export interface KeyGrantToolView {
  name: string;
  description: string;
  highPrivilege: boolean;
  approvalRequired: boolean;
  /** Included in the key's tool whitelist for this server. */
  granted: boolean;
  /** Temporarily paused inside this grant. */
  paused: boolean;
  /** Present on the server and callable. */
  available: boolean;
}

export interface KeyGrantView {
  serverId: string;
  serverName: string;
  serverStatus: string;
  /** Whole server grant paused. */
  paused: boolean;
  tools: KeyGrantToolView[];
}

export interface KeyUsageStats {
  total: number;
  ok: number;
  error: number;
  denied: number;
  lastUsedAt: string | null;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  distinctServers: number;
  distinctTools: number;
  serverUsage: Array<{ serverId: string; name: string; count: number }>;
  toolUsage: Array<{ toolId: string; name: string; count: number; lastUsedAt: string | null }>;
}

export interface KeyActivityFilter {
  status?: 'ok' | 'error' | 'denied';
  serverId?: string;
  toolId?: string;
  limit?: number;
  offset?: number;
}

export interface KeyActivityPage {
  key: KeySummary;
  stats: KeyUsageStats;
  entries: AuditEntry[];
  total: number;
}

/**
 * The Second Brain (memory + document RAG) as one key sees it.
 *
 * Deliberately two separate facts, because they are decided in two different
 * places and conflating them would overstate what the gateway enforces:
 *
 * - `tools` is what THIS key may call, from its own server grant.
 * - `agent`/`actions`/`categories` are the brain's own grant, which lives on the
 *   SERVER RECORD (`BRAIN_LOCAL_GRANT` env). One stdio process serves every key
 *   granted that record, so the row is shared — hence `shared: true`.
 */
export interface KeyMemoryView {
  serverId: string;
  serverName: string;
  /** Agent the brain authorises calls as (the record's BRAIN_LOCAL_AGENT). */
  agent: string;
  /** Raw grant actions from the record, in the brain's own vocabulary. */
  actions: string[];
  /** Explicit category assignments, e.g. ["homelab","projects"]. */
  categories: string[];
  /** The record grants every category (`knowledge:*`). */
  allCategories: boolean;
  /** The record grants the plain `knowledge` action (non-sensitive default). */
  defaultCategories: boolean;
  canRead: boolean;
  canWrite: boolean;
  canForget: boolean;
  canIngest: boolean;
  /** The brain tools this key may call. */
  tools: string[];
  /** True because the action grant is per server record, not per key. */
  shared: true;
}

export interface KeyAccessView {
  key: KeySummary;
  grants: KeyGrantView[];
  /** Present only for keys granted a Second Brain server. */
  memory?: KeyMemoryView[];
}


// ---------------------------------------------------------------------------
// v0.9 — computer use (Computer Broker integration)
// ---------------------------------------------------------------------------

/**
 * Operator-controlled availability for agent computer use.
 *
 * Availability is *operational* state, not a grant: a paused computer stays
 * visible to a permitted key, and every call is refused with a structured
 * `COMPUTER_USE_PAUSED` reason (never queued). A pause with `until` in the
 * future auto-resumes on read; an expired pause is not a pause.
 */
export interface ComputerUseAvailability {
  available: boolean;
  /** `paused` is the stored state; `available` accounts for expiry. */
  state: 'available' | 'paused';
  reason: string | null;
  /** ISO timestamp when the pause auto-resumes, or null for open-ended. */
  until: string | null;
  updatedAt: string | null;
  /** Operator or API-key name that last changed availability. */
  updatedBy: string | null;
}

export interface ComputerUseComputerAvailability extends ComputerUseAvailability {
  computerId: string;
}

/** Connection configuration reported to the console (never secret values). */
export interface ComputerUseSettingsInfo {
  /** Server-side broker base URL used by the gateway (e.g. https://127.0.0.1:7443). */
  brokerUrl: string | null;
  /** Browser-facing broker base URL used for "open live desktop" links. */
  publicBrokerUrl: string | null;
  /** Optional CA bundle path for the broker's self-signed certificate. */
  caFile: string | null;
  tokenConfigured: boolean;
  tokenSource: 'env' | 'vault' | null;
  /** Whether the managed `computer-use` MCP server is registered/started. */
  enabled: boolean;
  updatedAt: string | null;
}

export interface ComputerUseSettingsInput {
  brokerUrl?: string | null;
  publicBrokerUrl?: string | null;
  caFile?: string | null;
  /** Write-only bearer token; empty string / null clears the stored vault token. */
  token?: string | null;
  enabled?: boolean;
}

export interface ComputerUseBrokerInfo {
  configured: boolean;
  reachable: boolean;
  url: string | null;
  version: string | null;
  tls: boolean;
  computers: number | null;
  devices: number | null;
  connectorsOnline: number | null;
  checkedAt: string | null;
  error: string | null;
}

export interface ComputerUseManagedServerInfo {
  id: string | null;
  name: string;
  status: ServerStatus | 'absent';
  toolCount: number;
  lastError: string | null;
}

export interface ComputerUseToolInfo {
  name: string;
  description: string;
  highPrivilege: boolean;
  approvalRequired: boolean;
  readOnly: boolean;
}

export interface ComputerUseCounts {
  computers: number;
  available: number;
  paused: number;
  ready: number;
  connectorsOnline: number;
}

export interface ComputerUseOverview {
  settings: ComputerUseSettingsInfo;
  broker: ComputerUseBrokerInfo;
  availability: ComputerUseAvailability;
  server: ComputerUseManagedServerInfo;
  tools: ComputerUseToolInfo[];
  counts: ComputerUseCounts;
}

export interface ComputerUseDesktopInfo {
  viewer: string;
  width: number | null;
  height: number | null;
}

export interface ComputerUseConnectorInfo {
  state: string;
  version: string | null;
  lastSeen: string | null;
}

export interface ComputerUseControlInfo {
  held: boolean;
  holder: string | null;
  heldSince: string | null;
  expiresAt: string | null;
}

/**
 * Resource sizing/linkage for a computer. Container computers collapse to
 * null; a VM computer carries the provider that owns it so the console can
 * group VMs under their VM host. Unknown broker keys are preserved for
 * forward compatibility.
 */
export interface ComputerUseComputerResources {
  /** VM provider id (`vm_host_id` on the broker) when this is a VM. */
  vmHostId: string | null;
  vcpus: number | null;
  memoryMb: number | null;
  diskGb: number | null;
  [key: string]: unknown;
}

export interface ComputerUseComputerInfo {
  id: string;
  name: string;
  template: string;
  provider: string;
  state: string;
  viewer: string;
  error: string | null;
  createdAt: string | null;
  ttlAt: string | null;
  desktop: ComputerUseDesktopInfo;
  connector: ComputerUseConnectorInfo | null;
  control: ComputerUseControlInfo;
  /** Resource sizing/provider linkage; null when the broker reports none. */
  resources?: ComputerUseComputerResources | null;
  availability: ComputerUseAvailability;
  /** Link to the broker's own live desktop UI, when a public URL is configured. */
  liveUrl: string | null;
}

export interface ComputerUseComputersResponse {
  broker: ComputerUseBrokerInfo;
  availability: ComputerUseAvailability;
  computers: ComputerUseComputerInfo[];
}

export type ComputerUseAvailabilityInput =
  | {
      scope: 'global';
      available: boolean;
      reason?: string | null;
      until?: string | null;
    }
  | {
      scope: 'computer';
      computerId: string;
      available: boolean;
      reason?: string | null;
      until?: string | null;
    };

export interface ComputerUseActivityResponse {
  activity: AuditEntry[];
}


// ---------------------------------------------------------------------------
// v0.10 — connector onboarding (Linux PCs), pairing and terminal control
// ---------------------------------------------------------------------------

/** One enrolled device connector (a physical Linux PC, laptop, etc.). */
export interface ComputerUseDeviceInfo {
  id: string;
  name: string;
  state: string;
  location: string | null;
  tags: string[];
  capabilities: string[];
  meta: {
    hostname?: string | null;
    platform?: string | null;
    version?: string | null;
    [key: string]: unknown;
  } | null;
  lastSeen: string | null;
  /** The connector advertises the interactive-terminal ops (term.*). */
  terminalCapable: boolean;
}

export type ComputerUseEnrollmentKind = 'device' | 'computer';

/** A live (unclaimed) connector/desktop pairing token. The token itself is never listed. */
export interface ComputerUseEnrollmentInfo {
  id: string;
  kind: ComputerUseEnrollmentKind;
  expiresAt: string;
  createdAt: string | null;
}

export interface ComputerUseInstallCommand {
  /** One-liner to paste on the new Linux PC. */
  command: string;
  /** Broker base URL reachable from the new PC (https). */
  brokerUrl: string;
  /** Connector websocket endpoint (wss). */
  connectorUrl: string;
  /** CA download URL used by the installer bootstrap. */
  caUrl: string;
  /** Whether the generated command enables the interactive terminal policy. */
  allowTerminal: boolean;
  expiresAt: string;
}

export interface ComputerUseConnectorsResponse {
  broker: ComputerUseBrokerInfo;
  devices: ComputerUseDeviceInfo[];
  enrollments: ComputerUseEnrollmentInfo[];
  /** Used to build pairing commands; must be reachable from the new machine. */
  publicBrokerUrl: string | null;
  counts: { devices: number; online: number; pendingEnrollments: number };
}

export interface ComputerUseEnrollmentInput {
  kind?: ComputerUseEnrollmentKind;
  /** Required for kind "computer": the broker computer the connector serves. */
  computerId?: string | null;
  /** Human label for the new machine (used in the generated install command). */
  name?: string | null;
  ttlSeconds?: number;
  /** Enable the connector's interactive terminal policy (off by default). */
  allowTerminal?: boolean;
}

export interface ComputerUseEnrollmentResponse {
  enrollment: ComputerUseEnrollmentInfo & { token: string };
  install: ComputerUseInstallCommand;
}

// -- terminal control -------------------------------------------------------

export interface ComputerUseTerminalOpenInput {
  deviceId: string;
  rows?: number;
  cols?: number;
  /** Optional shell override; the connector policy decides whether it is allowed. */
  shell?: string | null;
  cwd?: string | null;
}

export interface ComputerUseTerminalSession {
  deviceId: string;
  session: string;
}

export interface ComputerUseTerminalSendInput {
  deviceId: string;
  session: string;
  input: string;
  /** Defaults to true: a command line is usually finished with Enter. */
  enter?: boolean;
}

export interface ComputerUseTerminalReadInput {
  deviceId: string;
  session: string;
  lines?: number;
  waitSeconds?: number;
}

export interface ComputerUseTerminalReadResult {
  session: string;
  lines: string[];
  changed: boolean;
}


// ---------------------------------------------------------------------------
// v0.12 — physical host onboarding, host stats and connector lifecycle
// ---------------------------------------------------------------------------

/** Request to create (and pair) a physical host computer from the console. */
export interface ComputerUseHostComputerInput {
  /** Human label for the machine; used in the generated install command. */
  name?: string | null;
}

/**
 * One-line installer for a physical host. The connector runs in `computer`
 * mode against the Wayland desktop backend, so the host owns its own display
 * instead of a broker-hosted container.
 */
export interface ComputerUseHostInstall {
  /** One-liner to paste on the new Linux PC. */
  command: string;
  /** Broker base URL reachable from the new PC (https). */
  brokerUrl: string;
  /** Connector websocket endpoint (wss). */
  connectorUrl: string;
  /** CA download URL used by the installer bootstrap. */
  caUrl: string;
  /** End of the pairing window (broker token expiry, or a 15 minute default). */
  expiresAt: string;
}

/** A newly created host computer plus the command that pairs it. */
export interface ComputerUseHostComputer {
  computer: ComputerUseComputerInfo;
  install: ComputerUseHostInstall;
}

/** Live host statistics, normalised from the broker's snake_case payload. */
export interface ComputerUseStats {
  hostname: string;
  os: string;
  uptimeSeconds: number | null;
  load: number[];
  cpu: { cores: number; percent: number };
  memory: { totalBytes: number; usedBytes: number; availableBytes: number; percent: number };
  swap: { totalBytes: number; usedBytes: number; percent: number };
  disk: { path: string; totalBytes: number; usedBytes: number; percent: number };
  addresses: Array<{ iface: string; address: string }>;
  collectedAt: string | null;
}

/** Result of asking a host connector to update itself in place. */
export interface ComputerUseConnectorUpdateResult {
  ok: boolean;
  /** Broker version the connector now runs against (or reports). */
  version: string | null;
  connectorVersion: string | null;
  /** Raw per-step connector result, kept for diagnostics. */
  result: unknown;
}

/** Remote connector removal options. */
export interface ComputerUseConnectorRemoveInput {
  /** Also destroy the broker computer record once the connector is gone. */
  removeComputer?: boolean;
}

/** Result of remotely removing a host connector (and optionally the computer). */
export interface ComputerUseConnectorRemoveResult {
  ok: boolean;
  connectorRemoved: boolean;
  computerRemoved: boolean;
}


// ---------------------------------------------------------------------------
// v0.13.1 — VM providers and VM deployment from the console
// ---------------------------------------------------------------------------

export type ComputerUseVmHostKind = 'libvirt' | 'qemu';
export type ComputerUseVmHostState = 'new' | 'ready' | 'error';

/** Resource defaults a VM host applies to a VM that does not override them. */
export interface ComputerUseVmHostDefaults {
  vcpus: number;
  memoryMb: number;
  diskGb: number;
}

/**
 * Non-secret provider config as stored by the broker, normalised to camelCase
 * for the console. Which fields are populated depends on `kind`: a libvirt
 * host carries the SSH target; a local QEMU host carries `vmDir`.
 */
export interface ComputerUseVmHostConfig {
  sshHost: string | null;
  sshUser: string | null;
  /** Backend target host (libvirt). */
  host: string | null;
  /** Backend target user (libvirt). */
  user: string | null;
  baseImage: string | null;
  storageDir: string | null;
  vmDir: string | null;
  network: string | null;
  template: string | null;
  cloudImageUrl: string | null;
  installBrowser: boolean | null;
  defaults: ComputerUseVmHostDefaults | null;
}

/** One registered VM provider (a libvirt/KVM server or the local QEMU host). */
export interface ComputerUseVmHostInfo {
  id: string;
  name: string;
  kind: ComputerUseVmHostKind;
  config: ComputerUseVmHostConfig;
  defaults: ComputerUseVmHostDefaults;
  template: string;
  /** The provider's base image is present and the backend test passed. */
  baseReady: boolean;
  state: ComputerUseVmHostState;
  lastError: string | null;
  createdAt: string | null;
}

/** Input to register a VM provider. */
export interface ComputerUseVmHostCreateInput {
  name: string;
  kind: ComputerUseVmHostKind;
  config: ComputerUseVmHostConfigInput;
}

/** What the operator supplies to add a VM provider. */
export interface ComputerUseVmHostConfigInput {
  /** libvirt: SSH target (`host` or `user@host`); required for libvirt. */
  sshHost?: string | null;
  sshUser?: string | null;
  /** Base cloud image path on the VM host (required). */
  baseImage: string;
  /** Directory the provider stores disks/seeds under (required). */
  storageDir: string;
  network?: string | null;
  defaults?: Partial<ComputerUseVmHostDefaults> | null;
  cloudImageUrl?: string | null;
  installBrowser?: boolean | null;
}

/** Result of registering a provider: the stored host plus the bootstrap test. */
export interface ComputerUseVmHostCreateResult {
  vmHost: ComputerUseVmHostInfo;
  test: Record<string, unknown> | null;
}

/** Result of re-running a provider's backend test. */
export interface ComputerUseVmHostTestResult {
  ok: boolean;
  vmHost: ComputerUseVmHostInfo;
  details: Record<string, unknown> | null;
}

/** Result of removing a provider. */
export interface ComputerUseVmHostDeleteResult {
  ok: boolean;
  deleted: string;
}

/** Console wiring for the VM provider list. */
export interface ComputerUseVmHostsResponse {
  vmHosts: ComputerUseVmHostInfo[];
}

/** Input to deploy a new VM on a registered provider. */
export interface ComputerUseVmComputerCreateInput {
  vmHostId: string;
  /** Display name; the broker generates `vm-xxxxxx` when omitted. */
  name?: string | null;
  vcpus?: number;
  memoryMb?: number;
  diskGb?: number;
}

// ---------------------------------------------------------------------------
// Social watchers (WhatsApp / Instagram / YouTube / X push-to-bot settings)
// ---------------------------------------------------------------------------

export type WatcherSource = 'whatsapp' | 'instagram' | 'youtube' | 'x';
export type WatcherMode = 'all' | 'selected';

/** One selectable contact in a watcher's synced catalog. */
export interface WatcherContact {
  /** Stable selection key: phone digits, `lid:<lid>`, `group:<jid>` or `ig:<username>`. */
  key: string;
  name: string;
  phone: string | null;
  kind: 'person' | 'group';
}

/**
 * Auto-like classes per source. The interactive classes differ by platform, so
 * this is one superset: every source stores its own classes and its own default
 * row (`DEFAULT_AUTO_LIKE`, `DEFAULT_AUTO_LIKE_YOUTUBE`, `DEFAULT_AUTO_LIKE_X`
 * in the watcher service), and a class a source does not have is simply absent.
 *
 * - Instagram/WhatsApp: `cleoPosts`, `cleoStories`, `cleoPostComments`,
 *   `selectedAccounts`
 * - YouTube: `videos`, `shorts`, `comments`
 * - X: `posts`, `quotes` (a reply on X *is* a post, so `replies` covers it)
 * - Every source: `mentions`, `replies`, `cleoAccounts`
 */
export interface WatcherAutoLike {
  /** Instagram: like a new post from any configured Cleo account. */
  cleoPosts?: boolean;
  /** Instagram: like every active story from a configured Cleo account. */
  cleoStories?: boolean;
  /** Like a new comment/post/reply that mentions the logged-in account. */
  mentions?: boolean;
  /** Instagram: like new comments on Cleo's posts (never Cleo's own). */
  cleoPostComments?: boolean;
  /** Instagram: like new posts from the selected-contact allowlist. */
  selectedAccounts?: boolean;
  /** YouTube: like a new video from a watched channel. */
  videos?: boolean;
  /** YouTube: like a new Short from a watched channel. */
  shorts?: boolean;
  /** YouTube: like a new comment on a watched channel's video. */
  comments?: boolean;
  /** YouTube/X: like a new reply to a watched account. */
  replies?: boolean;
  /** X: like a new post from a watched account. */
  posts?: boolean;
  /** X: like a quote-post of a watched account. */
  quotes?: boolean;
  /** Cleo accounts whose content is watched (per-source default handle). */
  cleoAccounts: string[];
}

export type WatcherReviewDelivery = 'instant' | 'scheduled';

/**
 * What Remy is allowed to see for one source.
 *
 * `enabled` and `delivery` are independent of the automation (`enabled` on
 * WatcherSettings): turning review off must never stop polling or auto-like.
 * `classes` is a subset of the source's review classes; an empty list means
 * "review nothing" rather than "review everything".
 */
export interface WatcherReview {
  enabled: boolean;
  delivery: WatcherReviewDelivery;
  /** Enabled event classes for this source (dm/group, dm/mention/comment/tag, ...). */
  classes: string[];
  /** Local times (HH:MM, Europe/London) at which a scheduled queue is released. */
  times: string[];
}

export interface WatcherSettings {
  /** Poll the source and perform enabled auto-like. */
  enabled: boolean;
  mode: WatcherMode;
  /** Contact keys to push when mode is `selected`. */
  selected: string[];
  /** Whether, and how, events are sent to Remy. */
  review: WatcherReview;
  /** Always false: watchers push drafts only. */
  autoReply: boolean;
  /** Always true: replies require explicit operator confirmation. */
  draftOnly: boolean;
  /** Optional likes only; written replies/comments/mentions stay drafts. */
  autoLike: WatcherAutoLike;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface WatcherSettingsInput {
  enabled: boolean;
  mode: WatcherMode;
  selected: string[];
  /** Omit to keep current review settings (or legacy enabled semantics). */
  review?: WatcherReview;
  /** Must be false; true is refused while draft mode is on. */
  autoReply?: boolean;
  autoLike?: WatcherAutoLike;
}

export interface WatcherOverview {
  settings: WatcherSettings;
  contacts: WatcherContact[];
  contactsUpdatedAt: string | null;
}
