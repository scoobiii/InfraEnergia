import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { betterAuth } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import {
  getAppDatabase,
  runDomainMigrations,
  type AppDatabaseHandle,
} from './appDatabase.ts';
import {
  getSmtpConfig,
  sendPasswordResetEmail,
  sendVerificationEmail,
} from './mailer.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveAuthSecret(): string {
  const fromEnv = (process.env.BETTER_AUTH_SECRET || '').trim();
  if (fromEnv.length >= 32) {
    return fromEnv;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'BETTER_AUTH_SECRET ausente ou menor que 32 caracteres em produção. Defina BETTER_AUTH_SECRET no ambiente.'
    );
  }
  const secretFile = path.resolve(__dirname, '../../data/.auth-secret');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  if (fs.existsSync(secretFile)) {
    const persisted = fs.readFileSync(secretFile, 'utf8').trim();
    if (persisted.length >= 32) return persisted;
  }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(secretFile, generated, { mode: 0o600 });
  return generated;
}

export function buildTrustedOrigins(): string[] {
  const origins = new Set<string>([
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ]);
  const appUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (appUrl) {
    try {
      origins.add(new URL(appUrl).origin);
    } catch {
      // ignore invalid APP_URL here
    }
  }
  const extra = (process.env.TRUSTED_ORIGINS || '').trim();
  if (extra) {
    for (const part of extra.split(',')) {
      const cleaned = part.trim().replace(/\/+$/, '');
      if (cleaned) origins.add(cleaned);
    }
  }
  if (process.env.NODE_ENV !== 'production') {
    origins.add('https://ais-dev-*.run.app');
    origins.add('https://ais-pre-*.run.app');
  }
  return Array.from(origins);
}

export function getGoogleOAuthConfig(): {
  enabled: boolean;
  clientId: string;
  clientSecret: string;
} {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  return {
    enabled: Boolean(clientId && clientSecret),
    clientId,
    clientSecret,
  };
}

export function createBetterAuthInstance(db: AppDatabaseHandle, opts?: { secret?: string; baseURL?: string }) {
  const smtp = getSmtpConfig();
  const google = getGoogleOAuthConfig();
  const appUrl = (opts?.baseURL || process.env.APP_URL || 'http://localhost:3000')
    .trim()
    .replace(/\/+$/, '');
  const isHttps = appUrl.startsWith('https://');

  const socialProviders = google.enabled
    ? {
        google: {
          clientId: google.clientId,
          clientSecret: google.clientSecret,
          prompt: 'select_account' as const,
        },
      }
    : undefined;

  return betterAuth({
    database: db.engine === 'postgresql' && db.pgPool ? db.pgPool : db.sqlite!,
    secret: opts?.secret ?? resolveAuthSecret(),
    baseURL: appUrl,
    basePath: '/api/auth',
    trustedOrigins: buildTrustedOrigins(),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      requireEmailVerification: smtp.configured,
      sendResetPassword: async ({ user, url }) => {
        await sendPasswordResetEmail({
          to: user.email,
          name: user.name,
          url,
        });
      },
    },
    emailVerification: {
      sendOnSignUp: smtp.configured,
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user, url }) => {
        await sendVerificationEmail({
          to: user.email,
          name: user.name,
          url,
        });
      },
    },
    ...(socialProviders ? { socialProviders } : {}),
    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24, // refresh every 24h
    },
    advanced: {
      useSecureCookies: isHttps,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: isHttps ? 'none' : 'lax',
        secure: isHttps,
      },
    },
  });
}

let cachedAuth: ReturnType<typeof createBetterAuthInstance> | null = null;
let migrationPromise: Promise<void> | null = null;

export function getAuth() {
  if (!cachedAuth) {
    cachedAuth = createBetterAuthInstance(getAppDatabase());
  }
  return cachedAuth;
}

export async function initializeAuthAndDatabase(): Promise<{
  db: AppDatabaseHandle;
  auth: ReturnType<typeof createBetterAuthInstance>;
}> {
  const db = getAppDatabase();
  const auth = getAuth();
  if (!migrationPromise) {
    migrationPromise = (async () => {
      const migrations = await getMigrations(auth.options);
      await migrations.runMigrations();
      await runDomainMigrations(db);
    })();
  }
  await migrationPromise;
  return { db, auth };
}

export function getAuthCapabilities() {
  const db = getAppDatabase();
  const smtp = getSmtpConfig();
  const google = getGoogleOAuthConfig();
  return {
    provider: 'better-auth' as const,
    dbEngine: db.engine,
    dbLabel: db.label,
    smtpConfigured: smtp.configured,
    smtpHost: smtp.configured ? smtp.host : null,
    emailVerificationRequired: smtp.configured,
    googleEnabled: google.enabled,
    selfHosted: true,
  };
}
