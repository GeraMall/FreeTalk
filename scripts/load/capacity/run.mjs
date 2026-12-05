import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { availableParallelism, totalmem, cpus } from 'node:os';
import { requireLab, requireSignal, summary } from './common.mjs';

requireLab();
const { WebSocket } = requireSignal('ws');
const fixture = JSON.parse(await readFile(`${process.env.CAPACITY_STATE}/clients.json`, 'utf8'));
const base = 'http://127.0.0.1:18890';
// One explicitly budgeted API58 run; compare with the earlier API56/512MiB
// result without attributing differences solely to API version or memory.
const stages = [
  [100, 15],
  [500, 15],
  [1000, 30],
  [2500, 30],
  [5000, 30],
  [10000, 60],
  [15000, 30],
  [20000, 180],
];
const ready = new Set();
const readySockets = new Set();
const socketsPerUser = 3;
const sockets = new Map();
const authLatencies = [];
const deliveryLatencies = [];
const pendingDeliveries = new Map();
const requests = [];
const resources = [];
const results = [];
const failures = {
  authentication: 0,
  unexpectedCloses: 0,
  socketErrors: 0,
  http: 0,
  deliveryTimeouts: 0,
};
const socketErrorSamples = [];
const socketCloseSamples = [];
const reconnects = new Map();
const reconnectTimers = new Set();
let reconnectReady = 0;
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
let stopping = false;
let maxOnline = 0;
let maxPhysicalSockets = 0;
let badHealth = 0;
let aborted;
let sequence = 0;
let deliveryCount = 0;
let bodyCounter = 0;
let senderCursor = 0;
let readerCursor = 0;
let listCursor = 0;
let operations = 0;
let peakOperations = 0;
let requestBudget = { send: 0, history: 0, list: 0 };
const start = performance.now();
const startedAt = new Date().toISOString();
const errorTotal = () => Object.values(failures).reduce((a, b) => a + b, 0);
const generator = { cpu: process.cpuUsage(), time: performance.now() };
const cgroup = '/sys/fs/cgroup/system.slice/trlka-capacity-lab.service';

async function readResourceSnapshot() {
  const [memory, cpu, memoryEvents] = await Promise.all([
    readFile(`${cgroup}/memory.current`, 'utf8'),
    readFile(`${cgroup}/cpu.stat`, 'utf8'),
    readFile(`${cgroup}/memory.events`, 'utf8'),
  ]);
  const processIds = (
    await Promise.all(
      ['api', 'infrastructure'].map((child) => readFile(`${cgroup}/${child}/cgroup.procs`, 'utf8')),
    )
  )
    .join('\n')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const processSamples = await Promise.allSettled(
    processIds.map(async (pid) => {
      const [command, status] = await Promise.all([
        readFile(`/proc/${pid}/cmdline`, 'utf8'),
        readFile(`/proc/${pid}/status`, 'utf8'),
      ]);
      const role = command.includes('capacity-server.mjs')
        ? 'api'
        : command.includes('capacity/gateway.mjs')
          ? 'gateway'
          : command.includes('postgres')
            ? 'postgres'
            : 'launcher';
      return { role, rssBytes: Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) * 1024 };
    }),
  );
  const numeric = (text) =>
    Object.fromEntries(
      text
        .trim()
        .split('\n')
        .map((line) => line.split(/\s+/))
        .map(([key, value]) => [key, Number(value)]),
    );
  const cpuNow = process.cpuUsage();
  const now = performance.now();
  const row = {
    elapsedSeconds: Math.round((now - start) / 1000),
    online: ready.size,
    physicalSockets: readySockets.size,
    serverMemoryBytes: Number(memory),
    serverCpu: numeric(cpu),
    serverMemoryEvents: numeric(memoryEvents),
    apiMemoryBytes: Number(await readFile(`${cgroup}/api/memory.current`, 'utf8')),
    apiPeakMemoryBytes: Number(await readFile(`${cgroup}/api/memory.peak`, 'utf8')),
    apiMemoryEvents: numeric(await readFile(`${cgroup}/api/memory.events`, 'utf8')),
    processRssBytes: Object.fromEntries(
      ['api', 'gateway', 'postgres', 'launcher'].map((role) => [
        role,
        processSamples.reduce(
          (total, sample) =>
            total +
            (sample.status === 'fulfilled' && sample.value.role === role
              ? sample.value.rssBytes
              : 0),
          0,
        ),
      ]),
    ),
    generatorCpuPercent: Math.round(
      (100 * (cpuNow.user - generator.cpu.user + cpuNow.system - generator.cpu.system)) /
        ((now - generator.time) * 1000),
    ),
    generatorRss: process.memoryUsage().rss,
    generatorEventLoopP99Ms: loopDelay.percentile(99) / 1e6,
    outstandingHttp: operations,
  };
  const previous = resources.at(-1);
  row.serverCpuPercent = previous
    ? ((row.serverCpu.usage_usec - previous.serverCpu.usage_usec) * 100) /
      ((now - start - previous.elapsedMs) * 1000)
    : null;
  row.elapsedMs = now - start;
  generator.cpu = cpuNow;
  generator.time = now;
  resources.push(row);
  loopDelay.reset();
  if (row.serverMemoryBytes > 3.8 * 1024 ** 3 || row.serverMemoryEvents.oom_kill > 0)
    aborted = 'Server memory threshold';
  if (row.apiMemoryEvents.oom_kill > 0) aborted = 'API 1536 MiB memory limit OOM kill';
  if (row.generatorEventLoopP99Ms > 2000 || operations > 500)
    aborted = 'Load generator saturation; capacity result is inconclusive';
}

