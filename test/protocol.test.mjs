import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_INCOMING_BYTES, MessageDecoder, ProtocolError, encodeMessage } from '../native-host/src/protocol.js';

test('encodeMessage writes a little-endian length prefix and UTF-8 JSON', () => {
  const buf = encodeMessage({ type: 'pong', text: 'é' });
  const body = Buffer.from(JSON.stringify({ type: 'pong', text: 'é' }), 'utf8');
  assert.equal(buf.readUInt32LE(0), body.length);
  assert.deepEqual(buf.subarray(4), body);
});

test('encodeMessage refuses messages over the 1 MB browser limit', () => {
  assert.throws(() => encodeMessage({ big: 'x'.repeat(1024 * 1024) }), (e) => e instanceof ProtocolError && e.code === 'MESSAGE_TOO_LARGE');
});

test('decoder handles frames split across arbitrary chunk boundaries', () => {
  const d = new MessageDecoder();
  const wire = Buffer.concat([encodeMessage({ type: 'ping' }), encodeMessage({ type: 'launch', id: 'a1' })]);
  const frames = [];
  for (let i = 0; i < wire.length; i++) frames.push(...d.push(wire.subarray(i, i + 1)));
  assert.deepEqual(frames, [{ value: { type: 'ping' } }, { value: { type: 'launch', id: 'a1' } }]);
  assert.equal(d.pendingBytes, 0);
});

test('decoder returns several frames from one chunk', () => {
  const d = new MessageDecoder();
  const frames = d.push(Buffer.concat([encodeMessage(1), encodeMessage('two'), encodeMessage([3])]));
  assert.deepEqual(frames.map((f) => f.value), [1, 'two', [3]]);
});

test('decoder reports invalid JSON but stays in sync', () => {
  const d = new MessageDecoder();
  const bad = Buffer.from('{nope', 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(bad.length);
  const frames = d.push(Buffer.concat([header, bad, encodeMessage({ type: 'ping' })]));
  assert.equal(frames[0].error, 'invalid JSON');
  assert.deepEqual(frames[1], { value: { type: 'ping' } });
});

test('decoder rejects a declared length above the limit without buffering it', () => {
  const d = new MessageDecoder();
  const header = Buffer.alloc(4);
  header.writeUInt32LE(MAX_INCOMING_BYTES + 1);
  assert.throws(() => d.push(header), (e) => e.code === 'MESSAGE_TOO_LARGE');
});
