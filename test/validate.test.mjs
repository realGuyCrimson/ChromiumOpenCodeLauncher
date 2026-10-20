import assert from 'node:assert/strict';
import test from 'node:test';
import { isLoopbackHostname, validatePairUrl, validateRequest, validateServiceUrl } from '../native-host/src/validate.js';

test('accepts the two documented requests', () => {
  assert.deepEqual(validateRequest({ type: 'launch' }), { ok: true, request: { type: 'launch', id: undefined } });
  assert.deepEqual(validateRequest({ type: 'ping', id: 'abc_123' }), { ok: true, request: { type: 'ping', id: 'abc_123' } });
});

test('rejects anything that could smuggle a command or path', () => {
  const cases = [
    null,
    'launch',
    [],
    {},
    { type: 'exec' },
    { type: 'launch', cmd: 'calc.exe' },
    { type: 'launch', opencode_path: 'C:\\evil.exe' },
    { type: 'launch', args: ['--hostname', '0.0.0.0'] },
    { type: 'launch', id: 'has space' },
    { type: 'launch', id: 'x'.repeat(65) },
    { type: 'launch', id: 5 },
    { type: ['launch'] },
  ];
  for (const c of cases) {
    const r = validateRequest(c);
    assert.equal(r.ok, false, JSON.stringify(c));
    assert.match(r.code, /^(INVALID_REQUEST|UNSUPPORTED_REQUEST)$/);
  }
});

test('loopback detection', () => {
  for (const h of ['127.0.0.1', '127.1.2.3', 'localhost', '[::1]']) assert.ok(isLoopbackHostname(h), h);
  for (const h of ['0.0.0.0', '192.168.1.10', '10.0.0.1', 'example.com', '127.0.0.1.nip.io', '[::]', '128.0.0.1', '127.0.0.256']) {
    assert.ok(!isLoopbackHostname(h), h);
  }
});

test('service URL must be a bare loopback http(s) origin', () => {
  assert.deepEqual(validateServiceUrl('http://127.0.0.1:45278'), { ok: true, origin: 'http://127.0.0.1:45278' });
  assert.equal(validateServiceUrl('http://localhost:4096/').ok, true);
  for (const bad of [
    'http://0.0.0.0:4096',
    'http://192.168.0.5:4096',
    'http://user:pw@127.0.0.1:4096',
    'http://127.0.0.1:4096/some/path',
    'http://127.0.0.1:4096/?x=1',
    'file:///C:/x',
    'javascript:alert(1)',
    'not a url',
    42,
  ]) {
    assert.equal(validateServiceUrl(bad).ok, false, String(bad));
  }
});

test('pairing link must be /auth/connect/<code> on the service origin', () => {
  const origin = 'http://127.0.0.1:45278';
  assert.deepEqual(validatePairUrl(`${origin}/auth/connect/AbC-12_xyz789QW`, origin), { ok: true, url: `${origin}/auth/connect/AbC-12_xyz789QW` });
  for (const bad of [
    'http://127.0.0.1:9999/auth/connect/AbC12xyz789QW',
    'http://192.168.0.5:45278/auth/connect/AbC12xyz789QW',
    `${origin}/auth/connect/short`,
    `${origin}/auth/connect/AbC12xyz789QW?next=https://evil.example`,
    `${origin}/auth/connect/AbC12xyz789QW#x`,
    `${origin}/auth/connect/../../admin`,
    `${origin}/other/AbC12xyz789QW`,
  ]) {
    assert.equal(validatePairUrl(bad, origin).ok, false, bad);
  }
});
