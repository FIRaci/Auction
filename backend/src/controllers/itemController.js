const prisma = require('../config/prisma');
const auctionEngine = require('../services/auctionEngine');
const auditLogService = require('../services/auditLogService');

async function createItem(req, res) {
  try {
    const {
      roomId,
      title,
      description,
      category,
      imageUrl,
      startingPrice,
      buyNowPrice,
      minIncrement,
    } = req.body;

    const sellerId = req.user.id;

    if (!roomId || !title || !description || startingPrice === undefined) {
      return res.status(400).json({
        success: false,
        message: 'Vui lòng điền đầy đủ: ID phòng, Tên vật phẩm, Mô tả và Giá khởi điểm',
      });
    }

    const startPrice = parseFloat(startingPrice);
    const hasBuyPrice =
      buyNowPrice !== undefined &&
      buyNowPrice !== null &&
      String(buyNowPrice).trim() !== '' &&
      Number(buyNowPrice) > 0;
    const buyPrice = hasBuyPrice ? parseFloat(buyNowPrice) : null;
    const minInc = minIncrement ? parseFloat(minIncrement) : 10000;

    if (isNaN(startPrice) || startPrice <= 0) {
      return res.status(400).json({ success: false, message: 'Giá khởi điểm phải là một số dương hợp lệ' });
    }

    if (buyPrice !== null && (isNaN(buyPrice) || buyPrice <= startPrice)) {
      return res.status(400).json({ success: false, message: 'Giá chốt (nếu có) phải lớn hơn giá khởi điểm' });
    }

    if (minInc < 10000) {
      return res.status(400).json({ success: false, message: 'Bước giá tối thiểu theo quy định là 10.000 VNĐ' });
    }

    const room = await prisma.room.findUnique({
      where: { id: parseInt(roomId, 10) },
      include: { items: true },
    });

    if (!room) {
      return res.status(404).json({ success: false, message: 'Phòng đấu giá không tồn tại' });
    }

    if (room.status === 'ENDED') {
      return res.status(400).json({
        success: false,
        message: 'Phòng đấu giá đã kết thúc, không thể đăng bán thêm vật phẩm',
      });
    }

    // Tính thứ tự hàng đợi FIFO kế tiếp
    const maxOrder = room.items.reduce((max, i) => Math.max(max, i.queueOrder), 0);
    const nextQueueOrder = maxOrder + 1;

    // Tạo ở trạng thái WAITING; nếu phòng LIVE và chưa có lô BIDDING sẽ kích hoạt chuẩn qua auctionEngine.activateItem()
    const hasActiveItem = room.items.some((i) => i.status === 'BIDDING');
    const shouldActivateNow = !hasActiveItem && room.status === 'LIVE';

    let newItem = await prisma.item.create({
      data: {
        roomId: room.id,
        title,
        description,
        category: category || 'Nghệ Thuật & Sưu Tầm',
        imageUrl: imageUrl || 'https://images.unsplash.com/photo-1579783902614-a3fb3927b675?auto=format&fit=crop&w=1000&q=80',
        startingPrice: startPrice,
        buyNowPrice: buyPrice,
        currentPrice: startPrice,
        minIncrement: minInc,
        status: 'WAITING',
        queueOrder: nextQueueOrder,
        sellerId,
      },
      include: {
        seller: { select: { id: true, fullName: true } },
      },
    });

    if (shouldActivateNow) {
      newItem = await auctionEngine.activateItem(room.id, newItem.id);
    }

    // Ghi log
    await auditLogService.logEvent({
      roomId: room.id,
      itemId: newItem.id,
      eventType: 'ITEM_REGISTERED',
      transport: 'HTTP',
      actor: req.user,
      sourceAddr: req.ip,
      message: `${req.user.fullName} đã đăng ký bán đấu giá lô "${newItem.title}" (Lô #${nextQueueOrder} trong hàng đợi).`,
      details: {
        startingPrice: startPrice,
        buyNowPrice: buyPrice,
        minIncrement: minInc,
        queueOrder: nextQueueOrder,
        status: newItem.status,
      },
    });

    // Thông báo cho mọi người trong phòng
    if (auctionEngine.io) {
      auctionEngine.io.to(`room_${room.id}`).emit('item_added_to_queue', {
        item: newItem,
        queueOrder: nextQueueOrder,
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Đăng bán vật phẩm thành công. Vật phẩm đã được thêm vào hàng đợi của phiên.',
      data: newItem,
    });
  } catch (error) {
    console.error('Lỗi createItem:', error);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi đăng bán vật phẩm' });
  }
}

async function getItemById(req, res) {
  try {
    const itemId = parseInt(req.params.id, 10);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      return res.status(400).json({ success: false, message: 'ID vật phẩm không hợp lệ' });
    }
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      include: {
        seller: { select: { id: true, fullName: true } },
        winner: { select: { id: true, fullName: true } },
        bids: {
          orderBy: { createdAt: 'desc' },
          include: { bidder: { select: { id: true, fullName: true } } },
        },
      },
    });

    if (!item) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy vật phẩm' });
    }

    return res.json({ success: true, data: item });
  } catch (error) {
    console.error('Lỗi getItemById:', error);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi lấy chi tiết vật phẩm' });
  }
}

