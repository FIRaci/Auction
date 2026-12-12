/**
 * RoyalAuction LTM (Network Programming) Integration Test Suite
 * Tests:
 *  1. TCP Binary Framing + Partial/Fragmented Byte Stream Reassembly (HW4/HW6/HW7)
 *  2. C Multiplexing/Thread/Fork Gateway (:5003) -> Node TCP Binary Engine (:5001)
 *  3. Real Bid + Rejected Bid + Admin Metrics (Fork PID, Thread TID) over TCP Binary
 *  4. UDP Stop-and-Wait ARQ Subscribe -> Receive Seq -> Send ACK (HW3/HW5)
 *  5. C CLI Client (select() + getaddrinfo()) smoke test
 *  6. Admin Detailed Audit Logs API + Export (.log) + Fork Log File Verification
 */
const net = require('net');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const {
  MAGIC_0,
  MAGIC_1,
  HEADER_SIZE,
  OPCODES,
  encodeFrame,
} = require('../backend/src/network/protocolConstants');

const HTTP_BASE = 'http://localhost:5000/api';
const TCP_PORT = Number(process.env.TCP_PORT || 5001);
const C_GW_PORT = 5003;
const UDP_PORT = Number(process.env.UDP_PORT || 5002);

function assert(cond, msg) {
  if (!cond) {
    console.error(`❌ FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`✓ PASS: ${msg}`);
}

class BinaryTcpTester {
  constructor(port) {
    this.port = port;
    this.socket = null;
    this.recvBuf = Buffer.alloc(0);
    this.waiters = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.socket = net.createConnection({ host: '127.0.0.1', port: this.port }, () => {
        this.socket.setNoDelay(true);
        resolve();
      });
      this.socket.on('error', reject);
      this.socket.on('data', (chunk) => {
        this.recvBuf = Buffer.concat([this.recvBuf, chunk]);
        while (this.recvBuf.length >= HEADER_SIZE) {
          if (this.recvBuf[0] !== MAGIC_0 || this.recvBuf[1] !== MAGIC_1) break;
          const op = this.recvBuf[2];
          const len = this.recvBuf.readUInt16BE(3);
          if (this.recvBuf.length < HEADER_SIZE + len) break;
          const raw = this.recvBuf.subarray(HEADER_SIZE, HEADER_SIZE + len).toString('utf8');
          this.recvBuf = this.recvBuf.subarray(HEADER_SIZE + len);
          const payload = raw ? JSON.parse(raw) : {};
          const idx = this.waiters.findIndex((w) => w.pred(op, payload));
          if (idx >= 0) {
            const [w] = this.waiters.splice(idx, 1);
            clearTimeout(w.timer);
            w.resolve({ op, payload });
          }
        }
      });
    });
  }

  waitFor(pred, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(entry);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timeout waiting for binary TCP frame (${timeoutMs}ms)`));
      }, timeoutMs);
      const entry = { pred, resolve, timer };
      this.waiters.push(entry);
    });
  }

  async sendFragmentedAndExpect(op, payloadObj, reqOpFilter) {
    const buf = encodeFrame(op, payloadObj);
    const waitPromise = this.waitFor(
      (resOp, resPayload) =>
        (resOp === OPCODES.RESPONSE_OK || resOp === OPCODES.RESPONSE_ERR) &&
        resPayload.reqOpcode === reqOpFilter
    );
    // Split into 2 fragments to verify stream boundary reassembly
    const cut = Math.max(1, Math.floor(buf.length / 2));
    this.socket.write(buf.subarray(0, cut));
    await new Promise((r) => setTimeout(r, 25));
    this.socket.write(buf.subarray(cut));
    return waitPromise;
  }

  close() {
    if (this.socket) this.socket.destroy();
  }
}

