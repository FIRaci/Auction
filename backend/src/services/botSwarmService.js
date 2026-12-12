/**
 * Realistic Multi-Client TCP Binary Bot Swarm Service
 * Connects real individual TCP sockets to TcpBinaryServer (:5001 or C Poll Gateway :5003),
 * signs in real DB collector accounts, joins rooms, listens to live pushed frames,
 * and bids using human-like profiles (EARLY, MOMENTUM, SNIPER) with natural valuation caps.
 */
const net = require('net');
const bcrypt = require('bcryptjs');
const prisma = require('../config/prisma');
const auditLogService = require('./auditLogService');
const {
  MAGIC_0,
  MAGIC_1,
  HEADER_SIZE,
  OPCODES,
  encodeFrame,
} = require('../network/protocolConstants');

const COLLECTOR_SEEDS = [
  { email: 'collector1@royalauction.vn', fullName: 'Phạm Hoàng Nam (Nhà Sưu Tầm)', strategy: 'EARLY' },
  { email: 'collector2@royalauction.vn', fullName: 'Vũ Thảo Linh (Bảo Tàng Tư Nhân)', strategy: 'MOMENTUM' },
  { email: 'collector3@royalauction.vn', fullName: 'Đặng Quốc Bảo (Nhà Đầu Tư Nghệ Thuật)', strategy: 'SNIPER' },
  { email: 'collector4@royalauction.vn', fullName: 'Trương Gia Hân (Horology Collector)', strategy: 'MOMENTUM' },
  { email: 'collector5@royalauction.vn', fullName: 'Bùi Đức Anh (Hội Viên VIP)', strategy: 'EARLY' },
  { email: 'collector6@royalauction.vn', fullName: 'Ngô Minh Thư (Giám Tuyển Cổ Vật)', strategy: 'SNIPER' },
  { email: 'collector7@royalauction.vn', fullName: 'Lý Hải Đăng (Geneva Watch Club)', strategy: 'MOMENTUM' },
  { email: 'collector8@royalauction.vn', fullName: 'Đỗ Ngọc Diệp (Asian Art Buyer)', strategy: 'SNIPER' },
];

class TcpBotAgent {
  constructor(profile, tcpPort, swarm) {
    this.profile = profile;
    this.tcpPort = tcpPort;
    this.swarm = swarm;
    this.socket = null;
    this.recvBuf = Buffer.alloc(0);
    this.bidTimer = null;
    this.userId = null;
    this.maxValuation = 0;
    this.itemCapId = null;
    this.bidsPlaced = 0;
    this.stopped = false;
  }

  start(roomId) {
    this.stopped = false;
    this.socket = net.createConnection({ host: '127.0.0.1', port: this.tcpPort }, () => {
      this.socket.setNoDelay(true);
      this.send(OPCODES.AUTH_LOGIN, { email: this.profile.email, password: 'Member@123456' });
    });

    this.socket.on('error', () => {
      this.cleanup();
    });

    this.socket.on('close', () => {
      this.cleanup();
    });

    this.socket.on('data', (chunk) => {
      this.recvBuf = Buffer.concat([this.recvBuf, chunk]);
      while (this.recvBuf.length >= HEADER_SIZE) {
        if (this.recvBuf[0] !== MAGIC_0 || this.recvBuf[1] !== MAGIC_1) {
          this.cleanup();
          return;
        }
        const op = this.recvBuf[2];
        const len = this.recvBuf.readUInt16BE(3);
        if (this.recvBuf.length < HEADER_SIZE + len) break;
        const raw = this.recvBuf.subarray(HEADER_SIZE, HEADER_SIZE + len).toString('utf8');
        this.recvBuf = this.recvBuf.subarray(HEADER_SIZE + len);
        try {
          const parsed = raw ? JSON.parse(raw) : {};
          this.onFrame(op, parsed, roomId);
        } catch {
          // Ignore malformed frame
        }
      }
    });
  }

  send(op, payload) {
    if (this.stopped || !this.socket || this.socket.destroyed) return;
    this.socket.write(encodeFrame(op, payload));
  }

  ensureItemCeiling(item) {
    if (!item || this.itemCapId === item.id) return;
    this.itemCapId = item.id;
    const base = Number(item.startingPrice) || 1000000;
    const multiplier =
      this.profile.strategy === 'SNIPER'
        ? 1.25 + Math.random() * 0.45
        : this.profile.strategy === 'MOMENTUM'
          ? 1.15 + Math.random() * 0.35
          : 1.08 + Math.random() * 0.22;
    let ceiling = Math.round(base * multiplier);
    if (item.buyNowPrice && item.buyNowPrice > base) {
      ceiling = Math.min(ceiling, Math.round(item.buyNowPrice * 0.92));
    }
    this.maxValuation = ceiling;
  }

