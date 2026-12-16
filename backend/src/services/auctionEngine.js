const prisma = require('../config/prisma');
const auditLogService = require('./auditLogService');

class AuctionEngine {
  constructor() {
    this.io = null;
    this.tcpServer = null;
    this.udpServer = null;
    // Map: roomId -> RoomState
    this.roomStates = new Map();
    // Per-room async mutex tail to serialize concurrent placeBid / buyNow / hammer operations
    this.roomLocks = new Map();

    // Default configuration (3 minutes idle, 30s calls)
    this.config = {
      idleTimeoutSeconds: 180, // 3 phút
      callIntervalSeconds: 30, // 30 giây
      demoMode: false,         // Nếu true: 10s idle, 5s call
      demoIdleSeconds: 10,
      demoCallSeconds: 5,
    };
  }

  setIO(io) {
    this.io = io;
  }

  setNetworkTransports(tcpServer, udpServer) {
    this.tcpServer = tcpServer;
    this.udpServer = udpServer;
  }

  emitRoomEvent(roomId, eventName, payload, summaryMessage) {
    if (this.io) {
      this.io.to(`room_${roomId}`).emit(eventName, payload);
    }
    if (this.tcpServer) {
      this.tcpServer.broadcastRoomEvent(roomId, eventName, payload, summaryMessage);
    }
    if (this.udpServer) {
      this.udpServer.broadcastTelemetry(eventName.toUpperCase(), {
        roomId,
        message: summaryMessage,
        ...payload,
      });
    }
  }

  getIdleMs() {
    return (this.config.demoMode ? this.config.demoIdleSeconds : this.config.idleTimeoutSeconds) * 1000;
  }

  getCallMs() {
    return (this.config.demoMode ? this.config.demoCallSeconds : this.config.callIntervalSeconds) * 1000;
  }

  setDemoMode(enabled) {
    this.config.demoMode = Boolean(enabled);
    console.log(`[AuctionEngine] Demo mode set to: ${this.config.demoMode}`);
    return this.config.demoMode;
  }

  getRoomState(roomId) {
    if (!this.roomStates.has(roomId)) {
      this.roomStates.set(roomId, {
        roomId,
        epoch: 0,
        activeItemId: null,
        idleTimer: null,
        idleDeadline: null,
        callStage: 0, // 0: None, 1: Lần 1, 2: Lần 2, 3: Lần 3
        callTimer: null,
        callDeadline: null,
        advanceTimer: null,
        highestBid: null,
      });
    }
    return this.roomStates.get(roomId);
  }

  clearTimers(state, { cancelAdvance = false } = {}) {
    state.epoch += 1;
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
    state.idleDeadline = null;
    if (state.callTimer) {
      clearTimeout(state.callTimer);
      state.callTimer = null;
    }
    state.callStage = 0;
    state.callDeadline = null;
    if (cancelAdvance && state.advanceTimer) {
      clearTimeout(state.advanceTimer);
      state.advanceTimer = null;
    }
  }

  cancelRoomTimers(roomId) {
    const state = this.getRoomState(Number(roomId));
    this.clearTimers(state, { cancelAdvance: true });
    state.activeItemId = null;
    state.highestBid = null;
  }

  /**
   * Khởi phục tự động các phòng LIVE sau khi server khởi động lại
   */
  async bootstrapLiveRooms() {
    try {
      const liveRooms = await prisma.room.findMany({
        where: { status: 'LIVE' },
        select: { id: true, code: true },
      });
      for (const room of liveRooms) {
        await this.initRoom(room.id);
      }
      if (liveRooms.length > 0) {
        console.log(`[AuctionEngine] Đã tự động khôi phục timer cho ${liveRooms.length} phòng LIVE.`);
      }
    } catch (err) {
      console.error('[AuctionEngine.bootstrapLiveRooms error]:', err.message);
    }
  }

  /**
   * Khởi động phòng hoặc nạp trạng thái hiện tại
   */
  async initRoom(roomId) {
    const room = await prisma.room.findUnique({
      where: { id: roomId },
      include: {
        items: {
          orderBy: { queueOrder: 'asc' },
          include: {
            seller: { select: { id: true, fullName: true } },
            winner: { select: { id: true, fullName: true } },
            bids: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              include: { bidder: { select: { id: true, fullName: true } } },
            },
          },
        },
      },
    });

    if (!room) return null;

    const state = this.getRoomState(roomId);