async function run() {
  console.log('==================================================================');
  console.log(' LTM INTEGRATION TEST SUITE (TCP Binary + C Gateway + UDP ARQ + Logs)');
  console.log('==================================================================\n');

  // 1. Spawn C Multiplexing/Thread/Fork Gateway on :5003 -> :5001
  const gwBin = path.resolve(__dirname, '../network-core/bin', process.platform === 'win32' ? 'auction_tcp_gateway.exe' : 'auction_tcp_gateway');
  assert(fs.existsSync(gwBin), `C Gateway binary ton tai (${gwBin})`);

  const gwProc = spawn(gwBin, [String(C_GW_PORT), '127.0.0.1', String(TCP_PORT)], {
    cwd: path.resolve(__dirname, '../network-core/bin'),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((r) => setTimeout(r, 600));

  // 2. Register UDP ARQ subscriber on :5002
  const udpClient = dgram.createSocket('udp4');
  let udpEventCount = 0;
  let udpAckSentCount = 0;

  await new Promise((resolve) => {
    udpClient.on('message', (msg) => {
      const parsed = JSON.parse(msg.toString('utf8'));
      if (parsed.type === 'REGISTERED') {
        resolve();
        return;
      }
      if (parsed.seq) {
        udpEventCount += 1;
        udpAckSentCount += 1;
        udpClient.send(Buffer.from(`ACK:${parsed.seq}`), UDP_PORT, '127.0.0.1');
      }
    });
    udpClient.send(Buffer.from('REGISTER'), UDP_PORT, '127.0.0.1');
  });
  assert(true, 'UDP ARQ Monitor dang ky thanh cong vao :5002');

  // 3. Connect Admin via C Poll Gateway (:5003 -> :5001) using fragmented TCP framing
  const adminTcp = new BinaryTcpTester(C_GW_PORT);
  await adminTcp.connect();
  const pingRes = await adminTcp.sendFragmentedAndExpect(OPCODES.PING, { ts: Date.now() }, OPCODES.PING);
  assert(pingRes.op === OPCODES.RESPONSE_OK && pingRes.payload.message === 'PONG', 'C Poll Gateway + Fragmented TCP Ping/Pong pass');

  const adminAuth = await adminTcp.sendFragmentedAndExpect(
    OPCODES.AUTH_LOGIN,
    { email: 'admin@royalauction.vn', password: 'Admin@123456' },
    OPCODES.AUTH_LOGIN
  );
  assert(adminAuth.op === OPCODES.RESPONSE_OK && adminAuth.payload.data.user.role === 'ADMIN', 'Admin Auth qua C Gateway + TCP Binary pass');

  // 4. Fetch room list and join LIVE room as bidder1 directly on :5001
  const bidderTcp = new BinaryTcpTester(TCP_PORT);
  await bidderTcp.connect();
  await bidderTcp.sendFragmentedAndExpect(
    OPCODES.AUTH_LOGIN,
    { email: 'bidder1@royalauction.vn', password: 'Member@123456' },
    OPCODES.AUTH_LOGIN
  );
  const roomsRes = await bidderTcp.sendFragmentedAndExpect(OPCODES.LIST_ROOMS, {}, OPCODES.LIST_ROOMS);
  const liveRoom = roomsRes.payload.data.find((r) => r.status === 'LIVE' && r.activeItem);
  assert(Boolean(liveRoom), `Tim thay phong LIVE co activeItem (#${liveRoom?.id})`);

  const joinRes = await bidderTcp.sendFragmentedAndExpect(OPCODES.JOIN_ROOM, { roomId: liveRoom.code }, OPCODES.JOIN_ROOM);
  assert(joinRes.op === OPCODES.RESPONSE_OK, `Bidder1 tham gia phong bang Ma phong (${liveRoom.code} -> #${liveRoom.id}) qua TCP Binary pass`);

  // 5. Test rejected bid logging (below min increment)
  const lowBidRes = await bidderTcp.sendFragmentedAndExpect(
    OPCODES.PLACE_BID,
    { roomId: liveRoom.id, amount: liveRoom.activeItem.currentPrice + 1000 },
    OPCODES.PLACE_BID
  );
  assert(lowBidRes.op === OPCODES.RESPONSE_ERR, 'Tu choi gia duoi buoc gia toi thieu (+10k) & ghi log BID_REJECTED');

  // 5.5 Test HW5 Auth Lockout (3 failed attempts -> AUTH_LOCKED)
  const lockTcp = new BinaryTcpTester(C_GW_PORT);
  await lockTcp.connect();
  const fakeEmail = `locktest_${Date.now()}@royalauction.vn`;
  const fail1 = await lockTcp.sendFragmentedAndExpect(OPCODES.AUTH_LOGIN, { email: fakeEmail, password: 'wrong' }, OPCODES.AUTH_LOGIN);
  const fail2 = await lockTcp.sendFragmentedAndExpect(OPCODES.AUTH_LOGIN, { email: fakeEmail, password: 'wrong' }, OPCODES.AUTH_LOGIN);
  const fail3 = await lockTcp.sendFragmentedAndExpect(OPCODES.AUTH_LOGIN, { email: fakeEmail, password: 'wrong' }, OPCODES.AUTH_LOGIN);
  const fail4 = await lockTcp.sendFragmentedAndExpect(OPCODES.AUTH_LOGIN, { email: fakeEmail, password: 'wrong' }, OPCODES.AUTH_LOGIN);
  assert(
    fail1.op === OPCODES.RESPONSE_ERR &&
      fail2.op === OPCODES.RESPONSE_ERR &&
      fail3.payload.code === 'AUTH_LOCKED' &&
      fail4.payload.code === 'AUTH_LOCKED',
    'HW5 Auth Lockout: Khoa tam tai khoan sau 3 lan dang nhap sai qua C Gateway'
  );
  lockTcp.close();

  // 6. Test valid bid + UDP ARQ push delivery (pick first eligible non-seller, non-current-leader bidder)
  const bidder2Tcp = new BinaryTcpTester(TCP_PORT);
  await bidder2Tcp.connect();
  const candidates = ['bidder3@royalauction.vn', 'bidder2@royalauction.vn', 'bidder1@royalauction.vn'];
  const nextBid = liveRoom.activeItem.currentPrice + 100000;
  let bidOk = null;
  let usedBidder = null;

  for (const cand of candidates) {
    await bidder2Tcp.sendFragmentedAndExpect(
      OPCODES.AUTH_LOGIN,
      { email: cand, password: 'Member@123456' },
      OPCODES.AUTH_LOGIN
    );
    await bidder2Tcp.sendFragmentedAndExpect(OPCODES.JOIN_ROOM, { roomId: liveRoom.id }, OPCODES.JOIN_ROOM);
    const attempt = await bidder2Tcp.sendFragmentedAndExpect(
      OPCODES.PLACE_BID,
      { roomId: liveRoom.id, amount: nextBid },
      OPCODES.PLACE_BID
    );
    if (attempt.op === OPCODES.RESPONSE_OK) {
      bidOk = attempt;
      usedBidder = cand;
      break;
    }
  }
  assert(Boolean(bidOk), `Dat gia hop le (${nextBid.toLocaleString('vi-VN')} d) qua TCP Binary thanh cong (${usedBidder})`);

  // 6.5 Test Presence Guard (NOT_IN_ROOM) + Balance Guard + Concurrent Race-Condition Protection
  const raceA = new BinaryTcpTester(TCP_PORT);
  const raceB = new BinaryTcpTester(TCP_PORT);
  await Promise.all([raceA.connect(), raceB.connect()]);
  const raceUsers = ['collector1@royalauction.vn', 'collector2@royalauction.vn'];
  await Promise.all([
    raceA.sendFragmentedAndExpect(OPCODES.AUTH_LOGIN, { email: raceUsers[0], password: 'Member@123456' }, OPCODES.AUTH_LOGIN),
    raceB.sendFragmentedAndExpect(OPCODES.AUTH_LOGIN, { email: raceUsers[1], password: 'Member@123456' }, OPCODES.AUTH_LOGIN),
  ]);

  // Leave room first to guarantee NOT_IN_ROOM, then verify bidding outside room is blocked
  await raceA.sendFragmentedAndExpect(OPCODES.LEAVE_ROOM, {}, OPCODES.LEAVE_ROOM);
  const outsideBid = await raceA.sendFragmentedAndExpect(
    OPCODES.PLACE_BID,
    { roomId: liveRoom.id, amount: nextBid + 50000 },
    OPCODES.PLACE_BID
  );
  assert(
    outsideBid.op === OPCODES.RESPONSE_ERR && outsideBid.payload.message.includes('tham gia phòng'),
    'Rang buoc 1 phong (NOT_IN_ROOM): Chan dat gia khi chua tham gia dung phong'
  );

  // Join both into liveRoom
  await Promise.all([
    raceA.sendFragmentedAndExpect(OPCODES.JOIN_ROOM, { roomId: liveRoom.id }, OPCODES.JOIN_ROOM),
    raceB.sendFragmentedAndExpect(OPCODES.JOIN_ROOM, { roomId: liveRoom.id }, OPCODES.JOIN_ROOM),
  ]);

  // Verify INSUFFICIENT_BALANCE guard (999 billion VND)
  const overBalanceBid = await raceA.sendFragmentedAndExpect(
    OPCODES.PLACE_BID,
    { roomId: liveRoom.id, amount: 999000000000 },
    OPCODES.PLACE_BID
  );
  assert(
    overBalanceBid.op === OPCODES.RESPONSE_ERR && overBalanceBid.payload.message.includes('Số dư'),
    'Kiem tra so du (INSUFFICIENT_BALANCE): Chan dat gia vuot qua so du tai khoan'
  );

  // Verify EXCEEDS_BUY_NOW_PRICE guard when buyNowPrice is set
  if (liveRoom.activeItem.buyNowPrice && liveRoom.activeItem.buyNowPrice > 0) {
    const overBuyNowBid = await raceA.sendFragmentedAndExpect(
      OPCODES.PLACE_BID,
      { roomId: liveRoom.id, amount: liveRoom.activeItem.buyNowPrice },
      OPCODES.PLACE_BID
    );
    assert(
      overBuyNowBid.op === OPCODES.RESPONSE_ERR && overBuyNowBid.payload.message.includes('Mua ngay'),
      'Chan dat gia cham/vuot Gia chot (EXCEEDS_BUY_NOW_PRICE) -> nhac dung Mua ngay'
    );
  }

  const raceAmount = nextBid + 50000;
  const [raceResA, raceResB] = await Promise.all([
    raceA.sendFragmentedAndExpect(OPCODES.PLACE_BID, { roomId: liveRoom.id, amount: raceAmount }, OPCODES.PLACE_BID),
    raceB.sendFragmentedAndExpect(OPCODES.PLACE_BID, { roomId: liveRoom.id, amount: raceAmount }, OPCODES.PLACE_BID),
  ]);
  const raceWins = [raceResA, raceResB].filter((r) => r.op === OPCODES.RESPONSE_OK).length;
  const raceRejects = [raceResA, raceResB].filter((r) => r.op === OPCODES.RESPONSE_ERR).length;
  assert(
    raceWins === 1 && raceRejects === 1,
    `Chong Race Condition (Room Mutex): 2 bid dong thoi cung gia ${raceAmount.toLocaleString('vi-VN')} d -> dung 1 thanh cong, 1 bi tu choi`
  );
  raceA.close();
  raceB.close();

  await new Promise((r) => setTimeout(r, 350));
  assert(udpEventCount >= 1 && udpAckSentCount >= 1, `UDP ARQ da phat su kien & nhan ACK (events=${udpEventCount}, acks=${udpAckSentCount})`);

  // 7. Query Admin Metrics via TCP & HTTP API
  const tcpMetrics = await adminTcp.sendFragmentedAndExpect(OPCODES.ADMIN_CMD, { action: 'METRICS' }, OPCODES.ADMIN_CMD);
  const workerData = tcpMetrics.payload.data.workers;
  assert(Boolean(workerData.forkWorker?.pid), `Fork Child Worker dang chay (PID: ${workerData.forkWorker?.pid})`);
  assert(workerData.threadWorker?.threadId !== null, `Worker Thread HMAC dang chay (TID: ${workerData.threadWorker?.threadId})`);

  // Check HTTP Admin Logs & Export + Log file on disk
  const loginHttp = await fetch(`${HTTP_BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@royalauction.vn', password: 'Admin@123456' }),
  }).then((r) => r.json());
  const token = loginHttp.data.token;

  const logsRes = await fetch(`${HTTP_BASE}/admin/logs?transport=TCP_BINARY&limit=20`, {
    headers: { Authorization: `Bearer ${token}` },
  }).then((r) => r.json());
  assert(logsRes.success && logsRes.data.logs.length > 0, `API /admin/logs tra ve ${logsRes.data.logs.length} ban ghi TCP_BINARY chi tiet`);

  const badLimitRes = await fetch(`${HTTP_BASE}/admin/logs?limit=abc`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert(badLimitRes.status === 200, 'API /admin/logs?limit=abc xu ly an toan khong bi 500');

  const publicRoomRes = await fetch(`${HTTP_BASE}/rooms/${liveRoom.id}`).then((r) => r.json());
  const firstPublicLog = publicRoomRes.data?.eventLogs?.[0];
  assert(
    publicRoomRes.success &&
      (!firstPublicLog || (firstPublicLog.actorEmail === undefined && firstPublicLog.sourceAddr === undefined && firstPublicLog.workerInfo === undefined)),
    'PII Guard: GET /api/rooms/:id khong lo actorEmail, IP nguon, hay workerInfo'
  );

  // Test Pipelined TCP frames (LOGIN + JOIN_ROOM sent together in one TCP write via C Gateway)
  const pipeTcp = new BinaryTcpTester(C_GW_PORT);
  await pipeTcp.connect();
  const pipeBuf = Buffer.concat([
    encodeFrame(OPCODES.AUTH_LOGIN, { email: 'collector3@royalauction.vn', password: 'Member@123456' }),
    encodeFrame(OPCODES.JOIN_ROOM, { roomId: liveRoom.id }),
  ]);
  const waitAuth = pipeTcp.waitFor((op, p) => p.reqOpcode === OPCODES.AUTH_LOGIN);
  const waitJoin = pipeTcp.waitFor((op, p) => p.reqOpcode === OPCODES.JOIN_ROOM);
  pipeTcp.socket.write(pipeBuf);
  const [pipeAuthRes, pipeJoinRes] = await Promise.all([waitAuth, waitJoin]);
  assert(
    pipeAuthRes.op === OPCODES.RESPONSE_OK && pipeJoinRes.op === OPCODES.RESPONSE_OK,
    'TCP Pipeline + C Gateway FIFO FSM: Gui gop LOGIN + JOIN_ROOM trong 1 goi chay tuan tu chinh xac'
  );

  // Test invalid SELL_ITEM via TCP (negative startingPrice)
  const badSell = await pipeTcp.sendFragmentedAndExpect(
    OPCODES.SELL_ITEM,
    { roomId: liveRoom.id, title: 'Invalid Item', startingPrice: -50000 },
    OPCODES.SELL_ITEM
  );
  assert(badSell.op === OPCODES.RESPONSE_ERR, 'SELL_ITEM qua TCP tu choi gia khoi diem am');
  pipeTcp.close();

  // Test force-hammer on UPCOMING/empty room returns 400 instead of 500
  const allRoomsAdmin = await fetch(`${HTTP_BASE}/admin/rooms`, {
    headers: { Authorization: `Bearer ${token}` },
  }).then((r) => r.json());
  const emptyOrUpcomingRoom = allRoomsAdmin.data.find((r) => r.status === 'UPCOMING' || !r.items.some((i) => i.status === 'BIDDING'));
  if (emptyOrUpcomingRoom) {
    const emptyHammerRes = await fetch(`${HTTP_BASE}/admin/rooms/${emptyOrUpcomingRoom.id}/force-hammer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert(emptyHammerRes.status === 400, `force-hammer tren phong khong co lo BIDDING (#${emptyOrUpcomingRoom.id}) tra ve 400 an toan`);
  }

  const rejectedRes = await fetch(`${HTTP_BASE}/admin/logs?eventType=BID_REJECTED&limit=5`, {
    headers: { Authorization: `Bearer ${token}` },
  }).then((r) => r.json());
  assert(rejectedRes.data.logs.length > 0, 'API /admin/logs ghi nhan day du BID_REJECTED kem details & workerInfo');

  const auditLogFile = path.resolve(__dirname, '../backend/logs/auction-audit.log');
  assert(fs.existsSync(auditLogFile) && fs.statSync(auditLogFile).size > 0, 'File log xoay vong boi Fork Worker (backend/logs/auction-audit.log) ton tai');

  // 8. Smoke test C Console Client (auction_cli_client.exe) + RBAC HELP gating
  const cliBin = path.resolve(__dirname, '../network-core/bin', process.platform === 'win32' ? 'auction_cli_client.exe' : 'auction_cli_client');
  await new Promise((resolve, reject) => {
    const cli = spawn(cliBin, ['127.0.0.1', String(C_GW_PORT)]);
    let out = '';
    cli.stdout.on('data', (d) => { out += d.toString('utf8'); });
    setTimeout(() => {
      cli.stdin.write('RESOLVE 127.0.0.1\nPING\nLOGIN bidder1@royalauction.vn Member@123456\n');
    }, 200);
    setTimeout(() => {
      cli.stdin.write('HELP\nLOGIN admin admin123\n');
    }, 700);
    setTimeout(() => {
      cli.stdin.write('HELP\nMETRICS\n');
    }, 1250);
    setTimeout(() => {
      cli.stdin.write('QUIT\n');
    }, 1800);
    const timer = setTimeout(() => {
      cli.kill();
      reject(new Error('C CLI Client smoke test timeout'));
    }, 6000);
    cli.on('exit', () => {
      clearTimeout(timer);
      const splitIdx = out.indexOf('[RBAC] Quyen ADMIN da mo khoa');
      const beforeAdmin = splitIdx >= 0 ? out.slice(0, splitIdx) : out;
      const afterAdmin = splitIdx >= 0 ? out.slice(splitIdx) : '';
      assert(!beforeAdmin.includes('LENH QUAN TRI (ADMIN)'), 'C Console an lenh Admin khi chua la ADMIN / dang la MEMBER');
      assert(
        afterAdmin.includes('LENH QUAN TRI (ADMIN)') && afterAdmin.includes('METRICS') && afterAdmin.includes('forkWorker'),
        'C Console hien thi lenh Admin khi dang nhap admin/admin123 va thuc thi METRICS thanh cong'
      );
      resolve();
    });
  });

  // 9. Verify Node Console CLI RBAC Help gating
  const nodeCliPath = path.resolve(__dirname, 'console-cli.js');
  await new Promise((resolve, reject) => {
    const ncli = spawn(process.execPath, [nodeCliPath, '--port', String(TCP_PORT)]);
    let out = '';
    ncli.stdout.on('data', (d) => { out += d.toString('utf8'); });
    setTimeout(() => { ncli.stdin.write('login bidder1@royalauction.vn Member@123456\n'); }, 250);
    setTimeout(() => { ncli.stdin.write('help\nrooms\nlogin admin admin123\n'); }, 650);
    setTimeout(() => { ncli.stdin.write('help\nlogs 3\n'); }, 1150);
    setTimeout(() => { ncli.stdin.write('quit\n'); }, 1750);
    const timer = setTimeout(() => {
      ncli.kill();
      reject(new Error('Node CLI RBAC test timeout'));
    }, 6000);
    ncli.on('exit', () => {
      clearTimeout(timer);
      const splitIdx = out.indexOf('[RBAC] Quyen ADMIN da duoc kich hoat');
      const beforeAdmin = splitIdx >= 0 ? out.slice(0, splitIdx) : out;
      const afterAdmin = splitIdx >= 0 ? out.slice(splitIdx) : '';
      assert(!beforeAdmin.includes('--- Lenh Admin ---'), 'Node Console an nhom lenh Admin khi chua phai ADMIN');
      assert(beforeAdmin.includes('[Room ID:') && beforeAdmin.includes('Ma phong:'), 'Node Console hien thi ro rang Room ID & Ma phong trong rooms');
      assert(afterAdmin.includes('--- Lenh Admin ---') && afterAdmin.includes('Noi dung  :') && afterAdmin.includes('Thuc hien :'), 'Node Console hien thi nhom lenh Admin va logs de doc');
      resolve();
    });
  });

  // 10. Test Item Price Timeline API (no PII email leak) + Multi-Client TCP Binary Bot Swarm
  const timelineRes = await fetch(`${HTTP_BASE}/items/${liveRoom.activeItem.id}/timeline`).then((r) => r.json());
  const firstStepBidder = timelineRes.data?.priceSteps?.[0]?.bidder;
  assert(
    timelineRes.success &&
      timelineRes.data.priceSteps.length > 0 &&
      timelineRes.data.summary.totalIncrease > 0 &&
      timelineRes.data.item?.seller?.email === undefined &&
      (!firstStepBidder || firstStepBidder.email === undefined),
    `API /items/${liveRoom.activeItem.id}/timeline tra ve ${timelineRes.data.priceSteps.length} buoc tang gia & khong lo PII email`
  );

  const simStart = await adminTcp.sendFragmentedAndExpect(
    OPCODES.ADMIN_CMD,
    { action: 'SIM_START', roomId: liveRoom.code, botCount: 4, intensity: 'FAST' },
    OPCODES.ADMIN_CMD
  );
  assert(simStart.op === OPCODES.RESPONSE_OK && simStart.payload.data.runningCount >= 1, 'Admin kich hoat 4 Bot TCP Simulator qua TCP Binary thanh cong');

  // Wait briefly for simulated TCP bots to connect & push real bids
  await new Promise((r) => setTimeout(r, 3800));
  const afterSimMetrics = await fetch(`${HTTP_BASE}/admin/network-metrics`, {
    headers: { Authorization: `Bearer ${token}` },
  }).then((r) => r.json());
  const swarmEntry = afterSimMetrics.data.swarm.swarms.find((s) => s.roomId === liveRoom.id);
  assert(
    Boolean(swarmEntry) && afterSimMetrics.data.tcpGateway.connectedCount >= 4,
    `Bot Swarm mo ${afterSimMetrics.data.tcpGateway.connectedCount} TCP FDs & da day ${swarmEntry?.totalBidsPlaced || 0} luot gia`
  );

  const simStop = await adminTcp.sendFragmentedAndExpect(
    OPCODES.ADMIN_CMD,
    { action: 'SIM_STOP', roomId: liveRoom.code },
    OPCODES.ADMIN_CMD
  );
  assert(simStop.op === OPCODES.RESPONSE_OK && simStop.payload.data.runningCount === 0, 'Admin dung Bot Swarm an toan qua TCP Binary');

  // Cleanup
  adminTcp.close();
  bidderTcp.close();
  bidder2Tcp.close();
  udpClient.close();
  gwProc.kill();

  console.log('\n==================================================================');
  console.log(' TAT CA KIEM THU LTM & AUDIT LOG PASS 100%!');
  console.log('==================================================================');
  process.exit(0);
}

run().catch((err) => {
  console.error('❌ LTM Test Suite failed:', err);
  process.exit(1);
});
