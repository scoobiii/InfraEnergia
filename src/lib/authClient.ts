import { createAuthClient } from 'better-auth/react';

export interface AppUser {
  uid: string;
  email: string;
  displayName: string;
  emailVerified: boolean;
  photoURL?: string;
}

export interface AuthCapabilities {
  provider: 'better-auth';
  dbEngine: 'sqlite' | 'postgresql';
  dbLabel: string;
  smtpConfigured: boolean;
  smtpHost: string | null;
  emailVerificationRequired: boolean;
  googleEnabled: boolean;
  selfHosted: boolean;
}

export const authClient = createAuthClient({
  baseURL: typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000',
  basePath: '/api/auth',
});

export function toAppUser(raw: {
  id: string;
  email: string;
  name?: string | null;
  emailVerified?: boolean;
  image?: string | null;
}): AppUser {
  return {
    uid: raw.id,
    email: raw.email,
    displayName: raw.name?.trim() || raw.email.split('@')[0] || 'Usuário',
    emailVerified: Boolean(raw.emailVerified),
    photoURL: raw.image ?? undefined,
  };
}

export function formatBetterAuthError(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const rec = err as { message?: string; status?: number; code?: string };
    if (rec.code === 'SMTP_NOT_CONFIGURED' || rec.status === 503) {
      return rec.message || 'SMTP próprio (Postfix) não configurado no servidor.';
    }
    if (rec.message) {
      return rec.message;
    }
  }
  return err instanceof Error ? err.message : 'Falha na autenticação.';
}
