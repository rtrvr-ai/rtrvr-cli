import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { getConfigPath, loadConfig, saveConfig } from './.dist/config.js';
import { streamExecutionEvents } from './.dist/events.js';
import { absolutizePollUrl, pollCliOAuth, startCliOAuth } from './.dist/oauth.js';

function jsonResponse(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('CLI login prefers v2 and falls back to the unchanged v1 bootstrap', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('/cli/auth/v2/start')) return jsonResponse(404, { error: 'Not found' });
    return jsonResponse(200, {
      sessionId: 'legacy-session',
      pollUrl: '/cli/auth/poll',
      intervalMs: 10,
    });
  };

  const started = await startCliOAuth('https://cli.example.test');
  assert.equal(started.protocolVersion, 1);
  assert.equal(started.codeVerifier, undefined);
  assert.equal(started.intervalMs, 1_000);
  assert.deepEqual(calls.map((url) => new URL(url).pathname), [
    '/cli/auth/v2/start',
    '/cli/auth/start',
  ]);
});

test('CLI poll keeps one request in flight and stops immediately after approval', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let inFlight = 0;
  let maxInFlight = 0;
  let statusCalls = 0;
  let exchangeCalls = 0;
  globalThis.fetch = async (url) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    if (String(url).includes('/status')) {
      statusCalls += 1;
      return jsonResponse(200, { status: 'approved' });
    }
    exchangeCalls += 1;
    return jsonResponse(200, { status: 'approved', apiKey: 'rtrvr_once' });
  };

  const result = await pollCliOAuth('https://cli.example.test', {
    protocolVersion: 2,
    sessionId: 'v2-session',
    pollUrl: '/cli/auth/v2/status',
    intervalMs: 1_000,
    codeVerifier: 'verifier',
    raw: {},
  });
  assert.equal(result.apiKey, 'rtrvr_once');
  assert.equal(maxInFlight, 1);
  assert.equal(statusCalls, 1);
  assert.equal(exchangeCalls, 1);
});

