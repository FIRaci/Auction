const http = require('http');
const path = require('path');
const fs = require('fs');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const { JWT_SECRET } = require('./middlewares/auth');
const prisma = require('./config/prisma');
const PresenceService = require('./services/presenceService');
const auctionEngine = require('./services/auctionEngine');
const auditLogService = require('./services/auditLogService');
const tcpBinaryServer = require('./network/tcpBinaryServer');
const udpTelemetryServer = require('./network/udpTelemetryServer');

const authRoutes = require('./routes/auth');
const roomRoutes = require('./routes/rooms');
const itemRoutes = require('./routes/items');
const adminRoutes = require('./routes/admin');

const app = express();
const server = http.createServer(app);

// Cấu hình CORS (hỗ trợ cả Dev, Docker và Render same-origin production)
const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5173,http://localhost:3000')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const isDev = process.env.NODE_ENV !== 'production';

function isOriginAllowed(origin, reqHost) {
  if (!origin) return true;
  if (allowedOrigins.includes(origin)) return true;
  if (isDev && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  if (reqHost) {
    try {
      const originHost = new URL(origin).host;
      if (originHost === reqHost) return true;
    } catch {
      return false;
    }
  }
  return false;
}

app.use(
  cors((req, callback) => {
    const origin = req.headers.origin;
    const allowed = isOriginAllowed(origin, req.headers.host);
    callback(null, { origin: allowed, credentials: true });
  })
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// REST Routes
app.use('/api/auth', authRoutes);
app.use('/api/rooms', roomRoutes);
app.use('/api/items', itemRoutes);
app.use('/api/admin', adminRoutes);

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    demoMode: auctionEngine.config.demoMode,
  });
});

// Phục vụ Frontend build tĩnh (Production / Render Blueprint)
const frontendDistPath = path.resolve(__dirname, '../../frontend/dist');
const frontendIndexPath = path.join(frontendDistPath, 'index.html');
if (fs.existsSync(frontendIndexPath)) {
  app.use(express.static(frontendDistPath));
  app.use((req, res, next) => {
    if (
      req.method === 'GET' &&
      !req.path.startsWith('/api') &&
      !req.path.startsWith('/socket.io')
    ) {
      return res.sendFile(frontendIndexPath);
    }
    return next();
  });
}

// Thiết lập Socket.IO Server
const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin) || isDev) {
        return callback(null, true);
      }
      try {
        const u = new URL(origin);
        if (u.hostname.endsWith('.onrender.com')) return callback(null, true);
      } catch {
        // invalid URL
      }
      return callback(null, false);
    },
    methods: ['GET', 'POST'],
    credentials: true,
  },
});

auctionEngine.setIO(io);
auctionEngine.setNetworkTransports(tcpBinaryServer, udpTelemetryServer);
auditLogService.setIO(io);
auditLogService.setTcpServer(tcpBinaryServer);

// Middleware xác thực danh tính Socket.IO
io.use(async (socket, next) => {
  const token = socket.handshake.auth?.token || socket.handshake.query?.token;
  if (token) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      const user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        select: { id: true, email: true, fullName: true, role: true, balance: true },
      });
      if (user) {
        socket.user = user;
      }
    } catch (err) {
      auditLogService.logEvent({
        eventType: 'WS_AUTH_FAILED',
        severity: 'SECURITY',
        transport: 'WS',
        sourceAddr: socket.handshake.address,
        workerInfo: `socket:${socket.id}`,
        message: 'Token Socket.IO không hợp lệ, chuyển xuống kết nối Khách',
        details: { error: err.message },
      });
    }
  }
  next();
});

