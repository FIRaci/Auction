/**
 * UDP Telemetry & Stop-and-Wait ARQ Broadcaster (Port 5002)
 * Sends live auction state datagrams to registered UDP console monitors
 * using sequence numbers, ACK confirmation, and timeout retransmissions (HW3 + HW5).
 */
const dgram = require('dgram');
const auditLogService = require('../services/auditLogService');

const ARQ_TIMEOUT_MS = 1200;
const ARQ_MAX_RETRIES = 2;
const ARQ_MAX_QUEUE = 32;
const MAX_UDP_SUBSCRIBERS = 64;
const MAX_CONSECUTIVE_TIMEOUTS = 3;

class UdpTelemetryServer {
  constructor() {
    this.socket = null;
    this.port = Number(process.env.UDP_PORT || 5002);
    this.subscribers = new Map(); // "ip:port" -> subscriber state
    this.seqCounter = 0;
    this.metrics = {
      packetsSent: 0,
      acksReceived: 0,
      retransmissions: 0,
      timeouts: 0,
    };
  }

  start() {
    if (this.socket) return;
    this.socket = dgram.createSocket('udp4');

    this.socket.on('error', (err) => {
      console.error(`[UdpTelemetryServer] Socket error on :${this.port}:`, err.message);
    });

    this.socket.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8').trim();
      const key = `${rinfo.address}:${rinfo.port}`;

      if (text === 'REGISTER' || text === 'PING' || text.startsWith('REGISTER ')) {
        const token = process.env.UDP_MONITOR_TOKEN;
        if (token && text !== `REGISTER ${token}` && text !== 'PING') {
          return;
        }
        const existed = this.subscribers.has(key);
        if (!existed) {
          if (this.subscribers.size >= MAX_UDP_SUBSCRIBERS) {
            const oldestKey = this.subscribers.keys().next().value;
            const oldestSub = this.subscribers.get(oldestKey);
            if (oldestSub?.pendingAck?.timer) clearTimeout(oldestSub.pendingAck.timer);
            this.subscribers.delete(oldestKey);
          }
          this.subscribers.set(key, {
            address: rinfo.address,
            port: rinfo.port,
            registeredAt: new Date().toISOString(),
            pendingAck: null,
            pendingQueue: [],
            lastAckSeq: 0,
            consecutiveTimeouts: 0,
          });
          auditLogService.logEvent({
            eventType: 'UDP_SUBSCRIBER_REGISTERED',
            transport: 'UDP',
            sourceAddr: key,
            message: `UDP Monitor mới đăng ký nhận ARQ telemetry (${key})`,
          });
        }
        const reply = Buffer.from(JSON.stringify({ type: 'REGISTERED', key, seq: this.seqCounter, ts: Date.now() }));
        this.socket.send(reply, rinfo.port, rinfo.address);
        return;
      }

      if (text === 'UNREGISTER') {
        const sub = this.subscribers.get(key);
        if (sub?.pendingAck?.timer) clearTimeout(sub.pendingAck.timer);
        this.subscribers.delete(key);
        return;
      }

      if (text.startsWith('ACK:')) {
        const ackSeq = parseInt(text.slice(4), 10);
        const sub = this.subscribers.get(key);
        if (sub && sub.pendingAck && sub.pendingAck.seq === ackSeq) {
          clearTimeout(sub.pendingAck.timer);
          sub.pendingAck = null;
          sub.lastAckSeq = ackSeq;
          sub.consecutiveTimeouts = 0;
          this.metrics.acksReceived += 1;
          this.flushNextInQueue(key, sub);
        }
      }
    });

    this.socket.bind(this.port, () => {
      console.log(`📡 UDP ARQ Telemetry Engine listening on port ${this.port}`);
    });
  }

  stop() {
    for (const sub of this.subscribers.values()) {
      if (sub.pendingAck?.timer) clearTimeout(sub.pendingAck.timer);
    }
    this.subscribers.clear();
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
  }

  broadcastTelemetry(eventType, payload) {
    if (!this.socket || this.subscribers.size === 0) return;

    const seq = ++this.seqCounter;
    const datagram = Buffer.from(
      JSON.stringify({
        seq,
        type: eventType,
        ts: new Date().toISOString(),
        payload,
      })
    );

    for (const [key, sub] of this.subscribers.entries()) {
      if (sub.pendingAck) {
        if (sub.pendingQueue.length >= ARQ_MAX_QUEUE) {
          sub.pendingQueue.shift(); // Drop oldest if slow subscriber backs up
        }
        sub.pendingQueue.push({ datagram, seq });
      } else {
        this.sendWithArq(key, sub, datagram, seq, 0);
      }
    }
  }

  flushNextInQueue(key, sub) {
    if (!this.socket || !this.subscribers.has(key) || sub.pendingAck) return;
    const next = sub.pendingQueue.shift();
    if (next) {
      this.sendWithArq(key, sub, next.datagram, next.seq, 0);
    }
  }

  sendWithArq(key, sub, datagram, seq, attempt) {
    if (!this.socket || !this.subscribers.has(key)) return;

    this.socket.send(datagram, sub.port, sub.address);
    this.metrics.packetsSent += 1;

    const timer = setTimeout(() => {
      if (!sub.pendingAck || sub.pendingAck.seq !== seq) return;
      if (attempt < ARQ_MAX_RETRIES) {
        this.metrics.retransmissions += 1;
        this.sendWithArq(key, sub, datagram, seq, attempt + 1);
      } else {
        this.metrics.timeouts += 1;
        sub.pendingAck = null;
        sub.consecutiveTimeouts = (sub.consecutiveTimeouts || 0) + 1;
        if (sub.consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
          sub.pendingQueue.length = 0;
          this.subscribers.delete(key);
          return;
        }
        this.flushNextInQueue(key, sub);
      }
    }, ARQ_TIMEOUT_MS);

    sub.pendingAck = { seq, attempt, timer };
  }

  getMetrics() {
    return {
      port: this.port,
      activeSubscribers: Array.from(this.subscribers.keys()),
      subscriberCount: this.subscribers.size,
      seqCounter: this.seqCounter,
      ...this.metrics,
    };
  }
}

module.exports = new UdpTelemetryServer();
