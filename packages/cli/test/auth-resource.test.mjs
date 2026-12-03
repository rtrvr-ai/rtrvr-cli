import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { getConfigPath, loadConfig, saveConfig } from './.dist/config.js';
import { streamExecutionEvents } from './.dist/events.js';
import {
  absolutizePollUrl,
  pollCliOAuth,
  startCliOAuth,
  validateOAuthBaseUrl,
  validateVerificationUrl,
} from './.dist/oauth.js';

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

test('saveConfig writes config.json atomically with 0600 permissions and replaces looser existing files without TOCTOU', async (t) => {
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
    const looseStat = await stat(configPath);
    assert.equal(looseStat.mode & 0o777, 0o644);

    config.apiKey = 'rtrvr_secret_rotated_key';
    await saveConfig(config);
    const tightenedStat = await stat(configPath);
    assert.equal(tightenedStat.mode & 0o777, 0o600, 'existing config.json must be replaced atomically at 0600');
    assert.notEqual(tightenedStat.ino, looseStat.ino, 'atomic rename must replace inode rather than writing in place');
  }

  const persisted = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(persisted.apiKey, config.apiKey);
  const entries = await readdir(tempDir);
  assert.deepEqual(entries, ['config.json'], 'no temporary config files should remain after saveConfig');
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

test('absolutizePollUrl preserves path-prefixed emulator/proxy mounts and blocks prefix escapes and network-path refs', () => {
  const emulatorBase = 'http://127.0.0.1:5002/rtrvr-extension-functions/us-central1/cliAuthServer';
  assert.equal(
    absolutizePollUrl(emulatorBase, '/cli/auth/v2/status'),
    `${emulatorBase}/cli/auth/v2/status`,
  );
  assert.equal(
    absolutizePollUrl(`${emulatorBase}/`, '/cli/auth/poll?session_id=abc123'),
    `${emulatorBase}/cli/auth/poll?session_id=abc123`,
  );
  assert.equal(
    absolutizePollUrl('https://proxy.example.test/mount', '/mount/cli/auth/v2/status'),
    'https://proxy.example.test/mount/cli/auth/v2/status',
  );
  assert.equal(
    absolutizePollUrl('https://proxy.example.test/mount', 'cli/auth/v2/status'),
    'https://proxy.example.test/mount/cli/auth/v2/status',
  );

  // Network-path references (// and /\)
  assert.throws(() => absolutizePollUrl(emulatorBase, '//attacker.invalid/steal'), /cross-origin/i);
  assert.throws(() => absolutizePollUrl(emulatorBase, '/\\attacker.invalid/steal'), /cross-origin/i);
  assert.throws(() => absolutizePollUrl(emulatorBase, '\\\\attacker.invalid\\steal'), /cross-origin/i);

  // Path traversal and sibling prefix escape attempts
  assert.throws(() => absolutizePollUrl(emulatorBase, '/../otherFn/status'), /escapes base path/i);
  assert.throws(() => absolutizePollUrl(emulatorBase, '../otherFn/status'), /escapes base path/i);
  assert.throws(
    () => absolutizePollUrl('https://proxy.example.test/mount', '/mount/../escape'),
    /escapes base path/i,
  );
  assert.throws(
    () => absolutizePollUrl(emulatorBase, 'http://127.0.0.1:5002/rtrvr-extension-functions/us-central1/cliAuthServerEvil/status'),
    /escapes base path/i,
  );
  assert.throws(
    () => absolutizePollUrl(emulatorBase, 'http://127.0.0.1:5002/other/status'),
    /escapes base path/i,
  );
});

test('validateOAuthBaseUrl rejects insecure or credentialed base URLs before any start/poll/exchange fetch', async (t) => {
  assert.equal(validateOAuthBaseUrl('https://cli.example.test/'), 'https://cli.example.test');
  assert.equal(
    validateOAuthBaseUrl('http://127.0.0.1:5002/rtrvr-extension-functions/us-central1/cliAuthServer/'),
    'http://127.0.0.1:5002/rtrvr-extension-functions/us-central1/cliAuthServer',
  );
  assert.throws(() => validateOAuthBaseUrl('http://cli.example.test'), /HTTPS is required/i);
  assert.throws(() => validateOAuthBaseUrl('https://user:pass@cli.example.test'), /credentials/i);
  assert.throws(() => validateOAuthBaseUrl('http://user:pass@127.0.0.1:5002'), /credentials/i);

  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return jsonResponse(200, { status: 'approved', apiKey: 'should_not_run' });
  };

  for (const badBase of ['http://cli.example.test', 'https://user:pass@cli.example.test']) {
    await assert.rejects(startCliOAuth(badBase), /HTTPS is required|credentials/i);
    await assert.rejects(
      pollCliOAuth(badBase, {
        protocolVersion: 2,
        sessionId: 'sess-no-poll-url',
        intervalMs: 1_000,
        codeVerifier: 'verifier',
        raw: {},
      }),
      /HTTPS is required|credentials/i,
    );
  }
  assert.equal(fetchCalled, false, 'fetch must never execute for rejected OAuth base URLs');
});

