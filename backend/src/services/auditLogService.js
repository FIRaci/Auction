const path = require('path');
const { fork } = require('child_process');
const { Worker } = require('worker_threads');
const prisma = require('../config/prisma');

function sanitizeLogText(value) {
  if (value === null || value === undefined) return value;
  return String(value).replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ').trim();
}

class AuditLogService {
  constructor() {
    this.io = null;
    this.forkWorker = null;
    this.threadWorker = null;
    this.forkStats = {
      pid: null,
      status: 'STOPPED',
      writtenCount: 0,
      bytesWritten: 0,
      rotations: 0,
    };
    this.threadStats = {
      threadId: null,
      status: 'STOPPED',
      signedCount: 0,
      avgLatencyMs: 0,
      p95LatencyMs: 0,
    };
    this.pendingForkRequests = new Map();
    this.seqCounter = 0;
  }

  setIO(io) {
    this.io = io;
  }

  setTcpServer(tcpServer) {
    this.tcpServer = tcpServer;
  }

  startWorkers() {
    this.startForkWorker();
    this.startThreadWorker();
  }

  startForkWorker() {
    if (this.forkWorker) return;
    const workerPath = path.resolve(__dirname, '../workers/auditForkWorker.js');
    this.forkWorker = fork(workerPath, [], {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    this.forkStats.pid = this.forkWorker.pid;
    this.forkStats.status = 'RUNNING';

    this.forkWorker.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'READY' && msg.stats) {
        this.forkStats = { ...msg.stats, status: 'RUNNING' };
      } else if (msg.type === 'STATS_REPLY') {
        this.forkStats = { ...msg.stats, status: 'RUNNING' };
        const resolver = this.pendingForkRequests.get(msg.requestId);
        if (resolver) {
          this.pendingForkRequests.delete(msg.requestId);
          resolver(this.forkStats);
        }
      }
    });

