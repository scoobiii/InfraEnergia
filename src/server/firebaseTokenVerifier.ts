import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

export interface VerifiedFirebaseToken {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  issuer: string;
  audience: string;
  exp: number;
}

let cachedCerts: { certs: Record<string, string>; expiresAt: number } | null = null;

function resolveFirebaseProjectId(): string {
  const fromEnv = (process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const cfgPath = path.resolve(__dirname, '../../firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as { projectId?: string };
      if (parsed.projectId) return parsed.projectId.trim();
    }
  } catch {
    // ignore read error; caller will report missing project ID
  }
  return '';
}

function parseMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return 3600;
  const match = /max-age=(\d+)/i.exec(cacheControl);
  if (!match) return 3600;
  return Math.max(300, Math.min(86_400, Number(match[1])));
}

async function fetchGooglePublicCerts(): Promise<Record<string, string>> {
  if (cachedCerts && Date.now() < cachedCerts.expiresAt) {
    return cachedCerts.certs;
  }
  const resp = await fetch(GOOGLE_CERTS_URL, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!resp.ok) {
    throw new Error(`Falha ao obter certificados públicos Firebase (HTTP ${resp.status}).`);
  }
  const certs = (await resp.json()) as Record<string, string>;
  const maxAge = parseMaxAgeSeconds(resp.headers.get('cache-control'));
  cachedCerts = {
    certs,
    expiresAt: Date.now() + maxAge * 1000,
  };
  return certs;
}

function base64UrlDecode(input: string): Buffer {
  const normalized = input.replaceAll('-', '+').replaceAll('_', '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLen), 'base64');
}

/**
 * Verifies a Firebase Auth ID token (RS256 JWT) using Google's public X.509 certificates.
 * Throws descriptive errors on invalid, expired, or mis-scoped tokens.
 */
export async function verifyFirebaseIdToken(
  token: string,
  expectedProjectId = resolveFirebaseProjectId()
): Promise<VerifiedFirebaseToken> {
  if (!expectedProjectId) {
    throw new Error('FIREBASE_PROJECT_ID não configurado para verificação de token.');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Token Bearer malformado.');
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = JSON.parse(base64UrlDecode(headerB64).toString('utf-8')) as {
    alg?: string;
    kid?: string;
  };
  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Cabeçalho JWT inválido (esperado RS256 com kid).');
  }

  const certs = await fetchGooglePublicCerts();
  const certPem = certs[header.kid];
  if (!certPem) {
    throw new Error('Certificado público para o kid do token não encontrado.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const validSig = verifier.verify(certPem, base64UrlDecode(signatureB64));
  if (!validSig) {
    throw new Error('Assinatura JWT inválida.');
  }

  const payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf-8')) as {
    iss?: string;
    aud?: string;
    sub?: string;
    email?: string;
    email_verified?: boolean;
    exp?: number;
    iat?: number;
    auth_time?: number;
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const expectedIssuer = `https://securetoken.google.com/${expectedProjectId}`;

  if (payload.iss !== expectedIssuer) {
    throw new Error('Issuer do token inválido.');
  }
  if (payload.aud !== expectedProjectId) {
    throw new Error('Audience do token inválida.');
  }
  if (!payload.sub || typeof payload.sub !== 'string' || payload.sub.length > 128) {
    throw new Error('Subject (uid) do token inválido.');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('Token expirado.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Data de emissão (iat) inválida.');
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : null,
    emailVerified: payload.email_verified === true,
    issuer: payload.iss,
    audience: payload.aud,
    exp: payload.exp,
  };
}
