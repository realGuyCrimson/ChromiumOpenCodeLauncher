import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { NATIVE_HOST, decideLaunch, describeNativeError, isAddressBarSearchForTrigger, isSafeTargetUrl } from '../extension/lib/policy.js';
import { HOST_NAME } from '../native-host/src/host.js';
import { ROOT } from './helpers.mjs';

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'rules.json'), 'utf8'));

test('manifest: MV3, pinned ID, and only the permissions the design needs', () => {
  assert.equal(manifest.manifest_version, 3);
  const der = Buffer.from(manifest.key, 'base64');
  const hex = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
  const id = [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
  assert.equal(id, 'gbcbaeookeochkfbglkclhclgcachemi');
  assert.deepEqual([...manifest.permissions].sort(), ['declarativeNetRequestWithHostAccess', 'nativeMessaging', 'webNavigation']);
  assert.deepEqual(manifest.host_permissions, ['http://open.code/*', 'https://open.code/*']);
  assert.equal(manifest.web_accessible_resources, undefined, 'launch.html must not be reachable from web pages');
  for (const size of Object.keys(manifest.icons)) assert.ok(fs.existsSync(path.join(ROOT, 'extension', manifest.icons[size])));
  assert.equal(NATIVE_HOST, HOST_NAME);
});

test('DNR rule: matches http(s)://open.code/ only', () => {
  assert.equal(rules.length, 1);
  const re = new RegExp(rules[0].condition.regexFilter, 'i');
  for (const u of ['http://open.code/', 'https://open.code/', 'http://open.code/anything?x=1', 'http://open.code:8080/', 'http://open.code./']) {
    assert.ok(re.test(u), u);
  }
  for (const u of ['http://open.codes/', 'http://x.open.code/', 'http://open.code.evil.com/', 'https://example.com/?u=http://open.code/', 'http://opencode/']) {
    assert.ok(!re.test(u), u);
  }
  assert.deepEqual(rules[0].condition.resourceTypes, ['main_frame']);
  assert.equal(rules[0].action.redirect.extensionPath, '/launch.html');
});

test('decideLaunch: only address bar and bookmark navigations launch without asking', () => {
  for (const t of ['typed', 'generated', 'auto_bookmark', 'keyword', 'keyword_generated']) {
    assert.equal(decideLaunch({ transitionType: t, transitionQualifiers: ['from_address_bar'] }).auto, true, t);
  }
  for (const t of ['link', 'form_submit', 'reload', 'auto_toplevel', 'start_page', 'manual_subframe', undefined]) {
    assert.equal(decideLaunch({ transitionType: t, transitionQualifiers: [] }).auto, false, String(t));
  }
  assert.equal(decideLaunch({ transitionType: 'typed', transitionQualifiers: ['forward_back'] }).auto, false);
  assert.deepEqual(decideLaunch(null), { auto: false, reason: 'unknown' });
});

test('address-bar search detection is exact and engine-agnostic', () => {
  const nav = (url, transitionType = 'generated', transitionQualifiers = ['from_address_bar']) => ({ url, transitionType, transitionQualifiers });
  for (const u of [
    'https://www.google.com/search?client=opera&q=open.code&sourceid=opera&ie=UTF-8&oe=UTF-8',
    'https://www.bing.com/search?q=open.code&form=OPERAS',
    'https://duckduckgo.com/?q=open.code&t=opera',
    'https://search.yahoo.com/search?fr=opera&p=open.code',
    'https://yandex.com/search/?text=open.code',
    'https://www.google.com/search?q=Open.Code',
    'https://www.google.com/search?q=open.code+',
  ]) {
    assert.ok(isAddressBarSearchForTrigger(nav(u)), u);
  }
  for (const n of [
    nav('https://www.google.com/search?q=open.codes'),
    nav('https://www.google.com/search?q=how+to+open.code'),
    nav('https://www.google.com/search?q=%22open.code%22'),
    nav('https://www.google.com/search?q=open.code', 'form_submit'),
    nav('https://www.google.com/search?q=open.code', 'link'),
    nav('https://www.google.com/search?q=open.code', 'typed'),
    nav('https://www.google.com/search?q=open.code', 'generated', ['forward_back']),
    nav('chrome://history/?q=open.code'),
    nav('not a url'),
  ]) {
    assert.ok(!isAddressBarSearchForTrigger(n), JSON.stringify(n));
  }
});

test('isSafeTargetUrl: loopback http(s) only', () => {
  assert.ok(isSafeTargetUrl('http://127.0.0.1:45278/auth/connect/AbCdEf0123456789'));
  assert.ok(isSafeTargetUrl('http://localhost:4096/'));
  for (const u of ['https://evil.example/', 'http://192.168.1.2:4096/', 'javascript:alert(1)', 'http://u:p@127.0.0.1/', 'file:///C:/', null]) {
    assert.ok(!isSafeTargetUrl(u), String(u));
  }
});

test('native messaging errors map to actionable codes', () => {
  assert.equal(describeNativeError('Specified native messaging host not found.').code, 'HOST_NOT_FOUND');
  assert.equal(describeNativeError('Access to the specified native messaging host is forbidden.').code, 'HOST_FORBIDDEN');
  assert.equal(describeNativeError('Native host has exited.').code, 'HOST_EXITED');
  assert.equal(describeNativeError('Error when communicating with the native messaging host.').code, 'HOST_PROTOCOL');
  assert.equal(describeNativeError(undefined).code, 'HOST_DISCONNECTED');
});
