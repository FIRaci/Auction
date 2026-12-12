const prisma = require('../config/prisma');
const PresenceService = require('../services/presenceService');
const auctionEngine = require('../services/auctionEngine');
const auditLogService = require('../services/auditLogService');

async function getRooms(req, res) {
  try {
    const rooms = await prisma.room.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        creator: { select: { id: true, fullName: true } },
        items: {
          select: {
            id: true,
            title: true,
            category: true,
            status: true,
            startingPrice: true,
            buyNowPrice: true,
            currentPrice: true,
            imageUrl: true,
            queueOrder: true,
          },
          orderBy: { queueOrder: 'asc' },
        },
        participants: {
          select: { id: true, userId: true },
        },
      },
    });

    const formattedRooms = rooms.map((room) => {
      const activeItem = room.items.find((i) => i.status === 'BIDDING');
      const previewItem = activeItem || room.items[0] || null;
      const waitingCount = room.items.filter((i) => i.status === 'WAITING').length;
      const soldCount = room.items.filter((i) => i.status === 'SOLD').length;

      return {
        id: room.id,
        title: room.title,
        description: room.description,
        code: room.code,
        status: room.status,
        creator: room.creator,
        totalItems: room.items.length,
        waitingCount,
        soldCount,
        activeItem,
        previewItem,
        participantCount: room.participants.length,
        createdAt: room.createdAt,
      };
    });

    return res.json({ success: true, data: formattedRooms });
  } catch (error) {
    console.error('Lỗi getRooms:', error);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi lấy danh sách phòng' });
  }
}

async function getRoomById(req, res) {
  try {
    const roomId = parseInt(req.params.id, 10);
    if (isNaN(roomId)) {
      return res.status(400).json({ success: false, message: 'ID phòng không hợp lệ' });
    }

    const room = await prisma.room.findUnique({
      where: { id: roomId },
      include: {
        creator: { select: { id: true, fullName: true, role: true } },
        items: {
          orderBy: { queueOrder: 'asc' },
          include: {
            seller: { select: { id: true, fullName: true } },
            winner: { select: { id: true, fullName: true } },
            bids: {
              orderBy: { createdAt: 'desc' },
              take: 50,
              include: { bidder: { select: { id: true, fullName: true } } },
            },
          },
        },
        eventLogs: {
          orderBy: { createdAt: 'desc' },
          take: 30,
          select: {
            id: true,
            roomId: true,
            itemId: true,
            eventType: true,
            severity: true,
            transport: true,
            actorName: true,
            message: true,
            createdAt: true,
          },
        },
      },
    });

    if (!room) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy phòng đấu giá' });
    }

    // Lấy danh sách thành viên đang có mặt
    const participants = await PresenceService.getRoomMembers(roomId);

    // Nạp hoặc đồng bộ trạng thái từ AuctionEngine
    const activeItem = room.items.find((i) => i.status === 'BIDDING');
    const roomState = auctionEngine.getRoomState(roomId);

    return res.json({
      success: true,
      data: {
        ...room,
        activeItem,
        participants,
        engineState: {
          callStage: roomState.callStage,
          callDeadline: roomState.callDeadline,
          idleDeadline: roomState.idleDeadline,
          demoMode: auctionEngine.config.demoMode,
        },
      },
    });
  } catch (error) {
    console.error('Lỗi getRoomById:', error);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi lấy chi tiết phòng' });
  }
}