async function resourceSnapshot() {
  try {
    await readResourceSnapshot();
  } catch (error) {
    aborted ??= `Application group metrics unavailable: ${error.message}`;
  }
}

function connectSocket(index, slot) {
  const socketKey = `${index}:${slot}`;
  const user = fixture[index];
  const began = performance.now();
  let authenticated = false;
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/v1/chats/realtime', {
    headers: {
      'x-capacity-client': String(index),
      'x-capacity-socket': String(slot),
      origin: 'http://127.0.0.1:1420',
    },
    localAddress: `127.0.0.${slot + 2}`,
    handshakeTimeout: 7000,
    perMessageDeflate: false,
  });
  sockets.set(socketKey, socket);
  const deadline = setTimeout(() => {
    if (!authenticated && !stopping) {
      failures.authentication++;
      socket.terminate();
    }
  }, 7000);
  socket.on('open', () => socket.send(JSON.stringify({ type: 'authenticate', token: user.token })));
  socket.on('message', (data) => {
    let event;
    try {
      event = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (event.type === 'ready' && !authenticated) {
      authenticated = true;
      clearTimeout(deadline);
      readySockets.add(socketKey);
      if ((reconnects.get(socketKey) ?? 0) > 0) reconnectReady++;
      maxPhysicalSockets = Math.max(maxPhysicalSockets, readySockets.size);
      if (
        Array.from({ length: socketsPerUser }, (_, sibling) => `${index}:${sibling}`).every((key) =>
          readySockets.has(key),
        )
      )
        ready.add(index);
      maxOnline = Math.max(maxOnline, ready.size);
      authLatencies.push(performance.now() - began);
    }
    if (event.type === 'message-created') {
      const pending = pendingDeliveries.get(event.message?.body);
      if (pending && pending.expected.has(socketKey)) {
        pending.received.add(socketKey);
        if (pending.received.size === pending.expected.size) {
          deliveryLatencies.push(performance.now() - pending.began);
          deliveryCount++;
          pendingDeliveries.delete(event.message.body);
        }
      }
    }
  });
  socket.on('error', (error) => {
    if (!stopping) {
      failures.socketErrors++;
      if (socketErrorSamples.length < 12)
        socketErrorSamples.push({ code: error.code, message: error.message });
    }
  });
  socket.on('close', (code, reason) => {
    clearTimeout(deadline);
    if (!stopping && socketCloseSamples.length < 20)
      socketCloseSamples.push({
        code,
        reason: reason.toString().slice(0, 80),
        previouslyAuthenticated: authenticated,
        elapsedSeconds: Math.round((performance.now() - start) / 1000),
      });
    if (authenticated && !stopping) failures.unexpectedCloses++;
    ready.delete(index);
    readySockets.delete(socketKey);
    // Actual ChatRealtimeClient reconnects transport losses. Keep the diagnostic
    // bounded and all original failures counted: recovery cannot turn an errored
    // stage green, but lets later stages expose the real memory/CPU ceiling.
    const attempts = reconnects.get(socketKey) ?? 0;
    if (!stopping && !aborted && ![4401, 4403, 1008].includes(code) && attempts < 3) {
      reconnects.set(socketKey, attempts + 1);
      const retry = setTimeout(() => {
        reconnectTimers.delete(retry);
        if (!stopping && !aborted) connectSocket(index, slot);
      }, 1000 * 2 ** attempts);
      reconnectTimers.add(retry);
    }
  });
}

