/**
 * Runtime-generated self-signed / test-CA TLS material and a minimal HTTPS MCP
 * server fixture. Certificates are created with the system openssl binary in a
 * temporary directory so no private key is ever committed to the repository.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import type { Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { X509Certificate, createHash } from 'node:crypto';

// @ts-expect-error -- plain-JavaScript MCP fixture without type declarations.
import { handleMessage } from './mcp-full-server.mjs';

export interface CertPair {
  certPath: string;
  keyPath: string;
  certPem: string;
  pinHex: string;
  pinColon: string;
}

export interface TlsMaterial {
  dir: string;
  selfSigned: CertPair;
  caFile: string;
  caOtherFile: string;
  caServer: CertPair;
  wrongHost: CertPair;
  cleanup(): void;
}

function openssl(args: string[]): void {
  execFileSync('openssl', args, { stdio: 'pipe' });
}

function certInfo(certPath: string, keyPath: string): CertPair {
  const certPem = readFileSync(certPath, 'utf8');
  const pinHex = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex');
  const pinColon = (pinHex.match(/../g) ?? []).join(':').toUpperCase();
  return { certPath, keyPath, certPem, pinHex, pinColon };
}

export function generateTlsMaterial(baseDir: string): TlsMaterial {
  const dir = join(baseDir, `tls-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  mkdirSync(dir, { recursive: true });
  const path = (name: string): string => join(dir, name);

  openssl([
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', path('self.key'), '-out', path('self.crt'), '-days', '30',
    '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1,DNS:canvas.lan',
  ]);

  openssl([
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', path('ca.key'), '-out', path('ca.crt'), '-days', '30',
    '-subj', '/CN=Gateway Test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ]);

  openssl([
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', path('ca-other.key'), '-out', path('ca-other.crt'), '-days', '30',
    '-subj', '/CN=Gateway Other CA',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ]);

  const issue = (prefix: string, san: string): void => {
    openssl([
      'req', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', path(`${prefix}.key`), '-out', path(`${prefix}.csr`),
      '-subj', '/CN=localhost',
      '-addext', `subjectAltName=${san}`,
    ]);
    openssl([
      'x509', '-req', '-in', path(`${prefix}.csr`),
      '-CA', path('ca.crt'), '-CAkey', path('ca.key'), '-CAcreateserial',
      '-out', path(`${prefix}.crt`), '-days', '30', '-copy_extensions', 'copy',
    ]);
  };

  issue('ca-server', 'DNS:localhost,IP:127.0.0.1,DNS:canvas.lan');
  issue('wrong-host', 'DNS:other.invalid');

  writeFileSync(path('not-a-cert.pem'), 'this is not a PEM certificate\n');
  writeFileSync(path('malformed.pem'), '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n');

  return {
    dir,
    selfSigned: certInfo(path('self.crt'), path('self.key')),
    caFile: path('ca.crt'),
    caOtherFile: path('ca-other.crt'),
    caServer: certInfo(path('ca-server.crt'), path('ca-server.key')),
    wrongHost: certInfo(path('wrong-host.crt'), path('wrong-host.key')),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export interface HttpsMcpFixture {
  url: string;
  port: number;
  /** Total HTTP requests received (any method). */
  requestCount(): number;
  /** Every Authorization header value observed, in arrival order. */
  authorizationHeaders: string[];
  requests: Array<{ method: string; headers: Record<string, string | string[] | undefined> }>;
  setSse(enabled: boolean): void;
  close(): Promise<void>;
}

export async function startHttpsMcpFixture(
  material: { certPath: string; keyPath: string },
): Promise<HttpsMcpFixture> {
  let requests = 0;
  const authorizationHeaders: string[] = [];
  const recorded: Array<{ method: string; headers: Record<string, string | string[] | undefined> }> = [];
  let sse = false;
  let sessionCounter = 0;

  const server: Server = createHttpsServer(
    {
      key: readFileSync(material.keyPath),
      cert: readFileSync(material.certPath),
    },
    (req, res) => {
      requests += 1;
      recorded.push({ method: req.method ?? '', headers: { ...req.headers } });
      if (typeof req.headers.authorization === 'string') authorizationHeaders.push(req.headers.authorization);

      if (req.method === 'DELETE') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end();
        return;
      }

      let raw = '';
      req.on('data', (chunk: Buffer) => {
        raw += chunk.toString('utf8');
      });
      req.on('end', () => {
        void (async () => {
          const message = JSON.parse(raw) as { id?: unknown; method?: string; params?: unknown };
          const result = await handleMessage(message);
          if (result === null) {
            res.writeHead(202);
            res.end();
            return;
          }
          const headers: Record<string, string> = {};
          if (message.method === 'initialize') {
            sessionCounter += 1;
            headers['mcp-session-id'] = `tls-session-${sessionCounter}`;
          }
          if (sse) {
            res.writeHead(200, { ...headers, 'content-type': 'text/event-stream' });
            res.end(`event: message\ndata: ${JSON.stringify(result)}\n\n`);
            return;
          }
          res.writeHead(200, { ...headers, 'content-type': 'application/json' });
          res.end(JSON.stringify(result));
        })().catch((error: unknown) => {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: String(error) }));
        });
      });
    },
  );

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `https://127.0.0.1:${port}`,
    port,
    requestCount: () => requests,
    authorizationHeaders,
    requests: recorded,
    setSse: (enabled: boolean) => {
      sse = enabled;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