async function createRoom(req, res) {
  try {
    const { title, description, code } = req.body;
    const userId = req.user.id;

    if (!title) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập tên phòng đấu giá' });
    }

    const roomCode = code || `ROYAL-${Math.floor(1000 + Math.random() * 9000)}`;

    const existing = await prisma.room.findUnique({ where: { code: roomCode } });
    if (existing) {
      return res.status(400).json({ success: false, message: 'Mã phòng này đã tồn tại, vui lòng chọn mã khác' });
    }

    const newRoom = await prisma.room.create({
      data: {
        title,
        description: description || '',
        code: roomCode,
        status: 'UPCOMING',
        createdById: userId,
      },
      include: {
        creator: { select: { id: true, fullName: true } },
      },
    });

    await auditLogService.logEvent({
      eventType: 'ROOM_CREATED',
      transport: 'HTTP',
      roomId: newRoom.id,
      actor: req.user,
      sourceAddr: req.ip,
      message: `${req.user.fullName} đã tạo phòng đấu giá mới "${newRoom.title}" (${newRoom.code})`,
      details: { code: newRoom.code, status: newRoom.status },
    });

    return res.status(201).json({
      success: true,
      message: 'Tạo phòng đấu giá thành công',
      data: newRoom,
    });
  } catch (error) {
    console.error('Lỗi createRoom:', error);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi tạo phòng đấu giá' });
  }
}

async function joinRoom(req, res) {
  try {
    const roomId = parseInt(req.params.id, 10);
    if (!Number.isInteger(roomId) || roomId <= 0) {
      return res.status(400).json({ success: false, message: 'ID phòng không hợp lệ' });
    }
    const userId = req.user.id;

    const room = await prisma.room.findUnique({ where: { id: roomId } });
    if (!room) {
      return res.status(404).json({ success: false, message: 'Phòng đấu giá không tồn tại' });
    }

    const presenceResult = await PresenceService.joinRoom(userId, roomId);
    if (!presenceResult.success) {
      return res.status(500).json({ success: false, message: presenceResult.error || 'Không thể tham gia phòng đấu giá' });
    }

    return res.json({
      success: true,
      message: presenceResult.switchedFrom
        ? `Đã chuyển từ phòng #${presenceResult.switchedFrom} sang phòng #${roomId}`
        : 'Tham gia phòng thành công',
      data: presenceResult,
    });
  } catch (error) {
    console.error('Lỗi joinRoom:', error);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi tham gia phòng' });
  }
}

async function leaveRoom(req, res) {
  try {
    const userId = req.user.id;
    await PresenceService.leaveRoom(userId);

    return res.json({ success: true, message: 'Đã rời phòng đấu giá' });
  } catch (error) {
    console.error('Lỗi leaveRoom:', error);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi rời phòng' });
  }
}

async function startRoom(req, res) {
  try {
    const roomId = parseInt(req.params.id, 10);
    if (Number.isNaN(roomId)) {
      return res.status(400).json({ success: false, message: 'ID phòng không hợp lệ' });
    }

    const room = await prisma.room.findUnique({ where: { id: roomId } });
    if (!room) {
      return res.status(404).json({ success: false, message: 'Phòng đấu giá không tồn tại' });
    }

    if (room.createdById !== req.user.id && req.user.role !== 'ADMIN') {
      return res.status(403).json({ success: false, message: 'Chỉ chủ phòng hoặc Quản trị viên mới được mở phiên đấu giá' });
    }

    if (room.status === 'ENDED') {
      return res.status(400).json({ success: false, message: 'Phòng đấu giá đã kết thúc, không thể mở lại' });
    }

    const updatedRoom = await prisma.room.update({
      where: { id: roomId },
      data: { status: 'LIVE' },
      include: { items: { orderBy: { queueOrder: 'asc' } } },
    });

    await auctionEngine.initRoom(roomId);

    if (auctionEngine.io) {
      auctionEngine.io.to(`room_${roomId}`).emit('room_updated', updatedRoom);
    }

    await auditLogService.logEvent({
      eventType: 'ROOM_STARTED',
      severity: 'INFO',
      transport: 'HTTP',
      roomId,
      actor: req.user,
      sourceAddr: req.ip,
      message: `${req.user.fullName} đã mở phiên đấu giá phòng #${roomId} (${updatedRoom.code})`,
    });

    return res.json({ success: true, message: 'Đã mở phiên đấu giá (LIVE)', data: updatedRoom });
  } catch (error) {
    console.error('Lỗi startRoom:', error);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi mở phiên đấu giá' });
  }
}

module.exports = {
  getRooms,
  getRoomById,
  createRoom,
  joinRoom,
  leaveRoom,
  startRoom,
};