    this.forkWorker.on('exit', (code) => {
      this.forkStats.status = `EXITED(${code})`;
      this.forkWorker = null;
    });
  }

  startThreadWorker() {
    if (this.threadWorker) return;
    const workerPath = path.resolve(__dirname, '../workers/hashTelemetryWorker.js');
    this.threadWorker = new Worker(workerPath, {
      workerData: { hmacSecret: process.env.JWT_SECRET || 'royalauction-ltm-hmac-key' },
    });

    this.threadStats.status = 'RUNNING';
    this.threadWorker.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'WORKER_READY' && msg.telemetry) {
        this.threadStats = { ...msg.telemetry, status: 'RUNNING' };
      } else if (msg.type === 'SEAL_DONE' && msg.telemetry) {
        this.threadStats = { ...msg.telemetry, status: 'RUNNING' };
      } else if (msg.type === 'METRICS_REPLY' && msg.telemetry) {
        this.threadStats = { ...msg.telemetry, status: 'RUNNING' };
      }
    });

    this.threadWorker.on('error', (err) => {
      this.threadStats.status = `ERROR(${err.message})`;
    });
  }

  stopWorkers() {
    if (this.forkWorker) {
      this.forkWorker.kill('SIGTERM');
      this.forkWorker = null;
    }
    if (this.threadWorker) {
      this.threadWorker.terminate();
      this.threadWorker = null;
    }
  }

  /**
   * Ghi log chi tiết đa tầng: Console + IPC Fork File Log + SQLite + Socket.IO Admin Stream
   */
  async logEvent({
    roomId = null,
    itemId = null,
    eventType,
    severity = 'INFO',
    transport = 'SYSTEM',
    actor = null,
    sourceAddr = null,
    workerInfo = null,
    latencyMs = null,
    message,
    details = null,
  }) {
    const timestamp = new Date();
    const safeMessage = sanitizeLogText(message) || '';
    const safeActorEmail = actor?.email ? sanitizeLogText(actor.email) : null;
    const safeActorName = actor?.fullName ? sanitizeLogText(actor.fullName) : null;
    const safeSourceAddr = sourceAddr ? sanitizeLogText(sourceAddr) : null;
    const serializedDetails =
      details === null || details === undefined
        ? null
        : typeof details === 'string'
          ? sanitizeLogText(details)
          : JSON.stringify(details);

    const effectiveWorkerInfo = sanitizeLogText(
      workerInfo ||
        `main-pid:${process.pid}${this.forkStats.pid ? `|fork-pid:${this.forkStats.pid}` : ''}${this.threadStats.threadId !== null ? `|tid:${this.threadStats.threadId}` : ''}`
    );

    // 1. Off-thread telemetry & latency sample
    if (this.threadWorker) {
      this.threadWorker.postMessage({
        type: 'SEAL_AUDIT',
        requestId: ++this.seqCounter,
        latencyMs,
        payload: { eventType, roomId, itemId, actorId: actor?.id, message: safeMessage, ts: timestamp.toISOString() },
      });
    }

    // 2. Formatted server console log
    const actorLabel = safeActorEmail || safeActorName || (actor?.id ? `#${actor.id}` : 'SYSTEM');
    const roomLabel = roomId ? `room#${roomId}` : 'GLOBAL';
    const latLabel = typeof latencyMs === 'number' ? ` (${latencyMs.toFixed(1)}ms)` : '';
    console.log(
      `[${timestamp.toISOString()}] [${severity}] [${transport}] [${eventType}] ${roomLabel} | ${actorLabel}${safeSourceAddr ? ` @ ${safeSourceAddr}` : ''}${latLabel} :: ${safeMessage}`
    );

    // 3. Persist to SQLite AuctionEventLog
    let savedRecord = null;
    try {
      savedRecord = await prisma.auctionEventLog.create({
        data: {
          roomId: roomId ? Number(roomId) : null,
          itemId: itemId ? Number(itemId) : null,
          eventType,
          severity,
          transport,
          actorId: actor?.id ? Number(actor.id) : null,
          actorEmail: safeActorEmail,
          actorName: safeActorName,
          sourceAddr: safeSourceAddr,
          workerInfo: effectiveWorkerInfo,
          latencyMs: typeof latencyMs === 'number' ? latencyMs : null,
          message: safeMessage,
          details: serializedDetails,
          createdAt: timestamp,
        },
        include: {
          room: { select: { id: true, code: true, title: true } },
          item: { select: { id: true, title: true } },
        },
      });
    } catch (err) {
      console.error('[AuditLogService DB error]:', err.message);
    }

    // 4. Async IPC write to forked child process (.log + .jsonl rotation)
    const entryForFile = savedRecord || {
      roomId,
      itemId,
      eventType,
      severity,
      transport,
      actorId: actor?.id || null,
      actorEmail: safeActorEmail,
      actorName: safeActorName,
      sourceAddr: safeSourceAddr,
      workerInfo: effectiveWorkerInfo,
      latencyMs,
      message: safeMessage,
      details: serializedDetails,
      createdAt: timestamp.toISOString(),
    };

    if (this.forkWorker && this.forkWorker.connected) {
      this.forkWorker.send({ type: 'WRITE_LOG', entry: entryForFile });
    }

    // 5. Real-time push to Admin Dashboard monitors (WS + TCP Console)
    if (this.io && savedRecord) {
      this.io.to('admin_monitors').emit('admin:new_log', savedRecord);
    }
    if (this.tcpServer && savedRecord) {
      this.tcpServer.broadcastAdminLog(savedRecord);
    }

    return savedRecord;
  }

  async getWorkerMetrics() {
    let latestFork = { ...this.forkStats };
    if (this.forkWorker && this.forkWorker.connected) {
      latestFork = await new Promise((resolve) => {
        const requestId = ++this.seqCounter;
        const timer = setTimeout(() => {
          this.pendingForkRequests.delete(requestId);
          resolve({ ...this.forkStats });
        }, 400);
        this.pendingForkRequests.set(requestId, (stats) => {
          clearTimeout(timer);
          resolve(stats);
        });
        this.forkWorker.send({ type: 'GET_STATS', requestId });
      });
    }

    return {
      mainPid: process.pid,
      platform: process.platform,
      nodeVersion: process.version,
      forkWorker: latestFork,
      threadWorker: { ...this.threadStats },
    };
  }
}

module.exports = new AuditLogService();
