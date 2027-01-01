import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getMigrations } from 'better-auth/db/migration';
import {
  createAppDatabase,
  deleteApiHistoryEntry,
  deleteSavedAssetEntry,
  deleteSearchHistoryEntry,
  insertApiHistory,
  insertSearchHistory,
  isPostgresUrl,
  listApiHistory,
  listSavedAssets,
  listSearchHistory,
  loadOrCreateUserPreferences,
  runDomainMigrations,
  updateUserPreferences,
  upsertSavedAsset,
} from './appDatabase.ts';
import {
  buildTrustedOrigins,
  createBetterAuthInstance,
  getGoogleOAuthConfig,
} from './auth.ts';
import {
  SmtpNotConfiguredError,
  getSmtpConfig,
  sendMailViaSmtp,
  sendVerificationEmail,
} from './mailer.ts';

function makeTempSqlitePath(name: string): { dir: string; filePath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'infraenergia-gos3-'));
  return { dir, filePath: path.join(dir, name) };
}

function extractSetCookies(headers: Headers): string {
  const list =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : headers.get('set-cookie')
        ? [headers.get('set-cookie')!]
        : [];
  return list.map((c) => c.split(';')[0]).join('; ');
}

test('isPostgresUrl detects postgres and postgresql schemes accurately', () => {
  assert.equal(isPostgresUrl('postgres://user:pass@localhost:5432/app'), true);
  assert.equal(isPostgresUrl('postgresql://user:pass@db:5432/infra'), true);
  assert.equal(isPostgresUrl('  POSTGRESQL://db/app '), true);
  assert.equal(isPostgresUrl('sqlite://data/app.sqlite'), false);
  assert.equal(isPostgresUrl(''), false);
  assert.equal(isPostgresUrl(undefined), false);
});