function connect(index) {
  for (let slot = 0; slot < socketsPerUser; slot++) connectSocket(index, slot);
}

function pick(cursor, count, target) {
  const index = (cursor % Math.max(1, count)) * 10;
  return Math.min(target - 1, index);
}

async function http(index, kind) {
  const user = fixture[index];
  if (!ready.has(index)) return;
  const path = kind === 'list' ? '/v1/chats' : `/v1/chats/${user.chatId}/messages`;
  const body = kind === 'send' ? `capacity:${bodyCounter++}` : undefined;
  if (body) {
    const groupStart = Math.floor(index / 10) * 10;
    const expected = new Set(
      Array.from({ length: 10 }, (_, i) => groupStart + i)
        .filter((id) => ready.has(id))
        .flatMap((id) => Array.from({ length: socketsPerUser }, (_, slot) => `${id}:${slot}`)),
    );
    pendingDeliveries.set(body, { expected, received: new Set(), began: performance.now() });
  }
  const began = performance.now();
  operations++;
  peakOperations = Math.max(peakOperations, operations);
  let status = 0;
  try {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${user.token}`,
        'x-capacity-client': String(index),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify({ body }) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    status = response.status;
    await response.arrayBuffer();
    if (!response.ok) {
      failures.http++;
      if (body) pendingDeliveries.delete(body);
    }
  } catch {
    failures.http++;
    if (body) pendingDeliveries.delete(body);
  } finally {
    requests.push({ kind, status, ms: performance.now() - began });
    operations--;
  }
}

function workload(target) {
  // 10% of online users act once per 30 seconds; half that rate loads chat lists.
  const active = Math.max(1, Math.floor(target / 10));
  requestBudget.send += active / 30;
  requestBudget.history += active / 30;
  requestBudget.list += active / 60;
  for (const kind of ['send', 'history', 'list']) {
    while (requestBudget[kind] >= 1 && !aborted) {
      requestBudget[kind]--;
      const cursor =
        kind === 'send' ? senderCursor++ : kind === 'history' ? readerCursor++ : listCursor++;
      void http(pick(cursor, active, target), kind);
    }
  }
}

async function health() {
  try {
    const began = performance.now();
    const response = await fetch(base + '/health', {
      headers: { 'x-capacity-client': '0' },
      signal: AbortSignal.timeout(3000),
    });
    await response.arrayBuffer();
    badHealth = !response.ok || performance.now() - began > 2000 ? badHealth + 1 : 0;
  } catch {
    badHealth++;
  }
  if (badHealth >= 3) aborted = 'Three consecutive slow/failed health checks';
}

function expireDeliveries() {
  for (const [body, pending] of pendingDeliveries) {
    if (performance.now() - pending.began > 7000) {
      failures.deliveryTimeouts++;
      pendingDeliveries.delete(body);
    }
  }
}

try {
  for (const [target, seconds] of stages) {
    const before = { ...failures };
    const offset = requests.length;
    const deliveryOffset = deliveryLatencies.length;
    const resourceOffset = resources.length;
    const stageBegan = performance.now();
    const authenticationOffset = authLatencies.length;
    // Open at most 100 sessions/second. This is not a login/password-hashing storm test.
    while (sequence < target && !aborted) {
      for (let i = 0; i < 100 && sequence < target; i++) connect(sequence++);
      await sleep(1000);
      await resourceSnapshot();
      if (failures.authentication > Math.max(2, sequence * 0.01))
        aborted = 'Authentication failure threshold';
    }
    const waitUntil = performance.now() + 8000;
    while (ready.size < target && performance.now() < waitUntil && !aborted) await sleep(100);
    if (ready.size < target) aborted ??= 'Could not reach requested simultaneous online count';
    const onlineAtStart = ready.size;
    let minOnlineDuringHold = ready.size;
    const holdBegan = performance.now();
    for (let tick = 0; tick < seconds && !aborted; tick++) {
      const began = performance.now();
      workload(target);
      minOnlineDuringHold = Math.min(minOnlineDuringHold, ready.size);
      expireDeliveries();
      if (tick % 5 === 0) {
        await resourceSnapshot();
        await health();
      }
      if (tick > 10 && ready.size < target * 0.99) aborted = 'More than 1% of sessions lost';
      const currentRequests = requests.length - offset;
      if (currentRequests >= 30 && failures.http - before.http > currentRequests * 0.01)
        aborted = 'HTTP error rate above 1%';
      if (failures.deliveryTimeouts - before.deliveryTimeouts > 2)
        aborted = 'Realtime delivery timeout threshold';
      await sleep(Math.max(0, 1000 - (performance.now() - began)));
    }
    const deadline = performance.now() + 8000;
    while ((operations || pendingDeliveries.size) && performance.now() < deadline) {
      expireDeliveries();
      await sleep(100);
    }
    expireDeliveries();
    const sample = requests.slice(offset);
    const deltas = Object.fromEntries(
      Object.keys(failures).map((key) => [key, failures[key] - before[key]]),
    );
    const stage = {
      target,
      holdSeconds: seconds,
      actualStageSeconds: (performance.now() - stageBegan) / 1000,
      actualHoldSeconds: (performance.now() - holdBegan) / 1000,
      onlineAtStart,
      onlineAtEnd: ready.size,
      physicalSocketsAtEnd: readySockets.size,
      minOnlineDuringHold,
      passed:
        !aborted &&
        Object.values(deltas).every((value) => value === 0) &&
        (summary(sample.map((r) => r.ms)).p95 ?? Infinity) < 1000,
      failures: deltas,
      requestLatencyMs: summary(sample.map((r) => r.ms)),
      authenticationLatencyMs: summary(authLatencies.slice(authenticationOffset)),
      httpByOperation: Object.fromEntries(
        ['send', 'history', 'list'].map((kind) => [
          kind,
          {
            count: sample.filter((r) => r.kind === kind).length,
            latencyMs: summary(sample.filter((r) => r.kind === kind).map((r) => r.ms)),
          },
        ]),
      ),
      deliveryToAllOnlineGroupMembersMs: summary(deliveryLatencies.slice(deliveryOffset)),
      httpStatuses: Object.fromEntries(
        [...new Set(sample.map((r) => r.status))].map((s) => [
          s,
          sample.filter((r) => r.status === s).length,
        ]),
      ),
      peakServerMemoryBytes: Math.max(
        0,
        ...resources.slice(resourceOffset).map((r) => r.serverMemoryBytes),
      ),
      peakSampledServerCpuPercent: Math.max(
        0,
        ...resources.slice(resourceOffset).map((r) => r.serverCpuPercent ?? 0),
      ),
      peakApiRssBytes: Math.max(
        0,
        ...resources.slice(resourceOffset).map((r) => r.processRssBytes.api),
      ),
      peakApiCgroupMemoryBytes: Math.max(
        0,
        ...resources.slice(resourceOffset).map((r) => r.apiPeakMemoryBytes),
      ),
    };
    results.push(stage);
    console.log(JSON.stringify(stage));
    if (aborted) break;
  }
} catch (error) {
  aborted = String(error.message);
} finally {
  stopping = true;
  for (const timer of reconnectTimers) clearTimeout(timer);
  for (const socket of sockets.values()) socket.terminate();
  loopDelay.disable();
  const report = {
    scope:
      'Isolated authenticated chat API + realtime. Three actual authenticated physical sockets per account/session, matching App/HomeView/AccountSidebar. Up to 20,000 accounts/60,000 sockets, 10-person groups, all 30 recipient sockets must receive each send; 10% active. API58 with measured 1536 MiB API cap and explicit 1024 MiB V8 heap; parent2CPU/4GiB/no-swap unchanged. Not a production VPS capacity certificate.',
    excluded: [
      'password hashing/login bursts',
      'TLS/Caddy/DDoS protection',
      'geographic latency',
      'images/files',
      'voice/video/TURN',
      'browser UI rendering',
      'HA replication and failover',
      'future community servers',
    ],
    sourceCommit: process.env.GITHUB_SHA,
    runId: process.env.GITHUB_RUN_ID,
    startedAt,
    finishedAt: new Date().toISOString(),
    serverLimits: {
      cpuCores: 2,
      memoryBytes: 4 * 1024 ** 3,
      apiMemoryBytes: 1536 * 1024 ** 2,
      apiV8OldSpaceMiB: 1024,
      swapBytes: 0,
      postgresVersion: 16,
      sharedBuffersMB: 128,
    },
    generatorHost: {
      availableCpus: availableParallelism(),
      cpu: cpus()[0]?.model,
      totalMemory: totalmem(),
    },
    maxAuthenticatedSimultaneously: maxOnline,
    socketsPerUser,
    maxPhysicalSockets,
    completedDeliveryFanouts: deliveryCount,
    peakOutstandingHttp: peakOperations,
    failures,
    socketErrorSamples,
    socketCloseSamples,
    reconnectAttempts: [...reconnects.values()].reduce((sum, count) => sum + count, 0),
    reconnectReady,
    fixtureEvidence: 'capacity-fixture.json',
    apiFinalMemoryEvents: await readFile(
      `${process.env.CAPACITY_STATE}/api-final-memory.events`,
      'utf8',
    ).catch(() => null),
    apiExitStatus: await readFile(`${process.env.CAPACITY_STATE}/api-exit-status`, 'utf8')
      .then((value) => Number(value.trim()))
      .catch(() => null),
    apiFatalErrors: await readFile(`${process.env.CAPACITY_STATE}/api.log`, 'utf8')
      .then((value) => [...new Set(value.match(/FATAL ERROR:[^\r\n]+/g) ?? [])].slice(0, 3))
      .catch(() => []),
    aborted: aborted ?? null,
    passed10000: results.some((stage) => stage.target === 10000 && stage.passed),
    passed20000: results.some((stage) => stage.target === 20000 && stage.passed),
    authenticationLatencyMs: summary(authLatencies),
    stages: results,
    resources,
  };
  await mkdir('output/load', { recursive: true });
  await writeFile('output/load/capacity-20000.json', JSON.stringify(report, null, 2) + '\n');
  console.log(
    JSON.stringify({
      maxOnline,
      passed10000: report.passed10000,
      passed20000: report.passed20000,
      errors: errorTotal(),
      aborted: report.aborted,
    }),
  );
  if (!report.passed20000) process.exitCode = 1;
}