test('OAuth requests enforce redirect: error and reject redirected responses on start, poll, and exchange', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const seenRedirects = [];
  globalThis.fetch = async (_url, init) => {
    seenRedirects.push(init?.redirect);
    return new Response(JSON.stringify({ sessionId: 'redirected' }), {
      status: 302,
      headers: { location: 'https://evil.invalid/steal' },
    });
  };
  await assert.rejects(startCliOAuth('https://cli.example.test'), /redirect/i);
  assert.deepEqual(seenRedirects, ['error']);

  // Also reject when response.redirected is true with a 200 status
  globalThis.fetch = async (_url, init) => {
    assert.equal(init?.redirect, 'error');
    const res = jsonResponse(200, { status: 'approved', apiKey: 'leaked' });
    Object.defineProperty(res, 'redirected', { value: true });
    return res;
  };
  await assert.rejects(
    pollCliOAuth('https://cli.example.test', {
      protocolVersion: 2,
      sessionId: 'sess-redir',
      intervalMs: 1_000,
      codeVerifier: 'verifier',
      raw: {},
    }),
    /redirect/i,
  );

  // Path-prefixed emulator flow succeeds end-to-end with redirect: error
  const emulatorBase = 'http://127.0.0.1:5002/rtrvr-extension-functions/us-central1/cliAuthServer';
  const requestedUrls = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(init?.redirect, 'error');
    requestedUrls.push(String(url));
    if (String(url).endsWith('/cli/auth/v2/start')) {
      return jsonResponse(200, {
        sessionId: 'emu-sess',
        verificationUrl: 'https://rtrvr.ai/cli-auth?session=emu-sess&code=ABCD-1234&v=2&client=rtrvr-cli',
        statusUrl: '/cli/auth/v2/status',
        intervalMs: 1_000,
      });
    }
    if (String(url).includes('/cli/auth/v2/status')) {
      return jsonResponse(200, { status: 'approved' });
    }
    return jsonResponse(200, { status: 'approved', apiKey: 'rtrvr_emulator_ok' });
  };
  const started = await startCliOAuth(emulatorBase);
  assert.equal(started.pollUrl, `${emulatorBase}/cli/auth/v2/status`);
  const polled = await pollCliOAuth(emulatorBase, started);
  assert.equal(polled.apiKey, 'rtrvr_emulator_ok');
  assert.deepEqual(requestedUrls, [
    `${emulatorBase}/cli/auth/v2/start`,
    `${emulatorBase}/cli/auth/v2/status?session_id=emu-sess`,
    `${emulatorBase}/cli/auth/v2/exchange`,
  ]);
});

test('validateVerificationUrl accepts HTTPS/loopback OAuth URLs and rejects unsafe schemes or shell/control chars', async (t) => {
  assert.equal(
    validateVerificationUrl('https://rtrvr.ai/cli-auth?session=abc_123&code=ABCD-1234&v=2&client=rtrvr-cli'),
    'https://rtrvr.ai/cli-auth?session=abc_123&code=ABCD-1234&v=2&client=rtrvr-cli',
  );
  assert.equal(
    validateVerificationUrl('https://rtrvr.ai/cloud?view=api-keys&next=https%3A%2F%2Frtrvr.ai'),
    'https://rtrvr.ai/cloud?view=api-keys&next=https%3A%2F%2Frtrvr.ai',
  );
  assert.equal(
    validateVerificationUrl('http://localhost:3000/cli-auth?session=abc&code=1234'),
    'http://localhost:3000/cli-auth?session=abc&code=1234',
  );
  assert.equal(
    validateVerificationUrl('http://127.0.0.1:3000/cli-auth'),
    'http://127.0.0.1:3000/cli-auth',
  );

  for (const badUrl of [
    'http://rtrvr.ai/cli-auth',
    'javascript:alert(1)',
    'file:///C:/Windows/System32/calc.exe',
    'https://user:pass@rtrvr.ai/cli-auth',
    'https://rtrvr.ai/cli-auth?a=1|calc',
    'https://rtrvr.ai/cli-auth?a=1^calc',
    'https://rtrvr.ai/cli-auth?a=%COMSPEC%',
    'https://rtrvr.ai/cli-auth?a=1<x',
    'https://rtrvr.ai/cli-auth?a=1>x',
    'https://rtrvr.ai/cli-auth?a="quoted"',
    "https://rtrvr.ai/cli-auth?a='quoted'",
    'https://rtrvr.ai/cli-auth?a=`whoami`',
    'https://rtrvr.ai/cli-auth\r\ncalc',
    'https://rtrvr.ai/cli-auth?a=1 && calc',
    'https://rtrvr.ai/cli-auth?a=1&&calc',
    'https://rtrvr.ai/cli-auth&calc',
  ]) {
    assert.throws(() => validateVerificationUrl(badUrl), /Refusing|Invalid/i, badUrl);
  }

  // startCliOAuth must reject an unsafe verificationUrl returned by the server
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => jsonResponse(200, {
    sessionId: 'bad-verify',
    verificationUrl: 'https://rtrvr.ai/cli-auth|calc.exe',
  });
  await assert.rejects(startCliOAuth('https://cli.example.test'), /forbidden/i);
});