    // Tìm item đang BIDDING hoặc item đầu tiên WAITING
    let activeItem = room.items.find((i) => i.status === 'BIDDING');

    if (!activeItem && room.status === 'LIVE') {
      const nextWaiting = room.items.find((i) => i.status === 'WAITING');
      if (nextWaiting) {
        activeItem = await this.activateItem(roomId, nextWaiting.id);
      }
    }

    if (activeItem) {
      state.activeItemId = activeItem.id;
      const latestBid = activeItem.bids && activeItem.bids[0];
      state.highestBid = latestBid
        ? { amount: latestBid.amount, bidder: latestBid.bidder }
        : { amount: activeItem.currentPrice, bidder: null };

      // Nếu đang BIDDING và chưa có timer, kích hoạt timer
      if (!state.idleTimer && !state.callTimer && room.status === 'LIVE') {
        this.startIdleTimer(roomId);
      }
    }

    return { room, state };
  }

  /**
   * Kích hoạt một lô vật phẩm lên sàn đấu giá
   */
  async activateItem(roomId, itemId) {
    const state = this.getRoomState(roomId);
    this.clearTimers(state, { cancelAdvance: true });

    const updatedItem = await prisma.item.update({
      where: { id: itemId },
      data: { status: 'BIDDING' },
      include: {
        seller: { select: { id: true, fullName: true } },
      },
    });

    await prisma.room.update({
      where: { id: roomId },
      data: { currentItemId: itemId },
    });

    state.activeItemId = updatedItem.id;
    state.highestBid = { amount: updatedItem.currentPrice, bidder: null };

    const startMsg = `Lô "${updatedItem.title}" chính thức lên sàn với giá khởi điểm ${updatedItem.startingPrice.toLocaleString('vi-VN')} VNĐ.`;
    await auditLogService.logEvent({
      roomId,
      itemId: updatedItem.id,
      eventType: 'NEXT_ITEM',
      severity: 'INFO',
      transport: 'SYSTEM',
      message: startMsg,
      details: {
        queueOrder: updatedItem.queueOrder,
        startingPrice: updatedItem.startingPrice,
        buyNowPrice: updatedItem.buyNowPrice,
        sellerId: updatedItem.sellerId,
      },
    });

    // Bắt đầu bộ đếm 3 phút nhàn rỗi
    this.startIdleTimer(roomId);

    // Phát sóng sự kiện cho toàn bộ người trong phòng (WS + TCP + UDP)
    this.emitRoomEvent(
      roomId,
      'item_activated',
      {
        item: updatedItem,
        idleDeadline: state.idleDeadline,
        idleTimeoutSeconds: this.config.demoMode ? this.config.demoIdleSeconds : this.config.idleTimeoutSeconds,
      },
      startMsg
    );

    return updatedItem;
  }

  /**
   * Bắt đầu bộ đếm thời gian 3 phút (hoặc demo) sau khi lên sàn hoặc sau khi có lượt đặt giá
   */
  startIdleTimer(roomId) {
    const state = this.getRoomState(roomId);
    this.clearTimers(state, { cancelAdvance: true });

    const idleMs = this.getIdleMs();
    const expectedEpoch = state.epoch;
    state.idleDeadline = new Date(Date.now() + idleMs);
    console.log(`[AuctionEngine] Phòng ${roomId}: Bắt đầu đếm nhàn rỗi ${idleMs / 1000}s`);

    state.idleTimer = setTimeout(() => {
      this.withRoomLock(roomId, () => this._triggerCallSequenceUnsafe(roomId, 1, expectedEpoch)).catch((err) => {
        console.error(`[AuctionEngine] Phòng ${roomId} idleTimer error:`, err.message);
      });
    }, idleMs);
  }

  /**
   * Kích hoạt chuỗi 3 lần thông báo (3-Call Countdown) dưới room lock + epoch guard
   */
  async triggerCallSequence(roomId, stage) {
    return this.withRoomLock(roomId, () => {
      const state = this.getRoomState(roomId);
      return this._triggerCallSequenceUnsafe(roomId, stage, state.epoch);
    });
  }

  async _triggerCallSequenceUnsafe(roomId, stage, expectedEpoch) {
    const state = this.getRoomState(roomId);
    if (state.epoch !== expectedEpoch || !state.activeItemId) {
      return;
    }

    state.idleTimer = null;
    state.idleDeadline = null;
    state.callStage = stage;

    const callMs = this.getCallMs();
    const deadline = new Date(Date.now() + callMs);
    state.callDeadline = deadline;

    const currentItem = await prisma.item.findUnique({
      where: { id: state.activeItemId },
    });

    if (state.epoch !== expectedEpoch) {
      return;
    }

    if (!currentItem || currentItem.status !== 'BIDDING') {
      this.clearTimers(state, { cancelAdvance: true });
      return;
    }

    const priceText = currentItem.currentPrice.toLocaleString('vi-VN') + ' VNĐ';
    const leaderName = state.highestBid?.bidder?.fullName || 'Giá khởi điểm';
    const message = `Đếm lần thứ ${stage}: Mức giá ${priceText} thuộc về ${leaderName}!`;

    await auditLogService.logEvent({
      roomId,
      itemId: currentItem.id,
      eventType: `CALL_${stage}`,
      severity: stage === 3 ? 'WARN' : 'INFO',
      transport: 'SYSTEM',
      actor: state.highestBid?.bidder || null,
      message,
      details: {
        callStage: stage,
        durationSeconds: callMs / 1000,
        deadline: deadline.toISOString(),
        currentPrice: currentItem.currentPrice,
        leaderId: state.highestBid?.bidder?.id || null,
      },
    });

    if (state.epoch !== expectedEpoch) {
      return;
    }

    // Phát sóng cho toàn phòng (WS + TCP + UDP)
    this.emitRoomEvent(
      roomId,
      'announcement_call',
      {
        stage,
        durationSeconds: callMs / 1000,
        deadline,
        currentPrice: currentItem.currentPrice,
        leader: state.highestBid?.bidder
          ? { id: state.highestBid.bidder.id, fullName: state.highestBid.bidder.fullName }
          : null,
        message,
      },
      message
    );

    const nextEpoch = state.epoch;
    state.callTimer = setTimeout(() => {
      if (stage < 3) {
        this.withRoomLock(roomId, () => this._triggerCallSequenceUnsafe(roomId, stage + 1, nextEpoch)).catch((err) => {
          console.error(`[AuctionEngine] Phòng ${roomId} call stage ${stage + 1} error:`, err.message);
        });
      } else {
        this.withRoomLock(roomId, () =>
          this._executeHammerDownUnsafe(roomId, { expectedEpoch: nextEpoch, requireCallStage3: true })
        ).catch((err) => {
          console.error(`[AuctionEngine] Phòng ${roomId} hammerDown error:`, err.message);
        });
      }
    }, callMs);
  }

  /**
   * Serialize critical state mutations per room to prevent bid/buyNow/hammer race conditions.
   */
  withRoomLock(roomId, taskFn) {
    const key = Number(roomId);
    const prev = this.roomLocks.get(key) || Promise.resolve();
    const next = prev.then(() => taskFn(), () => taskFn());
    const cleanup = next.finally(() => {
      if (this.roomLocks.get(key) === cleanup) {
        this.roomLocks.delete(key);
      }
    });
    this.roomLocks.set(key, cleanup);
    return next;
  }

  /**
   * Gõ búa chốt kết quả (Hammer Down)
   */
  async executeHammerDown(roomId, opts = { force: true }) {
    return this.withRoomLock(roomId, () => this._executeHammerDownUnsafe(roomId, opts));
  }

  async _executeHammerDownUnsafe(roomId, { expectedEpoch = null, requireCallStage3 = false, force = false } = {}) {
    const state = this.getRoomState(roomId);
    if (!force) {
      if (expectedEpoch !== null && state.epoch !== expectedEpoch) return { success: false, message: 'Phiên đếm đã được làm mới' };
      if (requireCallStage3 && state.callStage !== 3) return { success: false, message: 'Chưa hoàn tất 3 lần thông báo' };
    }

    if (!state.activeItemId) {
      this.clearTimers(state, { cancelAdvance: true });
      return { success: false, message: 'Không có vật phẩm nào đang đấu giá' };
    }

    this.clearTimers(state, { cancelAdvance: true });

    const item = await prisma.item.findUnique({
      where: { id: state.activeItemId },
      include: {
        bids: {
          orderBy: [{ amount: 'desc' }, { createdAt: 'asc' }],
          include: { bidder: { select: { id: true, fullName: true, email: true } } },
        },
      },
    });

    if (!item || item.status !== 'BIDDING') {
      return { success: false, message: 'Vật phẩm hiện không ở trạng thái đang đấu giá' };
    }

    const bidCount = item.bids.length;

    const settlement = await prisma.$transaction(async (tx) => {
      const freshItem = await tx.item.findUnique({ where: { id: item.id } });
      if (!freshItem || freshItem.status !== 'BIDDING') return { status: 'ABORTED' };

      let winningBid = null;
      const defaultedBidders = [];

      for (const cand of item.bids) {
        const acct = await tx.user.findUnique({
          where: { id: cand.bidderId },
          select: { id: true, balance: true },
        });
        if (acct && acct.balance >= cand.amount) {
          winningBid = cand;
          break;
        }
        defaultedBidders.push({ bidderId: cand.bidderId, amount: cand.amount, balance: acct?.balance ?? 0 });
      }

      if (winningBid) {
        const updatedItem = await tx.item.update({
          where: { id: item.id },
          data: {
            status: 'SOLD',
            winnerId: winningBid.bidderId,
            soldPrice: winningBid.amount,
            soldType: 'AUCTION',
            soldAt: new Date(),
          },
          include: { winner: { select: { id: true, fullName: true } } },
        });
        await tx.user.update({
          where: { id: winningBid.bidderId },
          data: { balance: { decrement: winningBid.amount } },
        });
        if (item.sellerId !== winningBid.bidderId) {
          await tx.user.update({
            where: { id: item.sellerId },
            data: { balance: { increment: winningBid.amount } },
          });
        }
        return { status: 'SOLD', updatedItem, winningBid, defaultedBidders };
      }

      const updatedItem = await tx.item.update({
        where: { id: item.id },
        data: {
          status: 'UNSOLD',
          soldAt: new Date(),
        },
      });
      return { status: 'UNSOLD', updatedItem, defaultedBidders };
    });

    if (settlement.status === 'ABORTED') {
      return { success: false, message: 'Vật phẩm đã được chốt trước đó' };
    }

    if (settlement.defaultedBidders && settlement.defaultedBidders.length > 0) {
      await auditLogService.logEvent({
        roomId,
        itemId: item.id,
        eventType: 'BIDDER_BALANCE_DEFAULTED',
        severity: 'SECURITY',
        transport: 'SYSTEM',
        message: `Phát hiện ${settlement.defaultedBidders.length} người trả giá không đủ số dư lúc gõ búa lô "${item.title}"`,
        details: { defaultedBidders: settlement.defaultedBidders },
      });
    }

    if (settlement.status === 'SOLD') {
      const { updatedItem, winningBid } = settlement;
      const winnerPublic = { id: winningBid.bidder.id, fullName: winningBid.bidder.fullName };
      const message = `Gõ búa! Chúc mừng ${winningBid.bidder.fullName} đã trúng đấu giá lô "${item.title}" với giá ${winningBid.amount.toLocaleString('vi-VN')} VNĐ!`;

      await auditLogService.logEvent({
        roomId,
        itemId: item.id,
        eventType: 'HAMMER_SOLD',
        severity: 'INFO',
        transport: 'SYSTEM',
        actor: winningBid.bidder,
        message,
        details: {
          soldType: 'AUCTION',
          soldPrice: winningBid.amount,
          startingPrice: item.startingPrice,
          bidCount,
          winnerId: winningBid.bidderId,
        },
      });

      this.emitRoomEvent(
        roomId,
        'hammer_down',
        {
          result: 'SOLD',
          item: updatedItem,
          winner: winnerPublic,
          soldPrice: winningBid.amount,
          startingPrice: item.startingPrice,
          bidCount,
          message,
        },
        message
      );
    } else {
      const { updatedItem } = settlement;
      const message = `Lô "${item.title}" kết thúc phiên đấu giá không có người trả giá hợp lệ (Chưa bán được).`;

      await auditLogService.logEvent({
        roomId,
        itemId: item.id,
        eventType: 'UNSOLD',
        severity: 'WARN',
        transport: 'SYSTEM',
        message,
        details: { startingPrice: item.startingPrice, bidsCount: bidCount },
      });

      this.emitRoomEvent(
        roomId,
        'hammer_down',
        {
          result: 'UNSOLD',
          item: updatedItem,
          message,
        },
        message
      );
    }

    // Tự động chuyển sang lô tiếp theo trong hàng đợi FIFO sau 4 giây (có epoch guard)
    const advEpoch = state.epoch;
    state.advanceTimer = setTimeout(() => {
      this.advanceToNextItem(roomId, advEpoch).catch((err) => {
        console.error(`[AuctionEngine] Phòng ${roomId} advanceTimer error:`, err.message);
      });
    }, 4000);

    return { success: true, result: settlement.status };
  }

  /**
   * Đặt giá đấu giá (Place Bid)
   * Kiểm tra điều kiện: Giá mới >= Giá hiện tại + 10.000 VNĐ
   */
  async placeBid(roomId, userId, amount, meta = {}) {
    return this.withRoomLock(roomId, () => this._placeBidUnsafe(roomId, userId, amount, meta));
  }

  async _placeBidUnsafe(roomId, userId, amount, meta = {}) {
    const startNs = process.hrtime.bigint();
    const calcLatency = () => meta.latencyMs ?? Number(process.hrtime.bigint() - startNs) / 1e6;
    const transport = meta.transport || 'WS';

    const state = this.getRoomState(roomId);
    const item = state.activeItemId
      ? await prisma.item.findUnique({
          where: { id: state.activeItemId },
          include: {
            seller: { select: { id: true, fullName: true } },
          },
        })
      : null;

    const rejectBid = async (reason, extraDetails = {}) => {
      await auditLogService.logEvent({
        roomId,
        itemId: item?.id || null,
        eventType: 'BID_REJECTED',
        severity: 'WARN',
        transport,
        actor: { id: userId },
        sourceAddr: meta.sourceAddr || null,
        workerInfo: meta.workerInfo || null,
        latencyMs: calcLatency(),
        message: reason,
        details: { attemptedAmount: amount, currentPrice: item?.currentPrice || null, ...extraDetails },
      });
      return { success: false, message: reason };
    };

    if (!Number.isFinite(amount) || amount <= 0) {
      return rejectBid('Số tiền đặt giá không hợp lệ', { reasonCode: 'INVALID_AMOUNT' });
    }

    if (!item) {
      return rejectBid('Không tìm thấy vật phẩm đang đấu giá', { reasonCode: 'ITEM_NOT_FOUND' });
    }

    if (item.status !== 'BIDDING') {
      return rejectBid('Vật phẩm này hiện không trong phiên đặt giá', { reasonCode: 'INVALID_STATUS', status: item.status });
    }

    // Ràng buộc 1 phòng: người đặt giá bắt buộc đang hiện diện trong đúng phòng này
    const participant = await prisma.roomParticipant.findUnique({ where: { userId } });
    if (!participant || participant.roomId !== Number(roomId)) {
      return rejectBid('Bạn phải tham gia phòng đấu giá này trước khi đặt giá', {
        reasonCode: 'NOT_IN_ROOM',
        actualRoomId: participant?.roomId || null,
      });
    }

    if (item.sellerId === userId) {
      return rejectBid('Người bán không được phép tự đấu giá vật phẩm của chính mình', { reasonCode: 'SELF_BID_FORBIDDEN' });
    }

    // Kiểm tra số dư tài khoản
    const bidderAccount = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, fullName: true, role: true, balance: true },
    });
    if (!bidderAccount || bidderAccount.balance < amount) {
      return rejectBid(
        `Số dư tài khoản không đủ (Hiện có: ${(bidderAccount?.balance || 0).toLocaleString('vi-VN')} VNĐ, cần: ${amount.toLocaleString('vi-VN')} VNĐ)`,
        { reasonCode: 'INSUFFICIENT_BALANCE', availableBalance: bidderAccount?.balance || 0 }
      );
    }

    if (item.buyNowPrice && item.buyNowPrice > 0 && amount >= item.buyNowPrice) {
      return rejectBid(
        `Giá đặt (${amount.toLocaleString('vi-VN')} VNĐ) đã chạm hoặc vượt Giá chốt (${item.buyNowPrice.toLocaleString('vi-VN')} VNĐ). Vui lòng dùng chức năng Mua ngay!`,
        { reasonCode: 'EXCEEDS_BUY_NOW_PRICE', buyNowPrice: item.buyNowPrice }
      );
    }

    const minIncrement = item.minIncrement || 10000;
    const requiredMinPrice = item.currentPrice + minIncrement;

    if (amount < requiredMinPrice) {
      return rejectBid(
        `Lệnh đặt giá không hợp lệ. Giá đặt phải lớn hơn giá hiện tại ít nhất ${minIncrement.toLocaleString('vi-VN')} VNĐ (Tối thiểu: ${requiredMinPrice.toLocaleString('vi-VN')} VNĐ)`,
        { reasonCode: 'BELOW_MIN_INCREMENT', requiredMinPrice, minIncrement }
      );
    }

    // Nếu người này đã là người dẫn đầu cao nhất
    if (state.highestBid?.bidder?.id === userId) {
      return rejectBid('Bạn hiện đã là người đặt giá cao nhất, không cần đặt thêm lệnh cho chính mình', {
        reasonCode: 'ALREADY_HIGHEST_BIDDER',
      });
    }

    // Tạo bản ghi Bid & cập nhật giá nguyên tử trong transaction (không lộ email ra public payload)
    const [bid, updatedItem] = await prisma.$transaction([
      prisma.bid.create({
        data: {
          itemId: item.id,
          bidderId: userId,
          amount,
        },
        include: {
          bidder: { select: { id: true, fullName: true, role: true } },
        },
      }),
      prisma.item.update({
        where: { id: item.id },
        data: { currentPrice: amount },
      }),
    ]);

    // Cập nhật state bộ nhớ
    const previousCallStage = state.callStage;
    state.highestBid = { amount, bidder: bid.bidder };

    // Hủy bỏ mọi thông báo đếm lần 1, 2, 3 nếu đang chạy
    this.clearTimers(state, { cancelAdvance: true });

    const delta = amount - item.currentPrice;
    const message = `${bid.bidder.fullName} đã nâng giá lên ${amount.toLocaleString('vi-VN')} VNĐ (+${delta.toLocaleString('vi-VN')} VNĐ)`;

    await auditLogService.logEvent({
      roomId,
      itemId: item.id,
      eventType: 'BID',
      severity: 'INFO',
      transport,
      actor: bidderAccount,
      sourceAddr: meta.sourceAddr || null,
      workerInfo: meta.workerInfo || null,
      latencyMs: calcLatency(),
      message,
      details: {
        bidId: bid.id,
        previousPrice: item.currentPrice,
        newPrice: amount,
        delta,
        resetCallStage: previousCallStage,
      },
    });

    // Bắt đầu lại bộ đếm nhàn rỗi 3 phút
    this.startIdleTimer(roomId);

    // Phát sóng sự kiện đặt giá mới cho toàn bộ người trong phòng (WS + TCP + UDP)
    this.emitRoomEvent(
      roomId,
      'new_bid',
      {
        item: updatedItem,
        bid,
        delta,
        previousPrice: item.currentPrice,
        message,
        idleDeadline: state.idleDeadline,
        idleTimeoutSeconds: this.config.demoMode ? this.config.demoIdleSeconds : this.config.idleTimeoutSeconds,
      },
      message
    );

    return { success: true, bid, item: updatedItem };
  }

  /**
   * Chốt giá ngay theo Giá chốt (Buy Now)
   */
  async buyNow(roomId, userId, meta = {}) {
    return this.withRoomLock(roomId, () => this._buyNowUnsafe(roomId, userId, meta));
  }

  async _buyNowUnsafe(roomId, userId, meta = {}) {
    const startNs = process.hrtime.bigint();
    const transport = meta.transport || 'WS';
    const state = this.getRoomState(roomId);
    const item = state.activeItemId
      ? await prisma.item.findUnique({
          where: { id: state.activeItemId },
        })
      : null;

    if (!item || item.status !== 'BIDDING') {
      return { success: false, message: 'Vật phẩm không khả dụng để chốt giá' };
    }

    // Ràng buộc 1 phòng: người mua phải đang ở trong phòng này
    const participant = await prisma.roomParticipant.findUnique({ where: { userId } });
    if (!participant || participant.roomId !== Number(roomId)) {
      return { success: false, message: 'Bạn phải tham gia phòng đấu giá này trước khi chốt giá' };
    }

    if (!item.buyNowPrice || item.buyNowPrice <= 0) {
      return { success: false, message: 'Vật phẩm này không áp dụng Giá chốt' };
    }

    if (item.sellerId === userId) {
      return { success: false, message: 'Người bán không thể tự chốt giá vật phẩm của chính mình' };
    }

    const buyer = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, fullName: true, email: true, balance: true },
    });

    if (!buyer || buyer.balance < item.buyNowPrice) {
      return {
        success: false,
        message: `Số dư tài khoản không đủ để chốt giá (Hiện có: ${(buyer?.balance || 0).toLocaleString('vi-VN')} VNĐ, cần: ${item.buyNowPrice.toLocaleString('vi-VN')} VNĐ)`,
      };
    }

    // Chốt bán ngay lập tức + quyết toán số dư nguyên tử trong transaction (kiểm tra lại số dư & status)
    const txResult = await prisma.$transaction(async (tx) => {
      const freshItem = await tx.item.findUnique({ where: { id: item.id } });
      if (!freshItem || freshItem.status !== 'BIDDING') {
        return { error: 'Vật phẩm không khả dụng để chốt giá' };
      }
      const freshBuyer = await tx.user.findUnique({ where: { id: buyer.id }, select: { balance: true } });
      if (!freshBuyer || freshBuyer.balance < item.buyNowPrice) {
        return { error: 'Số dư tài khoản không đủ để chốt giá' };
      }
      const updatedItem = await tx.item.update({
        where: { id: item.id },
        data: {
          status: 'SOLD',
          winnerId: buyer.id,
          soldPrice: item.buyNowPrice,
          soldType: 'BUY_NOW',
          soldAt: new Date(),
          currentPrice: item.buyNowPrice,
        },
        include: {
          winner: { select: { id: true, fullName: true } },
        },
      });
      await tx.user.update({
        where: { id: buyer.id },
        data: { balance: { decrement: item.buyNowPrice } },
      });
      if (item.sellerId !== buyer.id) {
        await tx.user.update({
          where: { id: item.sellerId },
          data: { balance: { increment: item.buyNowPrice } },
        });
      }
      return { updatedItem };
    });

    if (txResult.error) {
      return { success: false, message: txResult.error };
    }

    // Hủy toàn bộ timer sau khi đã giao dịch thành công
    this.clearTimers(state, { cancelAdvance: true });
    const updatedItem = txResult.updatedItem;
    const buyerPublic = { id: buyer.id, fullName: buyer.fullName };

    const message = `Xác nhận Chốt Giá! ${buyer.fullName} đã chốt sở hữu lô "${item.title}" ở mức Giá chốt ${item.buyNowPrice.toLocaleString('vi-VN')} VNĐ.`;

    await auditLogService.logEvent({
      roomId,
      itemId: item.id,
      eventType: 'BUY_NOW',
      severity: 'INFO',
      transport,
      actor: buyer,
      sourceAddr: meta.sourceAddr || null,
      workerInfo: meta.workerInfo || null,
      latencyMs: meta.latencyMs ?? Number(process.hrtime.bigint() - startNs) / 1e6,
      message,
      details: {
        soldType: 'BUY_NOW',
        soldPrice: item.buyNowPrice,
        previousPrice: item.currentPrice,
        buyerId: buyer.id,
      },
    });

    const bidCount = await prisma.bid.count({ where: { itemId: item.id } });
    this.emitRoomEvent(
      roomId,
      'item_bought_now',
      {
        item: updatedItem,
        buyer: buyerPublic,
        soldPrice: item.buyNowPrice,
        startingPrice: item.startingPrice,
        bidCount,
        message,
      },
      message
    );

    // Tự động chuyển sang lô tiếp theo trong hàng đợi FIFO sau 4 giây (có epoch guard)
    const advEpoch = state.epoch;
    state.advanceTimer = setTimeout(() => {
      this.advanceToNextItem(roomId, advEpoch).catch((err) => {
        console.error(`[AuctionEngine] Phòng ${roomId} buyNow advanceTimer error:`, err.message);
      });
    }, 4000);

    return { success: true, item: updatedItem, buyer: buyerPublic };
  }

  /**
   * Chuyển sang lô tiếp theo trong hàng đợi FIFO
   */
  async advanceToNextItem(roomId, expectedEpoch = null) {
    return this.withRoomLock(roomId, () => this._advanceToNextItemUnsafe(roomId, expectedEpoch));
  }

  async _advanceToNextItemUnsafe(roomId, expectedEpoch = null) {
    const state = this.getRoomState(roomId);
    if (expectedEpoch !== null && state.epoch !== expectedEpoch) {
      return;
    }

    this.clearTimers(state, { cancelAdvance: true });

    const room = await prisma.room.findUnique({ where: { id: roomId }, select: { id: true, status: true } });
    if (!room || room.status !== 'LIVE') {
      state.activeItemId = null;
      state.highestBid = null;
      return;
    }

    // Nếu đã có lô đang BIDDING (vd mới được kích hoạt), đồng bộ lại thay vì đóng phòng
    const alreadyBidding = await prisma.item.findFirst({
      where: { roomId, status: 'BIDDING' },
      orderBy: { queueOrder: 'asc' },
    });
    if (alreadyBidding) {
      state.activeItemId = alreadyBidding.id;
      if (!state.idleTimer && !state.callTimer) {
        this.startIdleTimer(roomId);
      }
      return;
    }

    // Tìm item tiếp theo có status WAITING theo thứ tự queueOrder
    const nextItem = await prisma.item.findFirst({
      where: {
        roomId,
        status: 'WAITING',
      },
      orderBy: { queueOrder: 'asc' },
    });

    if (nextItem) {
      console.log(`[AuctionEngine] Phòng ${roomId}: Đưa lô tiếp theo lên sàn (${nextItem.title})`);
      await this.activateItem(roomId, nextItem.id);
    } else {
      console.log(`[AuctionEngine] Phòng ${roomId}: Đã hết vật phẩm trong hàng đợi. Phiên kết thúc.`);
      state.activeItemId = null;
      state.highestBid = null;

      await prisma.room.update({
        where: { id: roomId },
        data: {
          status: 'ENDED',
          currentItemId: null,
        },
      });

      const message = 'Phiên đấu giá đã hoàn tất toàn bộ các lô trong hàng đợi. Cảm ơn quý khách đã tham dự!';

      await auditLogService.logEvent({
        roomId,
        eventType: 'ROOM_ENDED',
        severity: 'INFO',
        transport: 'SYSTEM',
        message,
      });

      this.emitRoomEvent(roomId, 'room_ended', { message }, message);
    }
  }

  /**
   * Quyền can thiệp của Quản trị viên (Admin)
   */
  async adminForceHammer(roomId, meta = {}) {
    return this.withRoomLock(roomId, async () => {
      const state = this.getRoomState(roomId);
      const item = state.activeItemId
        ? await prisma.item.findUnique({ where: { id: state.activeItemId }, select: { id: true, status: true } })
        : null;
      if (!item || item.status !== 'BIDDING') {
        return { success: false, message: 'Không có vật phẩm nào đang đấu giá để gõ búa' };
      }

      await auditLogService.logEvent({
        roomId,
        itemId: item.id,
        eventType: 'ADMIN_FORCE_HAMMER',
        severity: 'WARN',
        transport: meta.transport || 'HTTP',
        actor: meta.actor || null,
        sourceAddr: meta.sourceAddr || null,
        message: `Admin thực hiện gõ búa cưỡng bức tại phòng #${roomId}`,
      });
      const res = await this._executeHammerDownUnsafe(roomId, { force: true });
      if (!res.success) return res;
      return { success: true, message: 'Admin đã thực hiện lệnh gõ búa chốt giá sớm' };
    });
  }

  async adminSkipItem(roomId, meta = {}) {
    return this.withRoomLock(roomId, async () => {
      const state = this.getRoomState(roomId);
      const item = state.activeItemId
        ? await prisma.item.findUnique({ where: { id: state.activeItemId }, select: { id: true, status: true } })
        : null;
      if (!item || item.status !== 'BIDDING') {
        return { success: false, message: 'Không có vật phẩm nào đang đấu giá để bỏ qua' };
      }

      const skippedItemId = item.id;
      this.clearTimers(state, { cancelAdvance: true });
      await prisma.item.update({
        where: { id: skippedItemId },
        data: { status: 'UNSOLD', soldAt: new Date() },
      });

      await auditLogService.logEvent({
        roomId,
        itemId: skippedItemId,
        eventType: 'ADMIN_SKIP_ITEM',
        severity: 'WARN',
        transport: meta.transport || 'HTTP',
        actor: meta.actor || null,
        sourceAddr: meta.sourceAddr || null,
        message: `Admin bỏ qua lô #${skippedItemId} và chuyển sang lô tiếp theo`,
      });

      await this._advanceToNextItemUnsafe(roomId, null);
      return { success: true, message: 'Đã bỏ qua lô hiện tại và chuyển sang lô tiếp theo' };
    });
  }
}

// Singleton instance
const auctionEngineInstance = new AuctionEngine();
module.exports = auctionEngineInstance;