test('SMTP fails explicitly without configuration and never simulates sent email', async () => {
  const prevHost = process.env.SMTP_HOST;
  const prevFrom = process.env.SMTP_FROM;
  try {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_FROM;
    const cfg = getSmtpConfig();
    assert.equal(cfg.configured, false);
    await assert.rejects(
      () =>
        sendMailViaSmtp({
          to: 'test@example.com',
          subject: 'Teste',
          text: 'Corpo',
          html: '<p>Corpo</p>',
        }),
      (err: unknown) =>
        err instanceof SmtpNotConfiguredError && err.code === 'SMTP_NOT_CONFIGURED'
    );
    await assert.rejects(
      () =>
        sendVerificationEmail({
          to: 'test@example.com',
          name: 'Tester',
          url: 'javascript:alert(1)',
        }),
      /Esquema de URL inválido/
    );
  } finally {
    if (prevHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = prevHost;
    if (prevFrom === undefined) delete process.env.SMTP_FROM;
    else process.env.SMTP_FROM = prevFrom;
  }
});

test('Google OAuth is strictly optional and disabled without server env credentials', () => {
  const prevId = process.env.GOOGLE_CLIENT_ID;
  const prevSecret = process.env.GOOGLE_CLIENT_SECRET;
  try {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    assert.equal(getGoogleOAuthConfig().enabled, false);

    process.env.GOOGLE_CLIENT_ID = 'client-id-only';
    assert.equal(getGoogleOAuthConfig().enabled, false);

    process.env.GOOGLE_CLIENT_SECRET = 'secret-value';
    assert.equal(getGoogleOAuthConfig().enabled, true);
  } finally {
    if (prevId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevSecret;
  }
});

test('buildTrustedOrigins includes localhost, APP_URL, TRUSTED_ORIGINS, and dev preview wildcards', () => {
  const prevApp = process.env.APP_URL;
  const prevExtra = process.env.TRUSTED_ORIGINS;
  const prevEnv = process.env.NODE_ENV;
  try {
    process.env.APP_URL = 'https://infraenergia.example.org/dashboard';
    process.env.TRUSTED_ORIGINS = 'https://map.example.org/, https://ops.example.org';
    process.env.NODE_ENV = 'development';
    const devOrigins = buildTrustedOrigins();
    assert.ok(devOrigins.includes('http://localhost:3000'));
    assert.ok(devOrigins.includes('https://infraenergia.example.org'));
    assert.ok(devOrigins.includes('https://map.example.org'));
    assert.ok(devOrigins.includes('https://ops.example.org'));
    assert.ok(devOrigins.includes('https://ais-dev-*.run.app'));

    process.env.NODE_ENV = 'production';
    const prodOrigins = buildTrustedOrigins();
    assert.equal(prodOrigins.includes('https://ais-dev-*.run.app'), false);
  } finally {
    if (prevApp === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevApp;
    if (prevExtra === undefined) delete process.env.TRUSTED_ORIGINS;
    else process.env.TRUSTED_ORIGINS = prevExtra;
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }
});

test('Better Auth + SQLite WAL full lifecycle: signup, duplicate reject, login, wrong pass, session, logout, persistence across reopen, and owner isolation', async () => {
  const prevHost = process.env.SMTP_HOST;
  const prevGoogleId = process.env.GOOGLE_CLIENT_ID;
  const prevGoogleSecret = process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.SMTP_HOST;
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;

  const { dir, filePath } = makeTempSqlitePath('gos3-test.sqlite');
  const testSecret = crypto.randomBytes(32).toString('hex');
  const baseURL = 'http://localhost:3000';

  try {
    const db1 = createAppDatabase({ sqlitePath: filePath });
    const auth1 = createBetterAuthInstance(db1, { secret: testSecret, baseURL });
    const migrations = await getMigrations(auth1.options);
    await migrations.runMigrations();
    await runDomainMigrations(db1);

    // 1. Register user A
    const signUpA = await auth1.api.signUpEmail({
      body: {
        email: 'engenheiro.a@infraenergia.local',
        password: 'StrongPassword#2027',
        name: 'Engenheiro A',
      },
      returnHeaders: true,
    });
    assert.equal(signUpA.response.user.email, 'engenheiro.a@infraenergia.local');
    const userAId = signUpA.response.user.id;

    // 2. Duplicate registration must fail
    await assert.rejects(() =>
      auth1.api.signUpEmail({
        body: {
          email: 'engenheiro.a@infraenergia.local',
          password: 'AnotherPassword#2027',
          name: 'Duplicate',
        },
      })
    );

    // 3. Invalid password must fail
    await assert.rejects(() =>
      auth1.api.signInEmail({
        body: {
          email: 'engenheiro.a@infraenergia.local',
          password: 'WrongPassword!',
        },
      })
    );

    // 4. Valid login returns session cookie usable in getSession
    const signInA = await auth1.api.signInEmail({
      body: {
        email: 'engenheiro.a@infraenergia.local',
        password: 'StrongPassword#2027',
      },
      returnHeaders: true,
    });
    const cookieA = extractSetCookies(signInA.headers);
    assert.ok(cookieA.includes('better-auth.session_token'));

    const sessionA = await auth1.api.getSession({
      headers: new Headers({ cookie: cookieA }),
    });
    assert.equal(sessionA?.user.id, userAId);

    // 5. Register user B for strict owner isolation checks
    const signUpB = await auth1.api.signUpEmail({
      body: {
        email: 'engenheiro.b@infraenergia.local',
        password: 'StrongPasswordB#2027',
        name: 'Engenheiro B',
      },
    });
    const userBId = signUpB.user.id;

    // 6. Write domain records for user A
    await updateUserPreferences(
      db1,
      userAId,
      { email: 'engenheiro.a@infraenergia.local', name: 'Engenheiro A' },
      {
        lastTab: 'apis',
        preferredArea: 'NE',
        preferredDays: 14,
        voltageFilter: '500',
        sintegreUsernameHint: 'operador.ne@ons.local',
      }
    );
    const assetA = await upsertSavedAsset(db1, userAId, {
      sourceLabel: 'SINmaps',
      title: 'SE Ibiúna 500 kV',
      subtitle: 'Subestação conversora HVDC',
      equipmentCode: 'IBI-500',
      voltageKv: 500,
    });
    const apiA = await insertApiHistory(db1, userAId, {
      apiSlug: 'EnergiaAgora',
      accessMode: 'public_live',
      ok: true,
      httpStatus: 200,
      code: 'OK',
      latencyMs: 142,
      recordCount: 24,
      sourceUrl: 'https://apicarga.ons.org.br/api/energia-agora',
      message: 'OK',
    });
    const searchA = await insertSearchHistory(db1, userAId, {
      scope: 'sinmaps',
      query: 'Itaipu',
      resultCount: 5,
    });

    // 7. User B cannot read or delete User A records
    assert.equal((await listSavedAssets(db1, userBId)).length, 0);
    assert.equal((await listApiHistory(db1, userBId)).length, 0);
    assert.equal((await listSearchHistory(db1, userBId)).length, 0);
    assert.equal(await deleteSavedAssetEntry(db1, userBId, assetA.id), false);
    assert.equal(await deleteApiHistoryEntry(db1, userBId, apiA.id), false);
    assert.equal(await deleteSearchHistoryEntry(db1, userBId, searchA.id), false);

    // 8. Logout invalidates session cookie
    await auth1.api.signOut({
      headers: new Headers({ cookie: cookieA }),
    });
    const afterLogout = await auth1.api.getSession({
      headers: new Headers({ cookie: cookieA }),
    });
    assert.equal(afterLogout, null);

    // 9. Close and reopen SQLite WAL database to prove real durability
    await db1.close();
    const db2 = createAppDatabase({ sqlitePath: filePath });
    const prefsA = await loadOrCreateUserPreferences(db2, {
      id: userAId,
      email: 'engenheiro.a@infraenergia.local',
      name: 'Engenheiro A',
    });
    assert.equal(prefsA.lastTab, 'apis');
    assert.equal(prefsA.preferredArea, 'NE');
    assert.equal(prefsA.preferredDays, 14);
    assert.equal(prefsA.voltageFilter, '500');
    assert.equal(prefsA.sintegreUsernameHint, 'operador.ne@ons.local');

    const persistedAssets = await listSavedAssets(db2, userAId);
    assert.equal(persistedAssets.length, 1);
    assert.equal(persistedAssets[0].title, 'SE Ibiúna 500 kV');
    assert.equal((await listApiHistory(db2, userAId)).length, 1);
    assert.equal((await listSearchHistory(db2, userAId)).length, 1);

    // 10. Owner A can delete own records
    assert.equal(await deleteSavedAssetEntry(db2, userAId, assetA.id), true);
    assert.equal(await deleteApiHistoryEntry(db2, userAId, apiA.id), true);
    assert.equal(await deleteSearchHistoryEntry(db2, userAId, searchA.id), true);
    assert.equal((await listSavedAssets(db2, userAId)).length, 0);

    await db2.close();
  } finally {
    if (prevHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = prevHost;
    if (prevGoogleId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevGoogleId;
    if (prevGoogleSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevGoogleSecret;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
