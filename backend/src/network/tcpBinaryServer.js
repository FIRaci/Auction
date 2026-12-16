/**
 * Raw TCP Binary Protocol Gateway (Node net.Server, Port 5001)
 * Uses non-blocking socket streams, TCP_NODELAY, stateful recvBuffer framing,
 * per-client Finite State Machine (CONNECTED -> AUTHENTICATED -> IN_ROOM),
 * and bridges directly to AuctionEngine & PresenceService.
 */
const net = require('net');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const prisma = require('../config/prisma');
const JWT_SECRET = process.env.JWT_SECRET || 'royal_auction_super_secret_jwt_key_2026';
const PresenceService = require('../services/presenceService');
const auctionEngine = require('../services/auctionEngine');
const auditLogService = require('../services/auditLogService');
const {
  MAGIC_0,
  MAGIC_1,
  HEADER_SIZE,
  MAX_PAYLOAD_SIZE,
  OPCODES,
  OPCODE_NAMES,
  STATES,
  encodeFrame,
} = require('./protocolConstants');

const AUTH_MAX_FAILED_ATTEMPTS = 3;
const AUTH_LOCKOUT_MS = 60 * 1000; // 60s lockout after 3 consecutive failures (HW5)
const MAX_RECV_BUF_BYTES = 131072; // 128KB per-connection stream cap
const MAX_WRITE_BACKPRESSURE_BYTES = 512 * 1024; // 512KB slow-consumer drop threshold
const MAX_TCP_CLIENTS = 256;
const TCP_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_FAILED_AUTH_ENTRIES = 5000;

class TcpBinaryServer {
  constructor() {
    this.server = null;
    this.port = Number(process.env.TCP_PORT || 5001);
    this.clients = new Map(); // connId -> session
    this.failedAuthMap = new Map(); // email -> { count, lockedUntil }
    this.connSeq = 0;
    this.totalBytesIn = 0;
    this.totalBytesOut = 0;
    this.totalFramesIn = 0;
    this.totalFramesOut = 0;
    this.startedAt = null;
  }

  start() {
    if (this.server) return;
    this.startedAt = new Date().toISOString();

    this.server = net.createServer((socket) => this.handleConnection(socket));
    this.server.on('error', (err) => {
      console.error(`[TcpBinaryServer] Listen error on :${this.port}:`, err.message);
    });

    this.server.listen(this.port, () => {
      console.log(`🔌 Raw TCP Binary Gateway (LTM Framing) listening on port ${this.port}`);
      auditLogService.logEvent({
        eventType: 'TCP_GATEWAY_STARTED',
        transport: 'TCP_BINARY',
        severity: 'INFO',
        workerInfo: `pid:${process.pid}|tcp-port:${this.port}`,
        message: `Raw TCP Binary Gateway sẵn sàng trên port ${this.port} (Framing RA|Op|Len|Payload, TCP_NODELAY)`,
      });
    });
  }

