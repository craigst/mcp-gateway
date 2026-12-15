/**
 * Per-connection TLS trust for remote HTTP MCP servers.
 *
 * Two independent mechanisms are supported and may be combined:
 *  - `tlsPinSha256`: the SHA-256 digest of the presented leaf certificate DER.
 *  - `tlsCaFile`: an explicit PEM CA bundle used for normal chain + hostname
 *    verification instead of the process-wide trust store.
 *
 * Values are public configuration, never secrets. Validation is fail-closed:
 * a malformed pin, missing/unreadable/non-PEM CA file or a non-HTTPS URL is an
 * invalid configuration error and no socket is opened.
 */
import { X509Certificate, createHash, timingSafeEqual } from 'node:crypto';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isIP } from 'node:net';
import { checkServerIdentity, connect as tlsConnect, type TLSSocket } from 'node:tls';
import { ErrorCodes, GatewayError, invalidParams } from '../../core/errors.js';

const PIN_CONTINUOUS = /^[0-9a-fA-F]{64}$/;
const PIN_COLON = /^(?:[0-9a-fA-F]{2}:){31}[0-9a-fA-F]{2}$/;
const PEM_CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

export interface TlsTrustOptions {
  tlsPinSha256?: string | null;
  tlsCaFile?: string | null;
}

export interface ResolvedTlsTrust {
  /** Canonical 64-character lowercase hex digest, or null when not pinned. */
  pinSha256: string | null;
  /** Exact PEM bytes read from the configured CA file, or null when unset. */
  caPem: Buffer | null;
  host: string;
  port: number;
}

/**
 * Validate and normalize a leaf-certificate SHA-256 pin.
 * Accepts a continuous 64-hex string or 32 colon-separated hex byte pairs.
 * Returns canonical lowercase continuous hex, or null when unset.
 */
export function parseTlsPinSha256(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalidParams("'tlsPinSha256' must be a string or null");
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (!PIN_CONTINUOUS.test(trimmed) && !PIN_COLON.test(trimmed)) {
    throw invalidParams(
      "'tlsPinSha256' must be a 32-byte SHA-256 hex digest (64 hex chars, optionally colon-separated)",
    );
  }
  return trimmed.replace(/:/g, '').toLowerCase();
}

/**
 * Validate a CA bundle path: absolute, existing regular readable file whose
 * content contains only parseable PEM certificate blocks.
 */
export function parseTlsCaFile(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalidParams("'tlsCaFile' must be a string or null");
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (!isAbsolute(trimmed)) {
    throw invalidParams("'tlsCaFile' must be an absolute path to a PEM CA file");
  }
  let stat;
  try {
    stat = statSync(trimmed);
  } catch (error) {
    throw invalidParams(
      `'tlsCaFile' does not exist or is not accessible: ${trimmed} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!stat.isFile()) throw invalidParams(`'tlsCaFile' must point to a regular file: ${trimmed}`);
  try {
    accessSync(trimmed, constants.R_OK);
  } catch {
    throw invalidParams(`'tlsCaFile' is not readable: ${trimmed}`);
  }
  let content: string;
  try {
    content = readFileSync(trimmed, 'utf8');
  } catch (error) {
    throw invalidParams(
      `'tlsCaFile' is not readable: ${trimmed} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  const blocks = content.match(PEM_CERT_BLOCK) ?? [];
  if (blocks.length === 0) {
    throw invalidParams(`'tlsCaFile' must contain at least one PEM certificate: ${trimmed}`);
  }
  for (const block of blocks) {
    try {
      new X509Certificate(block);
    } catch (error) {
      throw invalidParams(
        `'tlsCaFile' contains an invalid PEM certificate: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return trimmed;
}

/**
 * Resolve runtime TLS trust for one request, re-validating stored values so a
 * malformed database row or edited file fails closed before any socket opens.
 */
export function resolveTlsTrust(
  options: TlsTrustOptions,
  url: URL,
): ResolvedTlsTrust | null {
  const pin = parseTlsPinSha256(options.tlsPinSha256);
  const caFile = parseTlsCaFile(options.tlsCaFile);
  if (pin === null && caFile === null) return null;
  if (url.protocol !== 'https:') {
    throw invalidParams('TLS pin/CA options require an https:// server URL');
  }
  let caPem: Buffer | null = null;
  if (caFile !== null) {
    try {
      caPem = readFileSync(caFile);
    } catch (error) {
      throw invalidParams(
        `'tlsCaFile' is not readable: ${caFile} (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }
  const host = normalizeHost(url.hostname);
  return {
    pinSha256: pin,
    caPem,
    host,
    port: url.port ? Number(url.port) : 443,
  };
}

function normalizeHost(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) return hostname.slice(1, -1);
  return hostname;
}

function tlsError(message: string, reason: string): GatewayError {
  return new GatewayError(ErrorCodes.UPSTREAM_ERROR, message, {
    data: { status: 'UPSTREAM_ERROR', reason },
  });
}

/**
 * Open a TLS connection and verify it according to the configured trust.
 * No application bytes are written until this settles successfully.
 */
export function connectTrustedTls(
  url: URL,
  trust: ResolvedTlsTrust,
  timeoutMs: number,
): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    const socket = tlsConnect({
      host: trust.host,
      port: trust.port,
      servername: isIP(trust.host) ? undefined : trust.host,
      // CA mode runs Node's full chain + hostname verification in the handshake.
      // Pin-only skips PKI chain trust because a self-signed leaf is not in the
      // system store; verifyPeerCertificate below enforces the pinned digest
      // (and hostname) before the socket is returned for any HTTP write, so no
      // request line, headers or credentials can leave on an unverified socket.
      ...(trust.caPem !== null
        ? { ca: trust.caPem, rejectUnauthorized: true }
        : { rejectUnauthorized: false }),
    });

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`TLS handshake timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.once('error', (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });

    socket.once('secureConnect', () => {
      if (settled) return;
      try {
        verifyPeerCertificate(socket, trust);
      } catch (error) {
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(error);
        return;
      }
      settled = true;
      clearTimeout(timer);
      // Keep later transport errors from becoming unhandled while still
      // allowing the HTTP client attached to the socket to receive them.
      socket.on('error', () => {});
      resolve(socket);
    });
  });
}

function verifyPeerCertificate(socket: TLSSocket, trust: ResolvedTlsTrust): void {
  const peer = socket.getPeerCertificate(true);
  if (!peer || !peer.raw || peer.raw.length === 0) {
    throw tlsError('Remote MCP server presented no TLS certificate', 'TLS_CERT_MISSING');
  }

  if (trust.pinSha256 !== null) {
    const expected = Buffer.from(trust.pinSha256, 'hex');
    const actual = createHash('sha256').update(peer.raw).digest();
    if (expected.length !== 32 || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw tlsError('Remote MCP server TLS certificate did not match the configured tlsPinSha256', 'TLS_PIN_MISMATCH');
    }
  }

  // With a CA file, rejectUnauthorized already enforced chain + hostname.
  // In pin-only mode the self-signed leaf is trusted by its digest instead of
  // a chain, but the hostname must still match the certificate.
  if (trust.caPem === null) {
    const mismatch = checkServerIdentity(trust.host, peer);
    if (mismatch) {
      throw tlsError(
        `Remote MCP server TLS hostname mismatch for '${trust.host}': ${mismatch.message}`,
        'TLS_HOSTNAME_MISMATCH',
      );
    }
  }
}
