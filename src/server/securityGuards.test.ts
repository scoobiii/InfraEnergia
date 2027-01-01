import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALLOWED_UPSTREAM_HOSTS,
  LruTtlCache,
  SerialIntervalQueue,
  SlidingWindowRateLimiter,
  extractBearerToken,
  isPrivateOrReservedIp,
  isSameOriginRequest,
  sanitizeCsvCell,
  validateQwenEndpointUrl,
  validateUpstreamUrl,
} from './securityGuards.ts';

test('ALLOWED_UPSTREAM_HOSTS includes official ONS, OpenInfraMap, Photon, and Nominatim hosts', () => {
  for (const host of [
    'sig.ons.org.br',
    'apicarga.ons.org.br',
    'dados.ons.org.br',
    'ons-aws-prod-opendata.s3.amazonaws.com',
    'integra.ons.org.br',
    'openinframap.org',
    'dadosabertos.aneel.gov.br',
    'photon.komoot.io',
    'nominatim.openstreetmap.org',
    'geo.infrasa.gov.br',
    'gishub.anp.gov.br',
  ]) {
    assert.equal(ALLOWED_UPSTREAM_HOSTS.has(host), true, `Missing allowlisted host: ${host}`);
  }
});

test('validateUpstreamUrl allows HTTPS allowlisted URLs and blocks HTTP, metadata, credentials, and unknown hosts', () => {
  assert.equal(validateUpstreamUrl('https://photon.komoot.io/api/?q=Itaipu').ok, true);
  assert.equal(validateUpstreamUrl('https://nominatim.openstreetmap.org/search?q=SP').ok, true);
  assert.equal(validateUpstreamUrl('http://openinframap.org/map.json').ok, false);
  assert.equal(validateUpstreamUrl('https://evil.example.com/steal').ok, false);
  assert.equal(validateUpstreamUrl('https://169.254.169.254/latest/meta-data/').ok, false);
  assert.equal(validateUpstreamUrl('https://user:pass@openinframap.org/map.json').ok, false);
  assert.equal(validateUpstreamUrl('not-a-url').ok, false);
});

test('isPrivateOrReservedIp detects loopback, RFC1918, CGNAT, link-local, and IPv6 private ranges', () => {
  for (const ip of [
    'localhost',
    '127.0.0.1',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '::1',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    'metadata.google.internal',
  ]) {
    assert.equal(isPrivateOrReservedIp(ip), true, `Should block ${ip}`);
  }
  assert.equal(isPrivateOrReservedIp('sig.ons.org.br'), false);
  assert.equal(isPrivateOrReservedIp('172.32.0.1'), false);
  assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);
});

test('validateQwenEndpointUrl accepts HTTPS public or HTTP loopback only and blocks metadata/LAN HTTP', () => {
  assert.equal(validateQwenEndpointUrl('http://localhost:8080/v1').ok, true);
  assert.equal(validateQwenEndpointUrl('http://127.0.0.1:11434/v1').ok, true);
  assert.equal(validateQwenEndpointUrl('https://qwen.example.com/v1').ok, true);
  assert.equal(validateQwenEndpointUrl('http://192.168.1.50:8080/v1').ok, false);
  assert.equal(validateQwenEndpointUrl('http://169.254.169.254/v1').ok, false);
  assert.equal(validateQwenEndpointUrl('https://metadata.google.internal/v1').ok, false);
  assert.equal(validateQwenEndpointUrl('http://public.example.com/v1').ok, false);
});

test('LruTtlCache enforces TTL expiry and bounded LRU eviction', () => {
  const cache = new LruTtlCache<string>({ maxEntries: 2, defaultTtlMs: 5_000 });
  cache.set('a', '1', 5_000, 1_000);
  cache.set('b', '2', 5_000, 1_000);
  // Access 'a' so 'b' becomes least recently used
  assert.equal(cache.get('a', 1_500)?.data, '1');
  cache.set('c', '3', 5_000, 2_000);
  assert.equal(cache.get('b', 2_000), null);
  assert.equal(cache.get('a', 2_000)?.data, '1');
  assert.equal(cache.get('c', 2_000)?.data, '3');
  assert.equal(cache.stats().evictions, 1);

  // Expiry check
  assert.equal(cache.get('a', 7_500), null);
  assert.equal(cache.stats().size, 1);
});

test('SlidingWindowRateLimiter allows up to maxRequests then returns 429 metadata until window slides', () => {
  const limiter = new SlidingWindowRateLimiter({ maxRequests: 2, windowMs: 10_000 });
  const r1 = limiter.check('ip:1', 1_000);
  const r2 = limiter.check('ip:1', 2_000);
  const r3 = limiter.check('ip:1', 3_000);
  const r4 = limiter.check('ip:1', 11_500);

  assert.equal(r1.allowed, true);
  assert.equal(r1.remaining, 1);
  assert.equal(r2.allowed, true);
  assert.equal(r2.remaining, 0);
  assert.equal(r3.allowed, false);
  assert.ok(r3.retryAfterSec >= 1);
  assert.equal(r4.allowed, true);
});

test('SerialIntervalQueue spaces tasks by minIntervalMs and rejects overflow', async () => {
  const queue = new SerialIntervalQueue(35, 2);
  const starts: number[] = [];
  const t1 = queue.schedule(async () => {
    starts.push(Date.now());
    return 'one';
  });
  const t2 = queue.schedule(async () => {
    starts.push(Date.now());
    return 'two';
  });
  await assert.rejects(
    queue.schedule(async () => 'three'),
    /NOMINATIM_QUEUE_FULL/
  );
  const results = await Promise.all([t1, t2]);
  assert.deepEqual(results, ['one', 'two']);
  assert.ok(starts[1] - starts[0] >= 25, `Expected spacing >=25ms, got ${starts[1] - starts[0]}ms`);
});

test('extractBearerToken and isSameOriginRequest validate headers cleanly', () => {
  assert.equal(extractBearerToken('Bearer abc.def.ghi'), 'abc.def.ghi');
  assert.equal(extractBearerToken('Basic abc'), null);
  assert.equal(extractBearerToken(undefined), null);

  assert.equal(isSameOriginRequest(undefined, 'localhost:3000'), true);
  assert.equal(isSameOriginRequest('https://app.example.com', 'app.example.com'), true);
  assert.equal(
    isSameOriginRequest('https://app.example.com', 'internal:3000', 'app.example.com'),
    true
  );
  assert.equal(isSameOriginRequest('https://evil.example.com', 'app.example.com'), false);
  assert.equal(isSameOriginRequest('not-a-url', 'app.example.com'), false);
});

test('sanitizeCsvCell neutralizes spreadsheet formulas and quotes delimiters', () => {
  assert.equal(sanitizeCsvCell('=CMD|calc'), "'=CMD|calc");
  assert.equal(sanitizeCsvCell('+1+1'), "'+1+1");
  assert.equal(sanitizeCsvCell('-5'), "'-5");
  assert.equal(sanitizeCsvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(sanitizeCsvCell('a;b'), '"a;b"');
  assert.equal(sanitizeCsvCell('ok "quoted"'), '"ok ""quoted"""');
  assert.equal(sanitizeCsvCell('plain'), 'plain');
});