  stop() {
    for (const session of this.clients.values()) {
      session.socket.destroy();
    }
    this.clients.clear();
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  handleConnection(socket) {
    if (this.clients.size >= MAX_TCP_CLIENTS) {
      socket.destroy();
      return;
    }

    socket.setNoDelay(true); // Advanced I/O: disable Nagle for low-latency bids
    socket.setKeepAlive(true, 15000);
    socket.setTimeout(TCP_IDLE_TIMEOUT_MS);

    const connId = ++this.connSeq;
    const osFd = socket._handle && typeof socket._handle.fd === 'number' && socket._handle.fd > 0 ? socket._handle.fd : connId;
    const remoteAddr = `${socket.remoteAddress || '127.0.0.1'}:${socket.remotePort || 0}`;

    const session = {
      connId,
      fd: osFd,
      socket,
      remoteAddr,
      state: STATES.CONNECTED,
      user: null,
      roomId: null,
      adminStream: false,
      recvBuf: Buffer.alloc(0),
      dispatchChain: Promise.resolve(),
      connectedAt: new Date().toISOString(),
      framesIn: 0,
      framesOut: 0,
    };

    this.clients.set(connId, session);

    socket.on('timeout', () => {
      this.sendFrame(session, OPCODES.RESPONSE_ERR, {
        code: 'IDLE_TIMEOUT',
        message: 'Kết nối TCP bị đóng do không hoạt động quá lâu',
      });
      socket.destroy();
    });

    auditLogService.logEvent({
      eventType: 'TCP_CLIENT_CONNECTED',
      transport: 'TCP_BINARY',
      sourceAddr: remoteAddr,
      workerInfo: `pid:${process.pid}|fd:${osFd}|conn:${connId}`,
      message: `Client TCP mới kết nối (${remoteAddr}, FD:${osFd})`,
      details: { state: session.state, protocol: 'RA-BINARY-V1' },
    });

    socket.on('data', (chunk) => {
      this.totalBytesIn += chunk.length;
      if (session.recvBuf.length + chunk.length > MAX_RECV_BUF_BYTES) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          code: 'BUFFER_OVERFLOW',
          message: 'Bộ đệm dòng byte vượt quá 128KB, ngắt kết nối',
        });
        session.socket.destroy();
        return;
      }
      session.recvBuf = Buffer.concat([session.recvBuf, chunk]);
      this.drainFrames(session);
    });

    socket.on('close', async () => {
      this.clients.delete(connId);
      if (session.user && session.roomId) {
        await PresenceService.leaveRoom(session.user.id, session.roomId);
        await this.syncWebMembers(session.roomId);
      }
      auditLogService.logEvent({
        eventType: 'TCP_CLIENT_DISCONNECTED',
        transport: 'TCP_BINARY',
        actor: session.user,
        roomId: session.roomId,
        sourceAddr: remoteAddr,
        workerInfo: `pid:${process.pid}|fd:${osFd}|conn:${connId}`,
        message: `Client TCP ngắt kết nối (${remoteAddr}, FD:${osFd})`,
        details: { lastState: session.state, framesIn: session.framesIn, framesOut: session.framesOut },
      });
    });

    socket.on('error', (err) => {
      auditLogService.logEvent({
        eventType: 'TCP_SOCKET_ERROR',
        severity: 'WARN',
        transport: 'TCP_BINARY',
        actor: session.user,
        sourceAddr: remoteAddr,
        workerInfo: `pid:${process.pid}|fd:${osFd}|conn:${connId}`,
        message: `Lỗi socket TCP (${remoteAddr}): ${err.message}`,
      });
    });
  }

  async syncWebMembers(roomId) {
    if (!roomId || !auctionEngine.io) return;
    try {
      const members = await PresenceService.getRoomMembers(roomId);
      auctionEngine.io.to(`room_${roomId}`).emit('room_members_updated', members);
    } catch {
      // ignore
    }
  }

  sendFrame(session, opcode, payloadObj) {
    if (!session || session.socket.destroyed) return;
    try {
      if (session.socket.writableLength > MAX_WRITE_BACKPRESSURE_BYTES) {
        console.warn(`[TcpBinaryServer] Dropping slow consumer ${session.remoteAddr}`);
        session.socket.destroy();
        return;
      }
      const buf = encodeFrame(opcode, payloadObj);
      session.socket.write(buf);
      session.framesOut += 1;
      this.totalFramesOut += 1;
      this.totalBytesOut += buf.length;
    } catch (err) {
      console.error(`[TcpBinaryServer] write error:`, err.message);
    }
  }

  drainFrames(session) {
    while (session.recvBuf.length >= HEADER_SIZE) {
      if (session.recvBuf[0] !== MAGIC_0 || session.recvBuf[1] !== MAGIC_1) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          code: 'BAD_MAGIC',
          message: 'Header framing không hợp lệ (kỳ vọng magic 0x52 0x41)',
        });
        session.socket.destroy();
        return;
      }

      const opcode = session.recvBuf[2];
      const payloadLen = session.recvBuf.readUInt16BE(3);
      if (payloadLen > MAX_PAYLOAD_SIZE) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          code: 'FRAME_TOO_LARGE',
          message: 'Payload vượt giới hạn 32KB',
        });
        session.socket.destroy();
        return;
      }

      const totalLen = HEADER_SIZE + payloadLen;
      if (session.recvBuf.length < totalLen) {
        return; // Chờ thêm bytes từ TCP stream
      }

      const payloadRaw = session.recvBuf.subarray(HEADER_SIZE, totalLen).toString('utf8');
      session.recvBuf = session.recvBuf.subarray(totalLen);
      session.framesIn += 1;
      this.totalFramesIn += 1;

      let payload = {};
      if (payloadRaw.trim()) {
        try {
          payload = JSON.parse(payloadRaw);
        } catch {
          payload = { raw: payloadRaw };
        }
      }

      session.dispatchChain = session.dispatchChain
        .then(() => this.dispatchFrame(session, opcode, payload, totalLen))
        .catch((err) => {
          console.error(`[TcpBinaryServer] dispatchFrame error (op=0x${opcode.toString(16)}):`, err);
          this.sendFrame(session, OPCODES.RESPONSE_ERR, {
            reqOpcode: opcode,
            code: 'INTERNAL_ERROR',
            message: 'Lỗi xử lý yêu cầu trên máy chủ',
          });
        });
    }
  }

  async resolveRoom(rawRef, fallbackRoomId = null) {
    const candidate = rawRef !== undefined && rawRef !== null && String(rawRef).trim() !== ''
      ? String(rawRef).trim()
      : fallbackRoomId !== null && fallbackRoomId !== undefined
        ? String(fallbackRoomId)
        : '';
    if (!candidate) return null;

    if (/^\d+$/.test(candidate)) {
      const idNum = parseInt(candidate, 10);
      if (idNum > 0) {
        return prisma.room.findUnique({
          where: { id: idNum },
          select: { id: true, code: true, title: true, status: true },
        });
      }
    }

    const codeUpper = candidate.toUpperCase();
    return prisma.room.findUnique({
      where: { code: codeUpper },
      select: { id: true, code: true, title: true, status: true },
    });
  }

  async dispatchFrame(session, opcode, payload, frameBytes) {
    const startNs = process.hrtime.bigint();
    const opName = OPCODE_NAMES[opcode] || `0x${opcode.toString(16)}`;
    const workerTag = `pid:${process.pid}|fd:${session.fd}|state:${session.state}`;

    const elapsedMs = () => Number(process.hrtime.bigint() - startNs) / 1e6;

    if (opcode === OPCODES.PING) {
      this.sendFrame(session, OPCODES.RESPONSE_OK, {
        reqOpcode: opcode,
        message: 'PONG',
        data: { serverTime: new Date().toISOString(), clientTs: payload.ts || null, fd: session.fd },
      });
      return;
    }

    if (opcode === OPCODES.AUTH_LOGIN) {
      // Nếu kết nối này đã đăng nhập trước đó, dọn dẹp phòng & quyền cũ trước khi chuyển tài khoản
      if (session.user && session.roomId) {
        const oldRoomId = session.roomId;
        await PresenceService.leaveRoom(session.user.id, oldRoomId);
      }
      session.roomId = null;
      session.adminStream = false;
      session.state = STATES.CONNECTED;

      const authKey = payload.email ? String(payload.email).trim().toLowerCase() : null;
      const now = Date.now();
      if (this.failedAuthMap.size >= MAX_FAILED_AUTH_ENTRIES) {
        for (const [k, v] of this.failedAuthMap.entries()) {
          if (v.lockedUntil && v.lockedUntil <= now) this.failedAuthMap.delete(k);
        }
        if (this.failedAuthMap.size >= MAX_FAILED_AUTH_ENTRIES) {
          const oldestKey = this.failedAuthMap.keys().next().value;
          if (oldestKey !== undefined) this.failedAuthMap.delete(oldestKey);
        }
      }
      if (authKey) {
        const record = this.failedAuthMap.get(authKey);
        if (record && record.lockedUntil && record.lockedUntil > now) {
          const waitSec = Math.ceil((record.lockedUntil - now) / 1000);
          await auditLogService.logEvent({
            eventType: 'TCP_AUTH_LOCKED',
            severity: 'SECURITY',
            transport: 'TCP_BINARY',
            sourceAddr: session.remoteAddr,
            workerInfo: workerTag,
            latencyMs: elapsedMs(),
            message: `Tài khoản ${authKey} đang bị khóa tạm (${waitSec}s) do sai mật khẩu ${AUTH_MAX_FAILED_ATTEMPTS} lần (HW5)`,
            details: { opcode: opName, waitSec },
          });
          this.sendFrame(session, OPCODES.RESPONSE_ERR, {
            reqOpcode: opcode,
            code: 'AUTH_LOCKED',
            message: `Tài khoản bị khóa tạm ${waitSec}s do đăng nhập sai quá ${AUTH_MAX_FAILED_ATTEMPTS} lần`,
          });
          return;
        }
        if (record && record.lockedUntil && record.lockedUntil <= now) {
          this.failedAuthMap.delete(authKey);
        }
      }

      let user = null;
      if (payload.token) {
        try {
          const decoded = jwt.verify(payload.token, JWT_SECRET);
          user = await prisma.user.findUnique({ where: { id: decoded.userId } });
        } catch {
          user = null;
        }
      } else if (payload.email && payload.password) {
        const found = await prisma.user.findUnique({ where: { email: payload.email } });
        if (found && (await bcrypt.compare(payload.password, found.passwordHash))) {
          user = found;
        }
      }

      if (!user) {
        let failCount = 1;
        let locked = false;
        if (authKey) {
          const prev = this.failedAuthMap.get(authKey) || { count: 0, lockedUntil: 0 };
          failCount = prev.count + 1;
          if (failCount >= AUTH_MAX_FAILED_ATTEMPTS) {
            this.failedAuthMap.set(authKey, { count: failCount, lockedUntil: now + AUTH_LOCKOUT_MS });
            locked = true;
          } else {
            this.failedAuthMap.set(authKey, { count: failCount, lockedUntil: 0 });
          }
        }
        await auditLogService.logEvent({
          eventType: locked ? 'TCP_AUTH_LOCKED' : 'TCP_AUTH_FAILED',
          severity: 'SECURITY',
          transport: 'TCP_BINARY',
          sourceAddr: session.remoteAddr,
          workerInfo: workerTag,
          latencyMs: elapsedMs(),
          message: locked
            ? `Khóa tạm tài khoản ${authKey} 60s sau ${failCount} lần đăng nhập sai (HW5)`
            : `Đăng nhập TCP Binary thất bại (${payload.email || 'token'}, lần ${failCount}/${AUTH_MAX_FAILED_ATTEMPTS})`,
          details: { opcode: opName, frameBytes, failCount, locked },
        });
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          code: locked ? 'AUTH_LOCKED' : 'AUTH_FAILED',
          message: locked
            ? `Đăng nhập sai ${AUTH_MAX_FAILED_ATTEMPTS} lần liên tiếp — tài khoản bị khóa tạm 60 giây`
            : `Sai thông tin đăng nhập (còn ${Math.max(0, AUTH_MAX_FAILED_ATTEMPTS - failCount)} lần thử)`,
        });
        return;
      }

      if (authKey) {
        this.failedAuthMap.delete(authKey);
      }

      session.user = {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
        balance: user.balance,
      };
      session.state = STATES.AUTHENTICATED;

      await auditLogService.logEvent({
        eventType: 'TCP_AUTH_SUCCESS',
        severity: 'INFO',
        transport: 'TCP_BINARY',
        actor: session.user,
        sourceAddr: session.remoteAddr,
        workerInfo: workerTag,
        latencyMs: elapsedMs(),
        message: `${user.fullName} đăng nhập qua Console TCP Binary (${user.role})`,
        details: { opcode: opName, newState: session.state, frameBytes },
      });

      this.sendFrame(session, OPCODES.RESPONSE_OK, {
        reqOpcode: opcode,
        message: `Đăng nhập thành công: ${user.fullName} (${user.role})`,
        data: { user: session.user, fd: session.fd, state: session.state },
      });
      return;
    }

    if (opcode === OPCODES.AUTH_REGISTER) {
      const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
      const password = typeof payload.password === 'string' ? payload.password : '';
      const fullName = typeof payload.fullName === 'string' ? payload.fullName.trim() : '';
      const phone = typeof payload.phone === 'string' && payload.phone.trim() ? payload.phone.trim().slice(0, 30) : null;

      if (!email || !email.includes('@') || password.length < 6 || fullName.length < 2) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          code: 'INVALID_INPUT',
          message: 'Email hợp lệ, mật khẩu >= 6 ký tự và họ tên >= 2 ký tự là bắt buộc',
        });
        return;
      }

      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          code: 'EMAIL_EXISTS',
          message: `Email ${email} đã được đăng ký`,
        });
        return;
      }

      if (session.user && session.roomId) {
        const oldRoomId = session.roomId;
        await PresenceService.leaveRoom(session.user.id, oldRoomId);
      }
      session.roomId = null;
      session.adminStream = false;

      const passwordHash = await bcrypt.hash(password, 10);
      const user = await prisma.user.create({
        data: {
          email,
          passwordHash,
          fullName: fullName.slice(0, 120),
          phone,
          role: 'MEMBER',
          balance: 0,
        },
      });

      session.user = {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
        balance: user.balance,
      };
      session.state = STATES.AUTHENTICATED;

      await auditLogService.logEvent({
        eventType: 'TCP_AUTH_REGISTER',
        severity: 'INFO',
        transport: 'TCP_BINARY',
        actor: session.user,
        sourceAddr: session.remoteAddr,
        workerInfo: workerTag,
        latencyMs: elapsedMs(),
        message: `${user.fullName} đăng ký tài khoản mới qua Console TCP Binary`,
        details: { email: user.email, balance: user.balance },
      });

      this.sendFrame(session, OPCODES.RESPONSE_OK, {
        reqOpcode: opcode,
        message: `Đăng ký & đăng nhập thành công: ${user.fullName} (MEMBER)`,
        data: { user: session.user, fd: session.fd, state: session.state },
      });
      return;
    }

    if (!session.user) {
      this.sendFrame(session, OPCODES.RESPONSE_ERR, {
        reqOpcode: opcode,
        code: 'UNAUTHORIZED',
        message: 'Cần xác thực LOGIN trước khi gửi lệnh đấu giá',
      });
      return;
    }

    if (opcode === OPCODES.AUTH_LOGOUT) {
      const prevUser = session.user;
      const prevRoom = session.roomId;
      if (prevRoom) {
        await PresenceService.leaveRoom(prevUser.id, prevRoom);
      }
      session.user = null;
      session.roomId = null;
      session.adminStream = false;
      session.state = STATES.CONNECTED;

      await auditLogService.logEvent({
        eventType: 'TCP_AUTH_LOGOUT',
        severity: 'INFO',
        transport: 'TCP_BINARY',
        actor: prevUser,
        roomId: prevRoom,
        sourceAddr: session.remoteAddr,
        workerInfo: workerTag,
        latencyMs: elapsedMs(),
        message: `${prevUser.fullName} đã đăng xuất khỏi Console TCP Binary`,
      });

      this.sendFrame(session, OPCODES.RESPONSE_OK, {
        reqOpcode: opcode,
        message: `Đã đăng xuất tài khoản ${prevUser.email}`,
        data: { state: session.state },
      });
      return;
    }

    if (opcode === OPCODES.USER_PROFILE) {
      const freshUser = await prisma.user.findUnique({
        where: { id: session.user.id },
        select: { id: true, email: true, fullName: true, phone: true, role: true, balance: true, createdAt: true },
      });
      if (!freshUser) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, { reqOpcode: opcode, message: 'Không tìm thấy tài khoản' });
        return;
      }
      session.user.balance = freshUser.balance;
      session.user.role = freshUser.role;
      session.user.fullName = freshUser.fullName;

      const wonItems = await prisma.item.findMany({
        where: { winnerId: freshUser.id, status: 'SOLD' },
        orderBy: { soldAt: 'desc' },
        take: 20,
        select: {
          id: true,
          title: true,
          soldPrice: true,
          soldType: true,
          soldAt: true,
          room: { select: { id: true, code: true, title: true } },
        },
      });

      this.sendFrame(session, OPCODES.RESPONSE_OK, {
        reqOpcode: opcode,
        message: `Hồ sơ tài khoản ${freshUser.fullName}`,
        data: { user: freshUser, roomId: session.roomId, state: session.state, wonItems },
      });
      return;
    }

    if (opcode === OPCODES.CREATE_ROOM) {
      const title = typeof payload.title === 'string' ? payload.title.trim() : '';
      const description = typeof payload.description === 'string' ? payload.description.trim().slice(0, 1000) : '';
      const customCode = typeof payload.code === 'string' && payload.code.trim()
        ? payload.code.trim().toUpperCase().slice(0, 40)
        : '';

      if (!title || title.length > 200) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Tên phòng không hợp lệ (vd: createroom Ten phong|MA-PHONG|Mo ta)',
        });
        return;
      }

      const roomCode = customCode || `ROYAL-${Math.floor(1000 + Math.random() * 9000)}`;
      const existing = await prisma.room.findUnique({ where: { code: roomCode } });
      if (existing) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: `Mã phòng "${roomCode}" đã tồn tại, vui lòng chọn mã khác`,
        });
        return;
      }

      const newRoom = await prisma.room.create({
        data: {
          title,
          description,
          code: roomCode,
          status: 'UPCOMING',
          createdById: session.user.id,
        },
        include: { creator: { select: { id: true, fullName: true } } },
      });

      await auditLogService.logEvent({
        eventType: 'ROOM_CREATED',
        transport: 'TCP_BINARY',
        roomId: newRoom.id,
        actor: session.user,
        sourceAddr: session.remoteAddr,
        workerInfo: workerTag,
        latencyMs: elapsedMs(),
        message: `${session.user.fullName} tạo phòng mới "${newRoom.title}" (${newRoom.code}) qua TCP Binary`,
        details: { code: newRoom.code, status: newRoom.status },
      });

      this.sendFrame(session, OPCODES.RESPONSE_OK, {
        reqOpcode: opcode,
        message: `Đã tạo phòng #${newRoom.id} [${newRoom.code}] (${newRoom.status})`,
        data: { room: newRoom },
      });
      return;
    }

    if (opcode === OPCODES.START_ROOM) {
      const targetRoom = await this.resolveRoom(payload.roomCode || payload.roomId, session.roomId);
      if (!targetRoom) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Chưa xác định phòng cần mở phiên (vd: startroom <RoomID|Mã>)',
        });
        return;
      }
      const room = await prisma.room.findUnique({ where: { id: targetRoom.id } });
      if (!room) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, { reqOpcode: opcode, message: 'Không tìm thấy phòng' });
        return;
      }
      if (room.createdById !== session.user.id && session.user.role !== 'ADMIN') {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          code: 'FORBIDDEN',
          message: 'Chỉ chủ phòng hoặc ADMIN mới được mở phiên đấu giá',
        });
        return;
      }
      if (room.status === 'ENDED') {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Phòng đấu giá đã kết thúc, không thể mở lại',
        });
        return;
      }

      if (room.status !== 'LIVE') {
        await prisma.room.update({ where: { id: room.id }, data: { status: 'LIVE' } });
      }
      const initData = await auctionEngine.initRoom(room.id);
      const members = await PresenceService.getRoomMembers(room.id);

      await auditLogService.logEvent({
        eventType: 'ROOM_STARTED',
        transport: 'TCP_BINARY',
        roomId: room.id,
        actor: session.user,
        sourceAddr: session.remoteAddr,
        workerInfo: workerTag,
        latencyMs: elapsedMs(),
        message: `${session.user.fullName} đã mở phiên LIVE cho phòng #${room.id} [${room.code}] qua TCP Binary`,
      });

      const safeState = initData?.state
        ? {
            roomId: initData.state.roomId,
            activeItemId: initData.state.activeItemId,
            callStage: initData.state.callStage,
            callDeadline: initData.state.callDeadline,
            idleDeadline: initData.state.idleDeadline,
            highestBid: initData.state.highestBid,
            demoMode: auctionEngine.config.demoMode,
          }
        : null;

      this.sendFrame(session, OPCODES.RESPONSE_OK, {
        reqOpcode: opcode,
        message: `Đã mở phiên LIVE cho phòng #${room.id} [${room.code}]`,
        data: { room: initData?.room, state: safeState, members },
      });
      return;
    }

    if (opcode === OPCODES.TOPUP) {
      const cardNumber = typeof payload.cardNumber === 'string' ? payload.cardNumber.replace(/\s+/g, '') : '';
      const phone = typeof payload.phone === 'string' ? payload.phone.trim() : '';
      const pin = typeof payload.pin === 'string' ? payload.pin.trim() : '';
      const amount = Number(payload.amount);

      if (!cardNumber || cardNumber.length < 8) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Số thẻ ngân hàng không hợp lệ (tối thiểu 8 ký tự)',
        });
        return;
      }
      if (!phone || phone.length < 6) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Số điện thoại không hợp lệ',
        });
        return;
      }
      if (!/^\d{6}$/.test(pin)) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Mã PIN phải gồm đúng 6 chữ số',
        });
        return;
      }
      if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000000) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Số tiền nạp phải lớn hơn 0 VNĐ',
        });
        return;
      }

      const updatedUser = await prisma.user.update({
        where: { id: session.user.id },
        data: { balance: { increment: amount } },
        select: { id: true, email: true, fullName: true, role: true, balance: true },
      });
      session.user.balance = updatedUser.balance;

      const maskedCard = `****${cardNumber.slice(-4)}`;
      await auditLogService.logEvent({
        eventType: 'WALLET_TOPUP',
        severity: 'INFO',
        transport: 'TCP_BINARY',
        actor: session.user,
        sourceAddr: session.remoteAddr,
        workerInfo: workerTag,
        latencyMs: elapsedMs(),
        message: `${updatedUser.fullName} đã nạp ${amount.toLocaleString('vi-VN')} VNĐ từ thẻ ${maskedCard}`,
        details: { card: maskedCard, phone, addedAmount: amount, newBalance: updatedUser.balance },
      });

      this.sendFrame(session, OPCODES.RESPONSE_OK, {
        reqOpcode: opcode,
        message: `Nạp tiền thành công +${amount.toLocaleString('vi-VN')} VNĐ! Số dư hiện tại: ${updatedUser.balance.toLocaleString('vi-VN')} VNĐ`,
        data: { balance: updatedUser.balance, addedAmount: amount },
      });
      return;
    }

    if (opcode === OPCODES.LIST_ROOMS) {
      const rooms = await prisma.room.findMany({
        orderBy: { createdAt: 'desc' },
        include: {
          items: { orderBy: { queueOrder: 'asc' }, select: { id: true, title: true, status: true, currentPrice: true, buyNowPrice: true } },
          participants: { select: { id: true } },
        },
      });
      this.sendFrame(session, OPCODES.RESPONSE_OK, {
        reqOpcode: opcode,
        message: `Tìm thấy ${rooms.length} phòng đấu giá`,
        data: rooms.map((r) => ({
          id: r.id,
          code: r.code,
          title: r.title,
          status: r.status,
          participants: r.participants.length,
          activeItem: r.items.find((i) => i.status === 'BIDDING') || null,
          waitingCount: r.items.filter((i) => i.status === 'WAITING').length,
        })),
      });
      return;
    }

    if (opcode === OPCODES.JOIN_ROOM) {
      const targetRoom = await this.resolveRoom(payload.roomCode || payload.roomId);
      if (!targetRoom) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: `Khong tim thay phong '${payload.roomCode || payload.roomId || ''}'. Go 'rooms' de xem RoomID hoac Ma phong (vd: join 40 hoac join SERKO-LUX-01).`,
        });
        return;
      }

      const roomId = targetRoom.id;
      const presence = await PresenceService.joinRoom(session.user.id, roomId, `tcp:${session.connId}`);
      if (!presence.success) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: presence.error || 'Không thể tham gia phòng đấu giá',
        });
        return;
      }
      session.roomId = roomId;
      session.state = STATES.IN_ROOM;

      const initData = await auctionEngine.initRoom(roomId);
      const members = await PresenceService.getRoomMembers(roomId);
      await this.syncWebMembers(roomId);
      if (presence.switchedFrom && presence.switchedFrom !== roomId) {
        await this.syncWebMembers(presence.switchedFrom);
      }

      await auditLogService.logEvent({
        eventType: presence.switchedFrom ? 'TCP_ROOM_SWITCHED' : 'TCP_ROOM_JOINED',
        transport: 'TCP_BINARY',
        roomId,
        actor: session.user,
        sourceAddr: session.remoteAddr,
        workerInfo: workerTag,
        latencyMs: elapsedMs(),
        message: `${session.user.fullName} vào phòng #${roomId} [${targetRoom.code}] qua TCP Binary`,
        details: { roomCode: targetRoom.code, switchedFrom: presence.switchedFrom, membersCount: members.length },
      });

      const serializeRoomState = (s) =>
        s
          ? {
              roomId: s.roomId,
              activeItemId: s.activeItemId,
              callStage: s.callStage,
              callDeadline: s.callDeadline,
              idleDeadline: s.idleDeadline,
              highestBid: s.highestBid,
              demoMode: auctionEngine.config.demoMode,
            }
          : null;

      this.sendFrame(session, OPCODES.RESPONSE_OK, {
        reqOpcode: opcode,
        message: presence.switchedFrom
          ? `Đã chuyển từ phòng #${presence.switchedFrom} sang phòng #${roomId} [${targetRoom.code}]`
          : `Đã tham gia phòng #${roomId} [${targetRoom.code}]`,
        data: { room: initData?.room, state: serializeRoomState(initData?.state), members },
      });
      return;
    }

    if (opcode === OPCODES.LEAVE_ROOM) {
      const prevRoom = session.roomId;
      await PresenceService.leaveRoom(session.user.id, prevRoom);
      await this.syncWebMembers(prevRoom);
      session.roomId = null;
      session.state = STATES.AUTHENTICATED;
      this.sendFrame(session, OPCODES.RESPONSE_OK, {
        reqOpcode: opcode,
        message: prevRoom ? `Đã rời phòng #${prevRoom}` : 'Đã đảm bảo rời khỏi mọi phòng đấu giá',
      });
      return;
    }

    if (opcode === OPCODES.ROOM_STATUS) {
      const targetRoom = await this.resolveRoom(payload.roomCode || payload.roomId, session.roomId);
      if (!targetRoom) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Chưa xác định phòng. Hãy dùng: join <RoomID|Mã> trước hoặc status <RoomID|Mã>.',
        });
        return;
      }
      const roomId = targetRoom.id;
      const initData = await auctionEngine.initRoom(roomId);
      const members = await PresenceService.getRoomMembers(roomId);
      const safeState = initData?.state
        ? {
            roomId: initData.state.roomId,
            activeItemId: initData.state.activeItemId,
            callStage: initData.state.callStage,
            callDeadline: initData.state.callDeadline,
            idleDeadline: initData.state.idleDeadline,
            highestBid: initData.state.highestBid,
            demoMode: auctionEngine.config.demoMode,
          }
        : null;
      this.sendFrame(session, OPCODES.RESPONSE_OK, {
        reqOpcode: opcode,
        message: `Trạng thái phòng #${roomId} [${targetRoom.code}]`,
        data: { room: initData?.room, state: safeState, members },
      });
      return;
    }

    if (opcode === OPCODES.PLACE_BID) {
      const targetRoom = await this.resolveRoom(payload.roomCode || payload.roomId, session.roomId);
      const amount = Number(payload.amount);
      if (!targetRoom || Number.isNaN(amount) || amount <= 0) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: !targetRoom
            ? 'Bạn chưa vào phòng nào. Hãy gõ: rooms -> rồi join <RoomID|Mã> trước khi đặt giá.'
            : 'Số tiền đặt giá không hợp lệ (vd: bid 186000000).',
        });
        return;
      }

      const result = await auctionEngine.placeBid(targetRoom.id, session.user.id, amount, {
        transport: 'TCP_BINARY',
        sourceAddr: session.remoteAddr,
        workerInfo: workerTag,
        latencyMs: elapsedMs(),
      });

      if (result.success) {
        this.sendFrame(session, OPCODES.RESPONSE_OK, {
          reqOpcode: opcode,
          message: `Đặt giá thành công ${amount.toLocaleString('vi-VN')} VNĐ tại phòng #${targetRoom.id} [${targetRoom.code}]`,
          data: result,
        });
      } else {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, { reqOpcode: opcode, message: result.message });
      }
      return;
    }

    if (opcode === OPCODES.BUY_NOW) {
      const targetRoom = await this.resolveRoom(payload.roomCode || payload.roomId, session.roomId);
      if (!targetRoom) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Bạn chưa vào phòng nào. Hãy gõ: join <RoomID|Mã> trước khi chốt giá.',
        });
        return;
      }
      const result = await auctionEngine.buyNow(targetRoom.id, session.user.id, {
        transport: 'TCP_BINARY',
        sourceAddr: session.remoteAddr,
        workerInfo: workerTag,
        latencyMs: elapsedMs(),
      });

      if (result.success) {
        this.sendFrame(session, OPCODES.RESPONSE_OK, {
          reqOpcode: opcode,
          message: `Chốt giá thành công tại phòng #${targetRoom.id} [${targetRoom.code}]!`,
          data: result,
        });
      } else {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, { reqOpcode: opcode, message: result.message });
      }
      return;
    }

    if (opcode === OPCODES.SELL_ITEM) {
      const targetRoom = await this.resolveRoom(payload.roomCode || payload.roomId, session.roomId);
      const rawTitle = typeof payload.title === 'string' ? payload.title.trim() : '';
      const rawDesc = typeof payload.description === 'string' ? payload.description.trim() : '';
      const startPrice = Number(payload.startingPrice);
      const hasBuyNow =
        payload.buyNowPrice !== undefined &&
        payload.buyNowPrice !== null &&
        String(payload.buyNowPrice).trim() !== '' &&
        Number(payload.buyNowPrice) !== 0;
      const buyPrice = hasBuyNow ? Number(payload.buyNowPrice) : null;
      const minInc = payload.minIncrement !== undefined ? Number(payload.minIncrement) : 10000;

      if (!targetRoom) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Bạn chưa vào phòng nào. Hãy gõ: join <RoomID|Mã> trước khi đăng bán.',
        });
        return;
      }
      if (!rawTitle || rawTitle.length > 200 || !Number.isFinite(startPrice) || startPrice <= 0) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Tên vật phẩm (1-200 ký tự) hoặc giá khởi điểm không hợp lệ (vd: sell Dong ho|50000000|80000000).',
        });
        return;
      }
      if (buyPrice !== null && (!Number.isFinite(buyPrice) || buyPrice <= startPrice)) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Giá chốt (nếu có) phải là số hợp lệ và lớn hơn giá khởi điểm',
        });
        return;
      }
      if (!Number.isFinite(minInc) || minInc < 10000) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Bước giá tối thiểu theo quy định là 10.000 VNĐ',
        });
        return;
      }

      const roomId = targetRoom.id;
      const room = await prisma.room.findUnique({ where: { id: roomId }, include: { items: true } });
      if (!room) {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, { reqOpcode: opcode, message: 'Không tìm thấy phòng' });
        return;
      }
      if (room.status === 'ENDED') {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: 'Phòng đấu giá đã kết thúc, không thể đăng bán thêm vật phẩm',
        });
        return;
      }
      const maxOrder = room.items.reduce((m, i) => Math.max(m, i.queueOrder), 0);
      const hasActive = room.items.some((i) => i.status === 'BIDDING');
      const shouldActivateNow = !hasActive && room.status === 'LIVE';
      let newItem = await prisma.item.create({
        data: {
          roomId,
          title: rawTitle,
          description: rawDesc ? rawDesc.slice(0, 2000) : 'Đăng bán từ Console TCP Binary',
          category: typeof payload.category === 'string' && payload.category.trim() ? payload.category.trim().slice(0, 80) : 'Sưu Tầm Console',
          startingPrice: startPrice,
          buyNowPrice: buyPrice,
          currentPrice: startPrice,
          minIncrement: minInc,
          status: 'WAITING',
          queueOrder: maxOrder + 1,
          sellerId: session.user.id,
        },
        include: { seller: { select: { id: true, fullName: true } } },
      });

      if (shouldActivateNow) {
        newItem = await auctionEngine.activateItem(roomId, newItem.id);
      }

      await auditLogService.logEvent({
        eventType: 'ITEM_REGISTERED',
        transport: 'TCP_BINARY',
        roomId,
        itemId: newItem.id,
        actor: session.user,
        sourceAddr: session.remoteAddr,
        workerInfo: workerTag,
        latencyMs: elapsedMs(),
        message: `${session.user.fullName} đăng bán "${newItem.title}" (Lot #${newItem.queueOrder}) qua TCP Binary`,
        details: { startingPrice: newItem.startingPrice, buyNowPrice: newItem.buyNowPrice, status: newItem.status },
      });

      this.sendFrame(session, OPCODES.RESPONSE_OK, {
        reqOpcode: opcode,
        message: `Đã đăng bán "${newItem.title}" vào hàng đợi #${newItem.queueOrder}`,
        data: newItem,
      });
      return;
    }

    if (opcode === OPCODES.ADMIN_CMD) {
      if (session.user.role !== 'ADMIN') {
        this.sendFrame(session, OPCODES.RESPONSE_ERR, { reqOpcode: opcode, message: 'Yêu cầu quyền ADMIN' });
        return;
      }
      const action = String(payload.action || '').toUpperCase();
      if (action === 'SUBSCRIBE_LOGS') {
        session.adminStream = true;
        this.sendFrame(session, OPCODES.RESPONSE_OK, { reqOpcode: opcode, message: 'Đã bật stream log thời gian thực về Console' });
        return;
      }
      if (action === 'FORCE_HAMMER') {
        const targetRoom = await this.resolveRoom(payload.roomCode || payload.roomId, session.roomId);
        if (!targetRoom) {
          this.sendFrame(session, OPCODES.RESPONSE_ERR, { reqOpcode: opcode, message: 'Can chi dinh RoomID hoac Ma phong (vd: hammer 40 hoac hammer SERKO-LUX-01)' });
          return;
        }
        const res = await auctionEngine.adminForceHammer(targetRoom.id, {
          transport: 'TCP_BINARY',
          actor: session.user,
          sourceAddr: session.remoteAddr,
        });
        this.sendFrame(session, res.success ? OPCODES.RESPONSE_OK : OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: res.message,
          data: res,
        });
        return;
      }
      if (action === 'SKIP_ITEM') {
        const targetRoom = await this.resolveRoom(payload.roomCode || payload.roomId, session.roomId);
        if (!targetRoom) {
          this.sendFrame(session, OPCODES.RESPONSE_ERR, { reqOpcode: opcode, message: 'Can chi dinh RoomID hoac Ma phong (vd: skip 40 hoac skip SERKO-LUX-01)' });
          return;
        }
        const res = await auctionEngine.adminSkipItem(targetRoom.id, {
          transport: 'TCP_BINARY',
          actor: session.user,
          sourceAddr: session.remoteAddr,
        });
        this.sendFrame(session, res.success ? OPCODES.RESPONSE_OK : OPCODES.RESPONSE_ERR, {
          reqOpcode: opcode,
          message: res.message,
          data: res,
        });
        return;
      }
      if (action === 'DEMO_MODE') {
        const val = auctionEngine.setDemoMode(Boolean(payload.enabled));
        await auditLogService.logEvent({
          eventType: 'DEMO_MODE_CHANGED',
          severity: 'WARN',
          transport: 'TCP_BINARY',
          actor: session.user,
          sourceAddr: session.remoteAddr,
          message: `Admin ${session.user.fullName} ${val ? 'BẬT' : 'TẮT'} Demo Fast-Forward qua Console`,
          details: { demoMode: val },
        });
        this.sendFrame(session, OPCODES.RESPONSE_OK, { reqOpcode: opcode, message: `Chế độ Demo Tua Nhanh: ${val ? 'BẬT (10s/5s)' : 'TẮT (3p/30s)'}`, data: { demoMode: val } });
        return;
      }
      if (action === 'LOGS') {
        const rawLimit = parseInt(payload.limit, 10);
        const safeLimit = Math.min(100, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : 20));
        const logs = await prisma.auctionEventLog.findMany({
          orderBy: { createdAt: 'desc' },
          take: safeLimit,
          include: {
            room: { select: { id: true, code: true, title: true } },
            item: { select: { id: true, title: true } },
          },
        });
        this.sendFrame(session, OPCODES.RESPONSE_OK, { reqOpcode: opcode, message: `${logs.length} nhật ký sự kiện gần nhất`, data: logs });
        return;
      }
      if (action === 'METRICS') {
        const workerMetrics = await auditLogService.getWorkerMetrics();
        this.sendFrame(session, OPCODES.RESPONSE_OK, {
          reqOpcode: opcode,
          message: 'System & LTM Telemetry Metrics',
          data: { tcp: this.getMetrics(), workers: workerMetrics },
        });
        return;
      }
      if (action === 'SIM_START') {
        const botSwarm = require('../services/botSwarmService');
        const targetRef = payload.roomCode || payload.roomId || session.roomId;
        if (!targetRef) {
          this.sendFrame(session, OPCODES.RESPONSE_ERR, { reqOpcode: opcode, message: 'Can chi dinh RoomID hoac Ma phong cho Simulator' });
          return;
        }
        const status = await botSwarm.startSwarm({
          roomId: targetRef,
          botCount: payload.botCount || 5,
          intensity: payload.intensity || 'NORMAL',
          actor: session.user,
        });
        this.sendFrame(session, OPCODES.RESPONSE_OK, {
          reqOpcode: opcode,
          message: `Da bat ${payload.botCount || 5} Bot ao dau gia qua TCP Binary`,
          data: status,
        });
        return;
      }
      if (action === 'SIM_STOP') {
        const botSwarm = require('../services/botSwarmService');
        const targetRoom = payload.roomCode || payload.roomId ? await this.resolveRoom(payload.roomCode || payload.roomId) : null;
        if (targetRoom) botSwarm.stopRoom(targetRoom.id);
        else botSwarm.stopAll();
        this.sendFrame(session, OPCODES.RESPONSE_OK, {
          reqOpcode: opcode,
          message: 'Da dung Bot Simulator.',
          data: botSwarm.getStatus(),
        });
        return;
      }
      this.sendFrame(session, OPCODES.RESPONSE_ERR, { reqOpcode: opcode, message: `Admin action không hỗ trợ: ${action}` });
      return;
    }

    this.sendFrame(session, OPCODES.RESPONSE_ERR, { reqOpcode: opcode, message: `Opcode không hợp lệ: 0x${opcode.toString(16)}` });
  }

  broadcastRoomEvent(roomId, event, data, message) {
    for (const session of this.clients.values()) {
      if (session.roomId === Number(roomId) || session.adminStream) {
        this.sendFrame(session, OPCODES.EVENT_PUSH, {
          event,
          roomId,
          message,
          data,
          timestamp: new Date().toISOString(),
        });
      }
    }
  }

  broadcastAdminLog(logRecord) {
    for (const session of this.clients.values()) {
      if (session.adminStream && session.user?.role === 'ADMIN') {
        this.sendFrame(session, OPCODES.EVENT_PUSH, {
          event: 'admin:new_log',
          roomId: logRecord.roomId,
          message: logRecord.message,
          data: logRecord,
          timestamp: logRecord.createdAt,
        });
      }
    }
  }

  getMetrics() {
    const activeClients = [];
    for (const session of this.clients.values()) {
      activeClients.push({
        connId: session.connId,
        fd: session.fd,
        remoteAddr: session.remoteAddr,
        state: session.state,
        roomId: session.roomId,
        userEmail: session.user?.email || null,
        role: session.user?.role || null,
        framesIn: session.framesIn,
        framesOut: session.framesOut,
        connectedAt: session.connectedAt,
      });
    }
    return {
      port: this.port,
      listening: Boolean(this.server && this.server.listening),
      startedAt: this.startedAt,
      connectedCount: activeClients.length,
      totalFramesIn: this.totalFramesIn,
      totalFramesOut: this.totalFramesOut,
      totalBytesIn: this.totalBytesIn,
      totalBytesOut: this.totalBytesOut,
      clients: activeClients,
    };
  }
}

module.exports = new TcpBinaryServer();