test('unterminated SSE input fails at the one MiB buffer cap', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${'x'.repeat(1_048_576)}`));
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

  await assert.rejects(
    streamExecutionEvents({
      baseUrl: 'https://cli.example.test',
      token: 'test-token',
      trajectoryId: 'trajectory',
      onEvent: () => assert.fail('oversized event must never be delivered'),
    }),
    /oversized or unterminated event/,
  );
});

test('saveConfig writes config.json with 0600 permissions and tightens looser existing files', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'rtrvr-cli-config-mode-'));
  const previousConfigDir = process.env.RTRVR_CONFIG_DIR;
  process.env.RTRVR_CONFIG_DIR = tempDir;
  t.after(async () => {
    if (previousConfigDir === undefined) delete process.env.RTRVR_CONFIG_DIR;
    else process.env.RTRVR_CONFIG_DIR = previousConfigDir;
    await rm(tempDir, { recursive: true, force: true });
  });

  const config = await loadConfig();
  config.apiKey = 'rtrvr_secret_test_key';
  config.authStorage = 'config';
  await saveConfig(config);

  const configPath = getConfigPath();
  if (process.platform !== 'win32') {
    const firstStat = await stat(configPath);
    assert.equal(firstStat.mode & 0o777, 0o600, 'newly created config.json must be 0600');

    await chmod(configPath, 0o644);
    assert.equal((await stat(configPath)).mode & 0o777, 0o644);

    await saveConfig(config);
    const tightenedStat = await stat(configPath);
    assert.equal(tightenedStat.mode & 0o777, 0o600, 'existing config.json must be tightened to 0600');
  }
});

test('absolutizePollUrl enforces same-origin and HTTPS (allowing loopback HTTP only when base is loopback)', () => {
  assert.equal(
    absolutizePollUrl('https://cli.example.test', '/cli/auth/v2/status'),
    'https://cli.example.test/cli/auth/v2/status',
  );
  assert.equal(
    absolutizePollUrl('https://cli.example.test', 'cli/auth/v2/status'),
    'https://cli.example.test/cli/auth/v2/status',
  );
  assert.equal(
    absolutizePollUrl('https://cli.example.test', 'https://cli.example.test/cli/auth/v2/status?a=1'),
    'https://cli.example.test/cli/auth/v2/status?a=1',
  );
  assert.equal(
    absolutizePollUrl('http://localhost:8787', 'http://localhost:8787/cli/auth/v2/status'),
    'http://localhost:8787/cli/auth/v2/status',
  );
  assert.equal(
    absolutizePollUrl('http://127.0.0.1:8787', '/cli/auth/v2/status'),
    'http://127.0.0.1:8787/cli/auth/v2/status',
  );

  // Cross-origin absolute and protocol-relative URLs
  assert.throws(
    () => absolutizePollUrl('https://cli.example.test', 'https://attacker.invalid/steal'),
    /cross-origin/i,
  );
  assert.throws(
    () => absolutizePollUrl('https://cli.example.test', '//attacker.invalid/steal'),
    /cross-origin/i,
  );
  assert.throws(
    () => absolutizePollUrl('https://cli.example.test', 'https://cli.example.test:8443/cli/auth/v2/status'),
    /cross-origin/i,
  );
  assert.throws(
    () => absolutizePollUrl('http://localhost:8787', 'http://127.0.0.1:8787/cli/auth/v2/status'),
    /cross-origin/i,
  );

  // Scheme downgrades and non-loopback HTTP
  assert.throws(
    () => absolutizePollUrl('https://cli.example.test', 'http://cli.example.test/cli/auth/v2/status'),
    /HTTPS is required/i,
  );
  assert.throws(
    () => absolutizePollUrl('https://cli.example.test', 'http://localhost:8787/cli/auth/v2/status'),
    /HTTPS is required/i,
  );
  assert.throws(
    () => absolutizePollUrl('http://cli.example.test', '/cli/auth/v2/status'),
    /HTTPS is required/i,
  );
  assert.throws(
    () => absolutizePollUrl('https://cli.example.test', 'javascript:alert(1)'),
    /HTTPS is required/i,
  );

  // Embedded credentials
  assert.throws(
    () => absolutizePollUrl('https://cli.example.test', 'https://user:pass@cli.example.test/cli/auth/v2/status'),
    /credentials/i,
  );
});

test('pollCliOAuth and startCliOAuth refuse cross-origin and insecure poll URLs before fetching', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return jsonResponse(200, { status: 'approved', apiKey: 'should_not_run' });
  };

  await assert.rejects(
    pollCliOAuth('https://cli.example.test', {
      protocolVersion: 2,
      sessionId: 'sess-1',
      pollUrl: 'https://evil.invalid/steal',
      intervalMs: 1_000,
      codeVerifier: 'verifier',
      raw: {},
    }),
    /cross-origin/i,
  );
  await assert.rejects(
    pollCliOAuth('https://cli.example.test', {
      protocolVersion: 2,
      sessionId: 'sess-1',
      pollUrl: 'http://cli.example.test/cli/auth/v2/status',
      intervalMs: 1_000,
      codeVerifier: 'verifier',
      raw: {},
    }),
    /HTTPS is required/i,
  );
  assert.equal(fetchCalled, false, 'fetch must not run for rejected poll URLs');

  globalThis.fetch = async () => jsonResponse(200, {
    sessionId: 'sess-2',
    statusUrl: 'https://evil.invalid/hijack',
  });
  await assert.rejects(
    startCliOAuth('https://cli.example.test'),
    /cross-origin/i,
  );
});

test('startCliOAuth warns on v2->v1 downgrade and fails closed when RTRVR_CLI_REQUIRE_PKCE=1', async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const previousRequirePkce = process.env.RTRVR_CLI_REQUIRE_PKCE;
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    if (previousRequirePkce === undefined) delete process.env.RTRVR_CLI_REQUIRE_PKCE;
    else process.env.RTRVR_CLI_REQUIRE_PKCE = previousRequirePkce;
  });

  // 1) Default downgrade logs a warning
  delete process.env.RTRVR_CLI_REQUIRE_PKCE;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/cli/auth/v2/start')) return jsonResponse(404, { error: 'Not found' });
    return jsonResponse(200, { sessionId: 'v1-session', pollUrl: '/cli/auth/poll' });
  };

  const started = await startCliOAuth('https://cli.example.test');
  assert.equal(started.protocolVersion, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /PKCE/i);
  assert.match(warnings[0], /RTRVR_CLI_REQUIRE_PKCE=1/);

  // 2) Opt-in RTRVR_CLI_REQUIRE_PKCE=1 fails closed across 404/405/501 without calling v1
  process.env.RTRVR_CLI_REQUIRE_PKCE = '1';
  for (const status of [404, 405, 501]) {
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(new URL(String(url)).pathname);
      return jsonResponse(status, { error: 'Not supported' });
    };
    await assert.rejects(
      startCliOAuth('https://cli.example.test'),
      /Refusing OAuth downgrade.*RTRVR_CLI_REQUIRE_PKCE/,
    );
    assert.deepEqual(calls, ['/cli/auth/v2/start']);
  }
});