  scheduleNextBid(roomId, triggerMode) {
    if (this.stopped) return;
    const item = this.swarm.activeItem;
    if (!item || item.status !== 'BIDDING') return;
    if (item.sellerId === this.userId) return;
    if (this.swarm.leaderId === this.userId) return;

    this.ensureItemCeiling(item);
    const stepBase = Math.max(10000, Number(item.minIncrement) || 10000);
    const aggressiveSteps = [1, 1, 2, 5, 10];
    const stepMultiplier =
      this.profile.strategy === 'EARLY'
        ? 1
        : aggressiveSteps[Math.floor(Math.random() * aggressiveSteps.length)];
    const step = stepBase * stepMultiplier;
    const nextAmount = Number(item.currentPrice) + step;

    if (nextAmount > this.maxValuation) return;

    // Snipers prefer jumping in during Call stages or late idle; normal bots respond naturally
    if (this.profile.strategy === 'SNIPER' && triggerMode === 'IDLE' && Math.random() < 0.72) {
      return;
    }

    if (this.bidTimer) clearTimeout(this.bidTimer);
    const minDelay = this.swarm.intensity === 'FAST' ? 900 : 1800;
    const span = this.swarm.intensity === 'FAST' ? 1700 : 3800;
    const delayMs = triggerMode === 'CALL'
      ? Math.round(900 + Math.random() * 1600)
      : Math.round(minDelay + Math.random() * span);

    this.bidTimer = setTimeout(() => {
      if (this.stopped) return;
      const latestItem = this.swarm.activeItem;
      if (!latestItem || latestItem.status !== 'BIDDING') return;
      if (this.swarm.leaderId === this.userId) return;

      const latestNext = Number(latestItem.currentPrice) + step;
      if (latestNext > this.maxValuation) return;

      this.bidsPlaced += 1;
      this.send(OPCODES.PLACE_BID, { roomId, amount: latestNext });
    }, delayMs);
  }

  onFrame(op, payload, roomId) {
    if (this.stopped) return;
    if (op === OPCODES.RESPONSE_OK && payload.reqOpcode === OPCODES.AUTH_LOGIN) {
      this.userId = payload.data?.user?.id || null;
      this.send(OPCODES.JOIN_ROOM, { roomId });
      return;
    }

    if (op === OPCODES.RESPONSE_OK && payload.reqOpcode === OPCODES.JOIN_ROOM) {
      const active = payload.data?.room?.items?.find((i) => i.status === 'BIDDING') || null;
      if (active) {
        this.swarm.activeItem = active;
        this.swarm.leaderId = payload.data?.state?.highestBid?.bidder?.id || null;
        this.scheduleNextBid(roomId, 'IDLE');
      }
      return;
    }

    if (op === OPCODES.EVENT_PUSH) {
      if (payload.event === 'new_bid' && payload.data?.item) {
        this.swarm.activeItem = payload.data.item;
        this.swarm.leaderId = payload.data?.bid?.bidderId || payload.data?.bid?.bidder?.id || null;
        this.scheduleNextBid(roomId, 'IDLE');
      } else if (payload.event === 'item_activated' && payload.data?.item) {
        this.swarm.activeItem = payload.data.item;
        this.swarm.leaderId = null;
        this.scheduleNextBid(roomId, 'IDLE');
      } else if (payload.event === 'announcement_call') {
        this.swarm.leaderId = payload.data?.leader?.id || this.swarm.leaderId;
        this.scheduleNextBid(roomId, 'CALL');
      } else if (payload.event === 'hammer_down' || payload.event === 'item_bought_now') {
        if (this.bidTimer) clearTimeout(this.bidTimer);
        this.swarm.activeItem = null;
      } else if (payload.event === 'room_ended') {
        this.swarm.stopRoom(roomId);
      }
    }
  }