async function getItemTimeline(req, res) {
  try {
    const itemId = parseInt(req.params.id, 10);
    if (Number.isNaN(itemId)) {
      return res.status(400).json({ success: false, message: 'ID vật phẩm không hợp lệ' });
    }

    const item = await prisma.item.findUnique({
      where: { id: itemId },
      include: {
        room: { select: { id: true, code: true, title: true } },
        seller: { select: { id: true, fullName: true } },
        winner: { select: { id: true, fullName: true } },
        bids: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: { bidder: { select: { id: true, fullName: true, role: true } } },
        },
        eventLogs: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            eventType: true,
            severity: true,
            transport: true,
            actorName: true,
            message: true,
            details: true,
            createdAt: true,
          },
        },
      },
    });

    if (!item) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy vật phẩm' });
    }

    let prevPrice = item.startingPrice;
    const priceSteps = item.bids.map((b, idx) => {
      const deltaFromPrevious = b.amount - prevPrice;
      const deltaFromStart = b.amount - item.startingPrice;
      prevPrice = b.amount;
      return {
        step: idx + 1,
        bidId: b.id,
        bidder: b.bidder,
        amount: b.amount,
        deltaFromPrevious,
        deltaFromStart,
        createdAt: b.createdAt,
      };
    });

    const totalIncrease = (item.soldPrice || item.currentPrice) - item.startingPrice;
    const increasePct = item.startingPrice > 0 ? Number(((totalIncrease / item.startingPrice) * 100).toFixed(1)) : 0;

    return res.json({
      success: true,
      data: {
        item: {
          id: item.id,
          title: item.title,
          status: item.status,
          startingPrice: item.startingPrice,
          currentPrice: item.currentPrice,
          buyNowPrice: item.buyNowPrice,
          soldPrice: item.soldPrice,
          soldType: item.soldType,
          soldAt: item.soldAt,
          room: item.room,
          seller: item.seller,
          winner: item.winner,
        },
        summary: {
          totalBids: priceSteps.length,
          totalIncrease,
          increasePct,
        },
        priceSteps: [...priceSteps].reverse(),
        eventLogs: [...item.eventLogs].reverse(),
      },
    });
  } catch (error) {
    console.error('Lỗi getItemTimeline:', error);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi lấy lịch sử giá vật phẩm' });
  }
}

async function cancelItem(req, res) {
  try {
    const itemId = parseInt(req.params.id, 10);
    if (Number.isNaN(itemId)) {
      return res.status(400).json({ success: false, message: 'ID vật phẩm không hợp lệ' });
    }

    const item = await prisma.item.findUnique({ where: { id: itemId } });
    if (!item) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy vật phẩm' });
    }

    if (item.sellerId !== req.user.id && req.user.role !== 'ADMIN') {
      return res.status(403).json({ success: false, message: 'Chỉ người bán hoặc Quản trị viên mới được rút vật phẩm này' });
    }

    if (item.status !== 'WAITING') {
      return res.status(400).json({
        success: false,
        message: 'Chỉ có thể rút vật phẩm khi đang ở trạng thái chờ (WAITING) trong hàng đợi',
      });
    }

    // Soft-cancel để giữ nguyên lịch sử AuctionEventLog (không bị onDelete: Cascade xóa mất)
    await prisma.item.update({
      where: { id: itemId },
      data: { status: 'CANCELLED' },
    });

    await auditLogService.logEvent({
      roomId: item.roomId,
      itemId: item.id,
      eventType: 'ITEM_CANCELLED',
      severity: 'WARN',
      transport: 'HTTP',
      actor: req.user,
      sourceAddr: req.ip,
      message: `${req.user.fullName} đã rút lô "${item.title}" (#${item.id}) khỏi hàng đợi`,
      details: { itemId: item.id, title: item.title, queueOrder: item.queueOrder },
    });

    if (auctionEngine.io) {
      auctionEngine.io.to(`room_${item.roomId}`).emit('item_removed_from_queue', { itemId: item.id });
    }

    return res.json({ success: true, message: `Đã rút vật phẩm "${item.title}" khỏi hàng đợi` });
  } catch (error) {
    console.error('Lỗi cancelItem:', error);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi rút vật phẩm' });
  }
}

module.exports = {
  createItem,
  getItemById,
  getItemTimeline,
  cancelItem,
};

