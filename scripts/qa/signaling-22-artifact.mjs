// Real loopback HTTP + WebSocket smoke of the standalone bundle. No production endpoints.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const [artifactArg, wsArg, reportArg] = process.argv.slice(2);
assert(artifactArg && wsArg && reportArg);
const artifact = resolve(artifactArg),
  ws = resolve(wsArg),
  report = resolve(reportArg);
const require = createRequire(join(ws, 'package.json')),
  { WebSocket } = require('./index.js');
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const plusLimits = {
    maxFileBytes: 1024 ** 3,
    maxScreenWidth: 2560,
    maxScreenHeight: 1440,
    maxScreenFps: 60,
  },
  basicLimits = {
    maxFileBytes: 20 * 1024 ** 2,
    maxScreenWidth: 1280,
    maxScreenHeight: 720,
    maxScreenFps: 30,
  };
const people = new Map([
  ['a'.repeat(43), { userId: id(91), hasPlus: true }],
  ['b'.repeat(43), { userId: id(92), hasPlus: false }],
]);
let currentPlus = true,
  child;
const sockets = [];
const api = createServer(async (request, response) => {
  const chunks = [];
  for await (const bytes of request) chunks.push(bytes);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  response.setHeader('content-type', 'application/json');
  if (request.url === '/v1/internal/room-authorize') {
    const person = people.get(body.token);
    if (!person) {
      response.statusCode = 403;
      response.end(JSON.stringify({ allowed: false, reason: 'ROOM_ACCESS_DENIED' }));
      return;
    }
    response.end(
      JSON.stringify({
        allowed: true,
        kind: 'registered',
        ...person,
        displayName: person.userId === id(91) ? 'Trusted One' : 'Trusted Two',
        planLimits: person.hasPlus ? plusLimits : basicLimits,
      }),
    );
    return;
  }
  if (request.url?.startsWith('/v1/internal/users/')) {
    response.end(
      JSON.stringify({ displayName: 'Trusted One', isAdult: true, hasPlus: currentPlus }),
    );
    return;
  }
  response.end(JSON.stringify({ ok: true }));
});
async function freePort() {
  const server = createNetServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
}
async function waitFor(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = check();
    if (result) return result;
    await delay(50);
  }
  throw new Error('Timed out waiting for isolated signaling message');
}
async function connect(port) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`),
    messages = [];
  socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
  sockets.push(socket);
  await once(socket, 'open');
  return { socket, messages };
}
try {
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  const apiPort = api.address().port,
    port = await freePort();
  const env = Object.fromEntries(
    [
      'SystemRoot',
      'WINDIR',
      'PATH',
      'PATHEXT',
      'TEMP',
      'TMP',
      'USERPROFILE',
      'APPDATA',
      'LOCALAPPDATA',
    ]
      .filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]]),
  );
  Object.assign(env, {
    PORT: String(port),
    ACCOUNT_API_URL: `http://127.0.0.1:${apiPort}`,
    INTERNAL_SIGNALING_SECRET: 'isolated-signaling-secret-'.repeat(2),
    ALLOWED_ORIGIN: '*',
    LOCAL_TURN_URLS: 'turn:127.0.0.1:3478?transport=udp,turns:127.0.0.1:443?transport=tcp',
    LOCAL_TURN_SECRET: 'isolated-turn-secret-'.repeat(3),
  });
  const fd = openSync(report + '.log', 'w');
  try {
    child = spawn(process.execPath, [artifact], {
      env,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
    });
  } finally {
    closeSync(fd);
  }
  let health;
  for (let attempt = 0; attempt < 100; attempt++) {
    assert.equal(child.exitCode, null, 'Bundle exited');
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) {
        health = await response.json();
        break;
      }
    } catch {
      /* Starting. */
    }
    await delay(50);
  }
  assert.equal(health?.version, '0.1.22');
  const roomId = 'ABCDEFGH2345',
    first = await connect(port);
  first.socket.send(
    JSON.stringify({
      type: 'create-room',
      roomId,
      clientId: id(1),
      sessionId: 'session-one-12345',
      name: 'Client One',
      authToken: 'a'.repeat(43),
      hasPlus: false,
    }),
  );
  const joined = await waitFor(() =>
    first.messages.find((message) => message.type === 'joined-room'),
  );
  assert.equal(joined.participants[0].hasPlus, true);
  assert.deepEqual(joined.planLimits, plusLimits);
  const second = await connect(port);
  second.socket.send(
    JSON.stringify({
      type: 'join-room',
      roomId,
      clientId: id(2),
      sessionId: 'session-two-12345',
      name: 'Client Two',
      authToken: 'b'.repeat(43),
      hasPlus: true,
    }),
  );
  const secondJoined = await waitFor(() =>
    second.messages.find((message) => message.type === 'joined-room'),
  );
  assert.equal(secondJoined.participants.find((person) => person.id === id(2)).hasPlus, false);
  assert.deepEqual(secondJoined.planLimits, basicLimits);
  const ice = first.messages.find((message) => message.type === 'ice-config');
  assert(
    ice.iceServers.some(
      (server) =>
        Array.isArray(server.urls) && server.urls.includes('turns:127.0.0.1:443?transport=tcp'),
    ),
  );
  currentPlus = false;
  first.socket.send(
    JSON.stringify({ type: 'update-profile', name: 'Spoofed Plus', hasPlus: true }),
  );
  await waitFor(() =>
    second.messages.find(
      (message) =>
        message.type === 'participant-updated' &&
        message.participant.id === id(1) &&
        message.participant.hasPlus === false,
    ),
  );
  const denied = await connect(port);
  denied.socket.send(
    JSON.stringify({
      type: 'join-room',
      roomId,
      clientId: id(3),
      sessionId: 'session-three-12345',
      name: 'Denied',
      authToken: 'c'.repeat(43),
    }),
  );
  await waitFor(() =>
    denied.messages.find((message) => message.type === 'error' && message.fatal === true),
  );
  assert(!denied.messages.some((message) => message.type === 'joined-room'));
  const result = {
    passed: true,
    version: health.version,
    wsVersion: JSON.parse(readFileSync(join(ws, 'package.json'))).version,
    productionTraffic: false,
    checks: [
      'standalone bundle starts',
      'server-owned Plus badge wins over client assertions',
      'Basic cannot spoof Plus',
      'trusted plan limits forwarded',
      'local TURN/TLS443 URLs retained',
      'trusted badge revoke broadcast',
      'denied private authorization never joins',
    ],
  };
  writeFileSync(report, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result));
} finally {
  for (const socket of sockets) socket.terminate();
  if (child) child.kill();
  await new Promise((done) => api.close(done));
}