  cleanup() {
    this.stopped = true;
    if (this.bidTimer) {
      clearTimeout(this.bidTimer);
      this.bidTimer = null;
    }
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

class BotSwarmService {
  constructor() {
    this.activeSwarms = new Map(); // roomId -> { agents, activeItem, leaderId, ... }
  }

  async ensureCollectorAccounts() {
    const hash = await bcrypt.hash('Member@123456', 10);
    for (const c of COLLECTOR_SEEDS) {
      await prisma.user.upsert({
        where: { email: c.email },
        update: {},
        create: {
          email: c.email,
          fullName: c.fullName,
          passwordHash: hash,
          phone: '0904000000',
          role: 'MEMBER',
          balance: 40000000000,
        },
      });
    }
  }

  async resolveRoom(ref) {
    const candidate = String(ref || '').trim();
    if (!candidate) return null;
    if (/^\d+$/.test(candidate)) {
      return prisma.room.findUnique({ where: { id: parseInt(candidate, 10) } });
    }
    return prisma.room.findUnique({ where: { code: candidate.toUpperCase() } });
  }

  async startSwarm({ roomId, botCount = 5, intensity = 'NORMAL', tcpPort, actor = null }) {
    const room = await this.resolveRoom(roomId);
    if (!room) {
      throw new Error(`Không tìm thấy phòng '${roomId}'`);
    }
    if (room.status === 'ENDED') {
      throw new Error(`Phòng ${room.code} đã kết thúc phiên.`);
    }

    if (room.status === 'UPCOMING') {
      await prisma.room.update({ where: { id: room.id }, data: { status: 'LIVE' } });
      const auctionEngine = require('./auctionEngine');
      await auctionEngine.initRoom(room.id);
    }

    await this.ensureCollectorAccounts();
    this.stopRoom(room.id);

    const count = Math.max(2, Math.min(COLLECTOR_SEEDS.length, Number(botCount) || 5));
    const port = Number(tcpPort || process.env.TCP_PORT || 5001);

    const swarmState = {
      roomId: room.id,
      roomCode: room.code,
      intensity: String(intensity).toUpperCase() === 'FAST' ? 'FAST' : 'NORMAL',
      tcpPort: port,
      startedAt: new Date().toISOString(),
      activeItem: null,
      leaderId: null,
      agents: [],
      safetyTimer: null,
    };

    const selectedProfiles = COLLECTOR_SEEDS.slice(0, count);
    this.activeSwarms.set(room.id, swarmState);

    selectedProfiles.forEach((profile, idx) => {
      const agent = new TcpBotAgent(profile, port, swarmState);
      swarmState.agents.push(agent);
      setTimeout(() => {
        if (this.activeSwarms.get(room.id) === swarmState) {
          agent.start(room.id);
        }
      }, idx * 140);
    });

    // Auto safety cap after 10 minutes
    swarmState.safetyTimer = setTimeout(() => {
      this.stopRoom(room.id);
    }, 10 * 60 * 1000);

    await auditLogService.logEvent({
      eventType: 'BOT_SWARM_STARTED',
      severity: 'INFO',
      transport: 'TCP_BINARY',
      roomId: room.id,
      actor,
      message: `Kích hoạt ${count} Nhà Sưu Tầm Ảo qua TCP Binary (:${port}) vào phòng #${room.id} [${room.code}]`,
      details: {
        botCount: count,
        intensity: swarmState.intensity,
        tcpPort: port,
        strategies: selectedProfiles.map((p) => ({ email: p.email, strategy: p.strategy })),
      },
    });

    return this.getStatus();
  }

  stopRoom(roomId) {
    const idNum = Number(roomId);
    const swarm = this.activeSwarms.get(idNum);
    if (!swarm) return false;

    if (swarm.safetyTimer) clearTimeout(swarm.safetyTimer);
    swarm.agents.forEach((a) => a.cleanup());
    this.activeSwarms.delete(idNum);

    auditLogService.logEvent({
      eventType: 'BOT_SWARM_STOPPED',
      severity: 'INFO',
      transport: 'TCP_BINARY',
      roomId: idNum,
      message: `Đã dừng cụm Bot Simulator tại phòng #${idNum} [${swarm.roomCode}]`,
      details: {
        totalBidsBySwarm: swarm.agents.reduce((s, a) => s + a.bidsPlaced, 0),
      },
    });
    return true;
  }

  stopAll() {
    for (const roomId of Array.from(this.activeSwarms.keys())) {
      this.stopRoom(roomId);
    }
  }

  getStatus() {
    const active = [];
    for (const swarm of this.activeSwarms.values()) {
      active.push({
        roomId: swarm.roomId,
        roomCode: swarm.roomCode,
        botCount: swarm.agents.length,
        intensity: swarm.intensity,
        tcpPort: swarm.tcpPort,
        startedAt: swarm.startedAt,
        totalBidsPlaced: swarm.agents.reduce((sum, a) => sum + a.bidsPlaced, 0),
        bots: swarm.agents.map((a) => ({
          email: a.profile.email,
          fullName: a.profile.fullName,
          strategy: a.profile.strategy,
          bidsPlaced: a.bidsPlaced,
          maxValuation: a.maxValuation,
        })),
      });
    }
    return {
      runningCount: active.length,
      swarms: active,
    };
  }
}

module.exports = new BotSwarmService();