// Lắng nghe kết nối WebSocket
io.on('connection', (socket) => {
  const clientIp = socket.handshake.address || 'unknown';
  if (socket.user?.role === 'ADMIN') {
    socket.join('admin_monitors');
  }

  auditLogService.logEvent({
    eventType: 'WS_CONNECTED',
    transport: 'WS',
    actor: socket.user || null,
    sourceAddr: `${clientIp} (${socket.id})`,
    workerInfo: `pid:${process.pid}|ws:${socket.id}`,
    message: `WebSocket kết nối: ${socket.user?.fullName || 'Khách'}`,
    details: { socketId: socket.id, role: socket.user?.role || 'GUEST' },
  });

  socket.on('join_admin_logs', (callback) => {
    if (socket.user?.role === 'ADMIN') {
      socket.join('admin_monitors');
      if (callback) callback({ success: true });
    } else if (callback) {
      callback({ success: false, message: 'Yêu cầu quyền ADMIN' });
    }
  });

  /**
   * Tham gia phòng đấu giá
   * Ràng buộc: Mỗi người chỉ được ở 1 phòng tại 1 thời điểm!
   */
  socket.on('join_room', async ({ roomId }, callback) => {
    try {
      const parsedRoomId = parseInt(roomId, 10);
      if (!Number.isInteger(parsedRoomId) || parsedRoomId <= 0) {
        if (callback) callback({ success: false, message: 'Mã phòng không hợp lệ' });
        return;
      }

      // Kiểm tra phòng tồn tại trước khi cập nhật hiện diện
      const initData = await auctionEngine.initRoom(parsedRoomId);
      if (!initData) {
        if (callback) callback({ success: false, message: 'Phòng đấu giá không tồn tại' });
        return;
      }

      // Nếu user đã đăng nhập, thực hiện kiểm soát ràng buộc 1 phòng
      if (socket.user) {
        const presence = await PresenceService.joinRoom(socket.user.id, parsedRoomId, socket.id);
        if (!presence.success) {
          if (callback) callback({ success: false, message: presence.error || 'Không thể tham gia phòng đấu giá' });
          return;
        }

        if (presence.switchedFrom && presence.switchedFrom !== parsedRoomId) {
          // Rời socket room cũ
          socket.leave(`room_${presence.switchedFrom}`);
          // Thông báo cho phòng cũ cập nhật danh sách thành viên
          const oldMembers = await PresenceService.getRoomMembers(presence.switchedFrom);
          io.to(`room_${presence.switchedFrom}`).emit('room_members_updated', oldMembers);

          socket.emit('room_switched_notice', {
            message: `Bạn đã được chuyển từ phòng #${presence.switchedFrom} sang phòng #${parsedRoomId}. (Quy định: Mỗi tài khoản chỉ tham gia 1 phòng tại 1 thời điểm)`,
            previousRoomId: presence.switchedFrom,
          });
        }

        await auditLogService.logEvent({
          eventType: presence.switchedFrom ? 'ROOM_SWITCHED' : 'ROOM_JOINED',
          transport: 'WS',
          roomId: parsedRoomId,
          actor: socket.user,
          sourceAddr: `${clientIp} (${socket.id})`,
          message: presence.switchedFrom
            ? `${socket.user.fullName} tự động chuyển từ phòng #${presence.switchedFrom} sang phòng #${parsedRoomId} (Single-Room Constraint)`
            : `${socket.user.fullName} đã tham gia phòng #${parsedRoomId}`,
          details: { previousRoomId: presence.switchedFrom || null },
        });
      }

      socket.join(`room_${parsedRoomId}`);

      const members = await PresenceService.getRoomMembers(parsedRoomId);

      // Phát cho toàn phòng danh sách thành viên mới
      io.to(`room_${parsedRoomId}`).emit('room_members_updated', members);

      if (callback) {
        callback({
          success: true,
          room: initData?.room,
          state: initData?.state
            ? {
                roomId: initData.state.roomId,
                activeItemId: initData.state.activeItemId,
                callStage: initData.state.callStage,
                callDeadline: initData.state.callDeadline,
                idleDeadline: initData.state.idleDeadline,
                highestBid: initData.state.highestBid,
                demoMode: auctionEngine.config.demoMode,
              }
            : null,
          members,
        });
      }
    } catch (error) {
      console.error('[Socket join_room error]:', error);
      if (callback) callback({ success: false, message: error.message });
    }
  });

  /**
   * Rời phòng đấu giá
   */
  socket.on('leave_room', async ({ roomId }, callback) => {
    try {
      const parsedRoomId = parseInt(roomId, 10);
      socket.leave(`room_${parsedRoomId}`);

      if (socket.user) {
        await PresenceService.leaveRoom(socket.user.id, parsedRoomId);
        const members = await PresenceService.getRoomMembers(parsedRoomId);
        io.to(`room_${parsedRoomId}`).emit('room_members_updated', members);
      }

      if (callback) callback({ success: true });
    } catch (error) {
      console.error('[Socket leave_room error]:', error);
      if (callback) callback({ success: false, message: error.message });
    }
  });

  /**
   * Đặt giá đấu giá (Place Bid)
   */
  socket.on('place_bid', async ({ roomId, amount }, callback) => {
    try {
      if (!socket.user) {
        if (callback) callback({ success: false, message: 'Bạn cần đăng nhập để đặt giá' });
        return;
      }

      const parsedRoomId = parseInt(roomId, 10);
      const bidAmount = Number(amount);
      if (!Number.isInteger(parsedRoomId) || parsedRoomId <= 0) {
        if (callback) callback({ success: false, message: 'Mã phòng không hợp lệ' });
        return;
      }
      if (!Number.isFinite(bidAmount) || bidAmount <= 0) {
        if (callback) callback({ success: false, message: 'Số tiền đặt giá không hợp lệ' });
        return;
      }

      const result = await auctionEngine.placeBid(parsedRoomId, socket.user.id, bidAmount, {
        transport: 'WS',
        sourceAddr: `${clientIp} (${socket.id})`,
        workerInfo: `pid:${process.pid}|ws:${socket.id}`,
      });
      if (callback) callback(result);
    } catch (error) {
      console.error('[Socket place_bid error]:', error);
      if (callback) callback({ success: false, message: error.message });
    }
  });

  /**
   * Chốt giá vật phẩm theo Giá chốt (Buy Now)
   */
  socket.on('buy_now', async ({ roomId }, callback) => {
    try {
      if (!socket.user) {
        if (callback) callback({ success: false, message: 'Bạn cần đăng nhập để chốt giá' });
        return;
      }

      const parsedRoomId = parseInt(roomId, 10);
      if (!Number.isInteger(parsedRoomId) || parsedRoomId <= 0) {
        if (callback) callback({ success: false, message: 'Mã phòng không hợp lệ' });
        return;
      }

      const result = await auctionEngine.buyNow(parsedRoomId, socket.user.id, {
        transport: 'WS',
        sourceAddr: `${clientIp} (${socket.id})`,
        workerInfo: `pid:${process.pid}|ws:${socket.id}`,
      });
      if (callback) callback(result);
    } catch (error) {
      console.error('[Socket buy_now error]:', error);
      if (callback) callback({ success: false, message: error.message });
    }
  });

  /**
   * Ngắt kết nối
   */
  socket.on('disconnect', async (reason) => {
    const cleaned = await PresenceService.handleSocketDisconnect(socket.id);
    if (cleaned && cleaned.roomId) {
      const members = await PresenceService.getRoomMembers(cleaned.roomId);
      io.to(`room_${cleaned.roomId}`).emit('room_members_updated', members);
    }
    auditLogService.logEvent({
      eventType: 'WS_DISCONNECTED',
      transport: 'WS',
      roomId: cleaned?.roomId || null,
      actor: socket.user || null,
      sourceAddr: `${clientIp} (${socket.id})`,
      message: `WebSocket ngắt kết nối (${socket.user?.fullName || 'Khách'})`,
      details: { reason },
    });
  });
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, async () => {
  auditLogService.startWorkers();
  tcpBinaryServer.start();
  udpTelemetryServer.start();

  try {
    await prisma.roomParticipant.deleteMany({});
  } catch (err) {
    console.error('[Boot] Cleanup stale participants error:', err.message);
  }
  await auctionEngine.bootstrapLiveRooms();

  console.log(`====================================================`);
  console.log(`🏛️ RoyalAuction Server is running on port ${PORT}`);
  console.log(`⚡ WebSocket Server ready with FIFO Queue & 3-Call Engine`);
  console.log(`🌐 API Health Check: http://localhost:${PORT}/api/health`);
  console.log(`====================================================`);
});

process.on('unhandledRejection', (reason) => {
  console.error('[UnhandledRejection]', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[UncaughtException]', err);
});

const gracefulShutdown = () => {
  try {
    require('./services/botSwarmService').stopAll();
  } catch {
    // ignore
  }
  tcpBinaryServer.stop();
  udpTelemetryServer.stop();
  auditLogService.stopWorkers();
  const forceExitTimer = setTimeout(() => process.exit(0), 5000);
  forceExitTimer.unref();
  server.close(() => process.exit(0));
};

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);

module.exports = { app, server };

