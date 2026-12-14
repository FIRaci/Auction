/**
 * RoyalAuction Interactive Console CLI (TCP Binary Framing Client + Admin Inspector)
 * Connects over Raw TCP Binary Protocol (Port 5001 default, or 5003 via C Poll Gateway).
 *
 * Usage:
 *   node scripts/console-cli.js                  # Interactive Bidder Console (:5001)
 *   node scripts/console-cli.js --admin          # Admin Telemetry & Live Log Console (:5001)
 *   node scripts/console-cli.js --port 5003      # Connect via C poll/thread/fork Gateway
 */
const net = require('net');
const readline = require('readline');
const dns = require('dns').promises;
const {
  MAGIC_0,
  MAGIC_1,
  HEADER_SIZE,
  OPCODES,
  OPCODE_NAMES,
  encodeFrame,
} = require('../backend/src/network/protocolConstants');

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};

const HOST = getArg('--host', '127.0.0.1');
const PORT = Number(getArg('--port', '5001'));
const IS_ADMIN_PRESET = args.includes('--admin');
const HEARTBEAT_INTERVAL_MS = 60 * 1000;
const MAX_RECONNECT_ATTEMPTS = 5;

let socket = null;
let heartbeatTimer = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let userRequestedQuit = false;
let silentPingInFlight = false;
let pingSentAt = 0;

let currentUser = null;
let currentUserRole = null;
let currentRoomId = null;
let currentRoomCode = null;
let currentActiveItem = null;
let recvBuf = Buffer.alloc(0);

let pendingPromptMode = null; // { kind: 'confirm'|'password'|'text', resolve }
let maskInput = false;

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: 'ra-cli> ',
});

// Mask password echo when readline prompts for sensitive input
const originalWriteToOutput = rl._writeToOutput.bind(rl);
rl._writeToOutput = function writeMasked(str) {
  if (maskInput) {
    if (str === rl.getPrompt()) {
      originalWriteToOutput(str);
    } else if (str === '\r\n' || str === '\n' || str === '\r') {
      originalWriteToOutput('\n');
    } else if (str.startsWith('\x1b') || str.startsWith('\b')) {
      originalWriteToOutput(str);
    } else if (str.length > 0) {
      originalWriteToOutput('*'.repeat(str.length));
    }
    return;
  }
  originalWriteToOutput(str);
};

function clearLine() {
  process.stdout.write('\r\x1b[K');
}

function updatePrompt() {
  const userTag = currentUser ? `${currentUser.fullName}` : 'guest';
  if (currentRoomId) {
    const roomLabel = currentRoomCode ? `#${currentRoomId}·${currentRoomCode}` : `#${currentRoomId}`;
    rl.setPrompt(`ra-cli [${userTag} @ ${roomLabel}]> `);
  } else if (currentUser) {
    rl.setPrompt(`ra-cli [${userTag}]> `);
  } else {
    rl.setPrompt('ra-cli> ');
  }
}

function askQuestion(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    maskInput = false;
    pendingPromptMode = { resolve };
    rl.setPrompt(question);
    rl.prompt();
    maskInput = hidden;
  });
}

function formatMoney(v) {
  return typeof v === 'number' && Number.isFinite(v) ? `${v.toLocaleString('vi-VN')} d` : 'N/A';
}

function parseMoneyInput(raw) {
  if (!raw) return NaN;
  const cleaned = String(raw).replace(/[.,_\sđd]/gi, '');
  if (!/^\d+$/.test(cleaned)) return NaN;
  return Number(cleaned);
}

function formatReadableTime(iso) {
  if (!iso) return '--:--:--';
  return new Date(iso).toLocaleString('vi-VN', { hour12: false });
}

function formatRemaining(deadlineMs) {
  if (!deadlineMs || !Number.isFinite(deadlineMs)) return null;
  const diffSec = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
  const m = Math.floor(diffSec / 60);
  const s = diffSec % 60;
  return m > 0 ? `${m}p ${String(s).padStart(2, '0')}s` : `${s}s`;
}

function summarizeAuditDetails(raw) {
  if (!raw) return null;
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const parts = [];
    if (obj.previousPrice !== undefined && obj.newPrice !== undefined) {
      parts.push(`Gia: ${formatMoney(obj.previousPrice)} -> ${formatMoney(obj.newPrice)} (+${formatMoney(obj.delta ?? obj.newPrice - obj.previousPrice)})`);
    }
    if (obj.soldPrice !== undefined) parts.push(`Gia chot: ${formatMoney(obj.soldPrice)} (${obj.soldType || 'AUCTION'})`);
    if (obj.reasonCode) parts.push(`Ma tu choi: ${obj.reasonCode}`);
    if (obj.attemptedAmount !== undefined) parts.push(`Gia da dat: ${formatMoney(obj.attemptedAmount)}`);
    if (obj.switchedFrom) parts.push(`Chuyen tu phong #${obj.switchedFrom}`);
    if (obj.callStage) parts.push(`Lan goi gia #${obj.callStage} (${obj.durationSeconds || '--'}s)`);
    if (obj.roomCode) parts.push(`Ma phong: ${obj.roomCode}`);
    if (obj.demoMode !== undefined) parts.push(`Demo Tua Nhanh: ${obj.demoMode ? 'BAT' : 'TAT'}`);
    if (parts.length > 0) return parts.join(' | ');
    return Object.entries(obj)
      .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
      .join(' | ');
  } catch {
    return String(raw);
  }
}

function printLogRow(l) {
  const ts = formatReadableTime(l.createdAt);
  const roomText = l.roomId
    ? `Phong #${l.roomId}${l.room?.code ? ` (${l.room.code})` : ''}`
    : 'Toan he thong (GLOBAL)';
  const itemText = l.item?.title ? ` | Vat pham: ${l.item.title}` : l.itemId ? ` | Lo #${l.itemId}` : '';
  const actorText = l.actorName
    ? `${l.actorName}${l.actorEmail ? ` <${l.actorEmail}>` : ''}`
    : l.actorEmail || 'He thong';
  const lat = typeof l.latencyMs === 'number' ? ` | Do tre: ${l.latencyMs.toFixed(2)}ms` : '';
  const readableDetails = summarizeAuditDetails(l.details);

  console.log(`\n  [${ts}] [${l.severity}] [${l.transport}] Su kien: ${l.eventType}`);
  console.log(`    Vi tri    : ${roomText}${itemText}`);
  console.log(`    Thuc hien : ${actorText}${l.sourceAddr ? ` (IP/Socket: ${l.sourceAddr})` : ''}`);
  console.log(`    Noi dung  : ${l.message}`);
  if (readableDetails) console.log(`    Chi tiet  : ${readableDetails}`);
  if (l.workerInfo) console.log(`    He thong  : ${l.workerInfo}${lat}`);
}

function printRoomDetail(data) {
  const room = data.room;
  const state = data.state;
  const members = data.members || [];
  const items = room.items || [];
  const active = items.find((i) => i.status === 'BIDDING');
  const waiting = items.filter((i) => i.status === 'WAITING');

  currentActiveItem = active || null;
  console.log(`  Phong      : Room ID #${room.id} (Ma: ${room.code}) | ${room.title} [${room.status}]`);
  console.log(`  Thanh vien : ${members.length} nguoi dang co mat`);

  if (state?.demoMode !== undefined) {
    console.log(`  Che do dem : ${state.demoMode ? 'DEMO FAST-FORWARD (10s / 5s)' : 'CHUAN (3 phut / 30s)'}`);
  }

  if (active) {
    const minInc = active.minIncrement || 10000;
    const minNextBid = active.currentPrice + minInc;
    const latestBid = active.bids?.[0] || null;
    const leaderName = state?.highestBid?.bidder?.fullName || latestBid?.bidder?.fullName || 'Chua co ai dat gia';

    console.log(`  --- VAT PHAM DANG DAU ---`);
    console.log(`  Ten lo     : ${active.title} (Lot #${active.queueOrder})`);
    console.log(`  Gia HT     : ${formatMoney(active.currentPrice)}${active.buyNowPrice ? ` | Gia chot: ${formatMoney(active.buyNowPrice)}` : ''}`);
    console.log(`  Dan dau    : ${leaderName}`);
    console.log(`  Bid toi thieu ke tiep: ${formatMoney(minNextBid)} (buoc gia +${formatMoney(minInc)})`);

    if (state?.callStage > 0) {
      const rem = formatRemaining(state.callDeadline);
      console.log(`  Dem nguoc  : GOI GIA LAN ${state.callStage}/3${rem ? ` — con ${rem} truoc lan tiep/go bua!` : ''}`);
    } else if (state?.idleDeadline) {
      const rem = formatRemaining(state.idleDeadline);
      console.log(`  Dem nguoc  : Dang mo dau gia${rem ? ` — con ${rem} truoc khi goi gia lan 1` : ''}`);
    }

    if (active.bids && active.bids.length > 0) {
      console.log(`  Lich su dat gia gan nhat (${Math.min(5, active.bids.length)}/${active.bids.length}):`);
      active.bids.slice(0, 5).forEach((b, idx) => {
        console.log(`    ${idx + 1}. ${b.bidder?.fullName || 'Nguoi choi'}: ${formatMoney(b.amount)} (${formatReadableTime(b.createdAt)})`);
      });
    }
    console.log('  [Goi y] Go "bid <so_tien>" de tra gia, hoac "buynow" de mua ngay!');
  } else {
    console.log('  Dang dau   : Chua co vat pham nao dang dau gia (phong chua mo phien)');
  }

  if (waiting.length > 0) {
    console.log(`  Hang doi dau gia (${waiting.length} vat pham cho):`);
    waiting.slice(0, 8).forEach((w) => {
      console.log(`    - Vat pham #${w.queueOrder}: ${w.title} (Gia khoi diem: ${formatMoney(w.startingPrice)}${w.buyNowPrice ? ` | Gia mua ngay: ${formatMoney(w.buyNowPrice)}` : ''})`);
    });
    if (waiting.length > 8) console.log(`    ... va ${waiting.length - 8} vat pham khac.`);
  }
}

function sendCmd(opcode, payload = {}) {
  if (!socket || socket.destroyed) {
    console.log('[TCP] Chua co ket noi toi server.');
    return false;
  }
  socket.write(encodeFrame(opcode, payload));
  return true;
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (socket && !socket.destroyed && !silentPingInFlight) {
      silentPingInFlight = true;
      sendCmd(OPCODES.PING, { ts: Date.now(), silent: true });
    }
  }, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function handleServerFrame(opcode, payload) {
  // Ignore silent heartbeat PONG
  if (opcode === OPCODES.RESPONSE_OK && payload.reqOpcode === OPCODES.PING && silentPingInFlight && pingSentAt === 0) {
    silentPingInFlight = false;
    return;
  }

  clearLine();

  if (opcode === OPCODES.EVENT_PUSH) {
    const ev = payload.event || 'event';
    const d = payload.data || {};
    if (ev === 'admin:new_log' && d) {
      console.log('\n[LIVE ADMIN LOG]');
      printLogRow(d);
    } else if (ev === 'bid_placed' || ev === 'new_bid') {
      const bidder = d.bid?.bidder?.fullName || d.bidderName || 'Bidder';
      const amt = d.bid?.amount ?? d.item?.currentPrice ?? d.amount;
      console.log(`\n[LIVE BID | Room #${payload.roomId}] ${bidder} dat ${formatMoney(amt)}${d.item?.title ? ` — ${d.item.title}` : ''}`);
      if (d.item) {
        currentActiveItem = d.item;
        console.log(`  Bid toi thieu ke tiep: ${formatMoney(d.item.currentPrice + (d.item.minIncrement || 10000))}`);
      }
    } else if (ev === 'auction_call' || ev === 'call_announcement') {
      const rem = formatRemaining(d.callDeadline);
      console.log(`\n[GOI GIA LAN ${d.callStage || '?'}/3 | Room #${payload.roomId}] ${payload.message || d.message || ''}${rem ? ` (con ${rem})` : ''}`);
    } else if (ev === 'item_sold' || ev === 'hammer_down' || ev === 'buy_now_sold') {
      const itemTitle = d.item?.title || 'Vat pham';
      const winner = d.winner?.fullName || d.item?.winner?.fullName || 'Khong xac dinh';
      const price = d.soldPrice ?? d.item?.soldPrice ?? d.item?.currentPrice;
      console.log(`\n[CHOT LO / SOLD | Room #${payload.roomId}] ${itemTitle} -> ${winner} (${formatMoney(price)}, ${d.soldType || 'AUCTION'})`);
      if (payload.message) console.log(`  ${payload.message}`);
    } else {
      console.log(`\n[LIVE EVENT: ${ev} | Room #${payload.roomId}] ${payload.message || ''}`);
      if (d.item?.currentPrice) {
        console.log(`  Gia hien tai: ${formatMoney(d.item.currentPrice)} | Lot: ${d.item.title}`);
      }
    }
    if (!pendingPromptMode) rl.prompt(true);
    return;
  }

  if (opcode === OPCODES.RESPONSE_ERR) {
    if (payload.reqOpcode === OPCODES.AUTH_LOGIN) {
      // Server resets session state on every AUTH_LOGIN attempt
      currentUser = null;
      currentUserRole = null;
      currentRoomId = null;
      currentRoomCode = null;
      currentActiveItem = null;
      updatePrompt();
    }
    console.log(`[ERR ${payload.code || ''}] ${payload.message}`);
    if (!pendingPromptMode) rl.prompt(true);
    return;
  }

  // RESPONSE_OK
  if (payload.reqOpcode === OPCODES.PING && pingSentAt > 0) {
    const rtt = (Number(process.hrtime.bigint() - pingSentAt) / 1e6).toFixed(2);
    pingSentAt = 0;
    console.log(`[PONG] RTT=${rtt}ms | ServerFD=${payload.data?.fd} | ServerTime=${payload.data?.serverTime}`);
  } else if (payload.reqOpcode === OPCODES.AUTH_LOGIN || payload.reqOpcode === OPCODES.AUTH_REGISTER) {
    currentUser = payload.data?.user || null;
    currentUserRole = currentUser?.role || null;
    currentRoomId = null;
    currentRoomCode = null;
    currentActiveItem = null;
    updatePrompt();
    console.log(`[OK ${OPCODE_NAMES[payload.reqOpcode]}] ${payload.message}`);
    if (currentUser) {
      console.log(`  Email: ${currentUser.email} | Vai tro: ${currentUser.role} | So du: ${formatMoney(currentUser.balance)}`);
    }
    if (currentUserRole === 'ADMIN') {
      console.log('[RBAC] Quyen ADMIN da duoc kich hoat — go "help" de xem nhom lenh Quan tri.');
    }
  } else if (payload.reqOpcode === OPCODES.AUTH_LOGOUT) {
    currentUser = null;
    currentUserRole = null;
    currentRoomId = null;
    currentRoomCode = null;
    currentActiveItem = null;
    updatePrompt();
    console.log(`[OK AUTH_LOGOUT] ${payload.message}`);
  } else if (payload.reqOpcode === OPCODES.USER_PROFILE && payload.data?.user) {
    const u = payload.data.user;
    currentUser = u;
    currentUserRole = u.role;
    updatePrompt();
    console.log(`\n=== HO SO TAI KHOAN ===`);
    console.log(`  Ho ten   : ${u.fullName}`);
    console.log(`  Email    : ${u.email}`);
    console.log(`  Vai tro  : ${u.role}`);
    console.log(`  So du vi : ${formatMoney(u.balance)}`);
    console.log(`  Phong HT : ${payload.data.roomId ? `#${payload.data.roomId}` : 'Chua tham gia phong nao'}`);
    const won = payload.data.wonItems || [];
    if (won.length > 0) {
      console.log(`  Vat pham da thang (${won.length} gan nhat):`);
      won.forEach((w) => {
        console.log(`    - ${w.title} | ${formatMoney(w.soldPrice)} (${w.soldType}) | Phong [${w.room?.code}] | ${formatReadableTime(w.soldAt)}`);
      });
    } else {
      console.log('  Vat pham da thang: Chua co');
    }
    console.log('');
  } else if (payload.reqOpcode === OPCODES.LEAVE_ROOM) {
    currentRoomId = null;
    currentRoomCode = null;
    currentActiveItem = null;
    updatePrompt();
    console.log(`[OK LEAVE_ROOM] ${payload.message}`);
  } else if (payload.reqOpcode === OPCODES.LIST_ROOMS && Array.isArray(payload.data)) {
    console.log(`\n=== ${payload.message.toUpperCase()} ===`);
    payload.data.forEach((r) => {
      const active = r.activeItem
        ? `${r.activeItem.title} (${formatMoney(r.activeItem.currentPrice)})`
        : 'Chua co lo nao dang mo dau gia';
      console.log(`\n  [Room ID: ${r.id} | Ma phong: ${r.code}] | Trang thai: ${r.status}`);
      console.log(`    Ten phong : ${r.title}`);
      console.log(`    Dang dau  : ${active}`);
      console.log(`    Hang doi  : ${r.waitingCount} lo cho | Hien dien: ${r.participants} nguoi`);
    });
    console.log('\n  [Goi y] Vao phong bang ID hoac Ma phong: join <RoomID|MaPhong>\n');
  } else if (payload.reqOpcode === OPCODES.ADMIN_CMD && payload.data?.tcp) {
    const { tcp, workers } = payload.data;
    console.log('\n=== LTM NETWORK & WORKER TELEMETRY ===');
    console.log(`  Main PID: ${workers.mainPid} (${workers.platform}, ${workers.nodeVersion})`);
    console.log(`  Fork Log Worker PID: ${workers.forkWorker?.pid} (${workers.forkWorker?.status}) | Written: ${workers.forkWorker?.writtenCount} lines (${workers.forkWorker?.bytesWritten} B)`);
    console.log(`  Worker Thread TID: ${workers.threadWorker?.threadId} (${workers.threadWorker?.status}) | HMAC Signed: ${workers.threadWorker?.signedCount} | Avg Latency: ${workers.threadWorker?.avgLatencyMs}ms (p95: ${workers.threadWorker?.p95LatencyMs}ms)`);
    console.log(`  TCP Binary Gateway :${tcp.port} | Connected: ${tcp.connectedCount} | Frames In/Out: ${tcp.totalFramesIn}/${tcp.totalFramesOut} | Bytes In/Out: ${tcp.totalBytesIn}/${tcp.totalBytesOut}`);
    tcp.clients.forEach((c) => {
      console.log(`    - FD:${c.fd} ${c.remoteAddr} [${c.state}] user=${c.userEmail || 'guest'} room=${c.roomId || '-'} frames=${c.framesIn}/${c.framesOut}`);
    });
  } else if (payload.reqOpcode === OPCODES.ADMIN_CMD && Array.isArray(payload.data)) {
    console.log(`\n--- ${payload.message} ---`);
    payload.data.forEach(printLogRow);
  } else {
    console.log(`[OK ${OPCODE_NAMES[payload.reqOpcode] || ''}] ${payload.message}`);
    if (payload.data?.room) {
      if (payload.reqOpcode === OPCODES.JOIN_ROOM || payload.reqOpcode === OPCODES.START_ROOM) {
        currentRoomId = payload.data.room.id;
        currentRoomCode = payload.data.room.code;
        updatePrompt();
      }
      if (payload.data.room.items) {
        printRoomDetail(payload.data);
      }
    }
  }

  if (!pendingPromptMode) rl.prompt(true);
}

function connectSocket({ isReconnect = false } = {}) {
  recvBuf = Buffer.alloc(0);
  socket = net.createConnection({ host: HOST, port: PORT }, () => {
    socket.setNoDelay(true);
    reconnectAttempts = 0;
    startHeartbeat();
    if (isReconnect) {
      console.log(`\n[TCP] Da ket noi lai toi ${HOST}:${PORT}. Hay dang nhap lai (login).`);
      currentUser = null;
      currentUserRole = null;
      currentRoomId = null;
      currentRoomCode = null;
      currentActiveItem = null;
      updatePrompt();
      rl.prompt();
    } else {
      console.log('==================================================================');
      console.log(` RoyalAuction Interactive Console CLI -> TCP Binary ${HOST}:${PORT}`);
      console.log(' Protocol: RA Magic (0x5241) | Opcode 1B | Len 2B BE | JSON Payload');
      console.log('==================================================================');
      printHelp();
      console.log(IS_ADMIN_PRESET
        ? '[Hint] Go: login admin   (hoac login <email> de nhap mat khau an)'
        : '[Hint] Go: login <email>   (hoac register de tao tai khoan moi)');
      rl.prompt();
    }
  });

  socket.on('data', (chunk) => {
    recvBuf = Buffer.concat([recvBuf, chunk]);
    while (recvBuf.length >= HEADER_SIZE) {
      if (recvBuf[0] !== MAGIC_0 || recvBuf[1] !== MAGIC_1) {
        console.error('[ERR] Invalid magic bytes');
        socket.destroy();
        return;
      }
      const op = recvBuf[2];
      const len = recvBuf.readUInt16BE(3);
      if (recvBuf.length < HEADER_SIZE + len) break;
      const raw = recvBuf.subarray(HEADER_SIZE, HEADER_SIZE + len).toString('utf8');
      recvBuf = recvBuf.subarray(HEADER_SIZE + len);
      let parsed = {};
      try {
        parsed = raw ? JSON.parse(raw) : {};
      } catch {
        parsed = { message: raw };
      }
      handleServerFrame(op, parsed);
    }
  });

  socket.on('close', () => {
    stopHeartbeat();
    if (userRequestedQuit) {
      console.log('\n[TCP] Da ngat ket noi. Tam biet!');
      process.exit(0);
    }
    if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
      reconnectAttempts += 1;
      const delayMs = Math.min(10000, reconnectAttempts * 2000);
      console.log(`\n[TCP] Mat ket noi. Thu ket noi lai (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}) sau ${delayMs / 1000}s...`);
      reconnectTimer = setTimeout(() => connectSocket({ isReconnect: true }), delayMs);
    } else {
      console.log('\n[TCP] Khong the ket noi lai toi server. Thoat.');
      process.exit(1);
    }
  });

  socket.on('error', (err) => {
    if (!isReconnect && reconnectAttempts === 0) {
      console.error(`\n[TCP ERROR] Khong ket noi duoc toi ${HOST}:${PORT}: ${err.message}`);
    }
  });
}

function printHelp() {
  console.log('\nLenh ho tro:');
  console.log('  register                           Dang ky tai khoan moi (mat khau an)');
  console.log('  login <email>                      Dang nhap (nhap mat khau an)');
  console.log('  logout                             Dang xuat phien hien tai');
  console.log('  whoami / balance                   Xem ho so, so du vi & vat pham da thang');
  console.log('  topup                              Nap tien vao vi (the ngan hang + SDT + PIN 6 so)');
  console.log('  rooms                              Xem danh sach phong dau gia');
  console.log('  createroom <ten>|[ma]|[mo ta]      Tao phong dau gia moi');
  console.log('  startroom [RoomID|MaPhong]         Mo phien LIVE (chu phong / ADMIN)');
  console.log('  join <RoomID|MaPhong>              Vao phong dau gia');
  console.log('  leave                              Roi phong hien tai');
  console.log('  status [RoomID|MaPhong]            Xem vat pham, nguoi dan dau, FIFO & countdown');
  console.log('  bid <amount>                       Dat gia (+ >= 10.000 d, co xac nhan)');
  console.log('  buynow                             Chot gia mua ngay (co xac nhan)');
  console.log('  sell <ten>|<giaKhoiDiem>|[chot]    Dang vat pham vao hang doi FIFO');
  console.log('  ping                               Do RTT toi TCP Binary Server');
  console.log('  resolve <domain|ip>                Phan giai DNS thuan/nguoc');
  if (currentUserRole === 'ADMIN') {
    console.log('  --- Lenh Admin ---');
    console.log('  metrics                            Xem TCP FDs, Fork PID, Thread TID, ARQ');
    console.log('  logs [limit]                       Xem chi tiet log gan nhat');
    console.log('  stream                             Bat nhan log thoi gian thuc');
    console.log('  hammer [RoomID|MaPhong]            Admin go bua cuong buc');
    console.log('  skip [RoomID|MaPhong]              Admin bo qua lo hien tai');
    console.log('  demo <on|off>                      Bat/tat Demo Fast-Forward');
    console.log('  sim start <RoomID|Ma> [n] [fast]   Kich hoat N bot ao qua TCP');
    console.log('  sim stop [RoomID|Ma]               Dung Bot Swarm');
  }
  console.log('  quit                               Thoat console\n');
}

rl.on('line', async (line) => {
  if (pendingPromptMode) {
    const { resolve } = pendingPromptMode;
    pendingPromptMode = null;
    maskInput = false;
    updatePrompt();
    resolve(line);
    return;
  }

  const trimmed = line.trim();
  if (!trimmed) {
    rl.prompt();
    return;
  }
  const [rawCmd, ...restParts] = trimmed.split(/\s+/);
  const cmd = rawCmd.toLowerCase();
  const rest = trimmed.slice(rawCmd.length).trim();

  if (cmd === 'help') printHelp();
  else if (cmd === 'quit' || cmd === 'exit') {
    userRequestedQuit = true;
    stopHeartbeat();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (socket && !socket.destroyed) socket.end();
    else process.exit(0);
    return;
  } else if (cmd === 'ping') {
    pingSentAt = process.hrtime.bigint();
    sendCmd(OPCODES.PING, { ts: Date.now() });
  } else if (cmd === 'resolve') {
    try {
      const target = restParts[0];
      if (!target) console.log('Cu phap: resolve <domain|ip>');
      else if (/^\d+\.\d+\.\d+\.\d+$/.test(target)) {
        const names = await dns.reverse(target);
        console.log(`Reverse DNS [${target}] => ${names.join(', ')}`);
      } else {
        const addrs = await dns.resolve4(target);
        console.log(`Forward DNS [${target}] => ${addrs.join(', ')}`);
      }
    } catch (e) {
      console.log(`DNS error: ${e.message}`);
    }
  } else if (cmd === 'qadmin') {
    console.log('[SECURITY] Lenh qadmin da bi vo hieu hoa. Hay dung: login <email>');
  } else if (cmd === 'register') {
    const email = (restParts[0] || (await askQuestion('Email: '))).trim();
    const fullName = (await askQuestion('Ho ten: ')).trim();
    const password = (await askQuestion('Mat khau (>= 6 ky tu): ', { hidden: true })).trim();
    if (!email || !fullName || password.length < 6) {
      console.log('[ERR] Thong tin dang ky khong hop le (can email, ho ten, mat khau >= 6 ky tu).');
    } else {
      sendCmd(OPCODES.AUTH_REGISTER, { email, fullName, password });
    }
  } else if (cmd === 'login') {
    const email = restParts[0] || (await askQuestion('Email: ')).trim();
    if (!email) {
      console.log('Cu phap: login <email>');
    } else {
      let password = restParts[1];
      if (!password) {
        password = await askQuestion('Mat khau: ', { hidden: true });
      }
      if (!password) console.log('[ERR] Mat khau khong duoc de trong.');
      else sendCmd(OPCODES.AUTH_LOGIN, { email, password });
    }
  } else if (cmd === 'logout') {
    sendCmd(OPCODES.AUTH_LOGOUT, {});
  } else if (cmd === 'whoami' || cmd === 'balance' || cmd === 'profile') {
    sendCmd(OPCODES.USER_PROFILE, {});
  } else if (cmd === 'topup') {
    if (!currentUser) {
      console.log('[LOI] Ban can dang nhap truoc khi nap tien (go: login <email> hoac register).');
    } else {
      const cardNumber = (await askQuestion('So the ngan hang (>= 8 so): ')).trim();
      const phone = (await askQuestion('So dien thoai: ')).trim();
      const pin = (await askQuestion('Ma PIN (6 chu so): ', { hidden: true })).trim();
      const amtRaw = (await askQuestion('So tien muon nap (VND, vd: 500000000): ')).trim();
      const amount = parseMoneyInput(amtRaw);
      if (!cardNumber || !phone || !/^\d{6}$/.test(pin) || !Number.isFinite(amount) || amount <= 0) {
        console.log('[LOI] Thong tin nap tien khong hop le (PIN phai du 6 chu so, so tien > 0).');
      } else {
        sendCmd(OPCODES.TOPUP, { cardNumber, phone, pin, amount });
      }
    }
  } else if (cmd === 'rooms') {
    sendCmd(OPCODES.LIST_ROOMS, {});
  } else if (cmd === 'createroom') {
    const [title, code, description] = rest.split('|').map((s) => (s || '').trim());
    if (!title) {
      console.log('Cu phap: createroom <TenPhong>|[MaPhong]|[MoTa]');
    } else {
      sendCmd(OPCODES.CREATE_ROOM, { title, code: code || undefined, description: description || undefined });
    }
  } else if (cmd === 'startroom') {
    const roomRef = restParts[0] || currentRoomId;
    if (!roomRef) {
      console.log('Cu phap: startroom <RoomID|MaPhong>');
    } else {
      sendCmd(OPCODES.START_ROOM, { roomId: roomRef, roomCode: roomRef });
    }
  } else if (cmd === 'join') {
    const roomRef = restParts[0];
    if (!roomRef) {
      console.log('Cu phap: join <RoomID|MaPhong> (vd: join 40 hoac join SERKO-LUX-01)');
    } else {
      sendCmd(OPCODES.JOIN_ROOM, { roomId: roomRef, roomCode: roomRef });
    }
  } else if (cmd === 'leave') {
    sendCmd(OPCODES.LEAVE_ROOM, {});
  } else if (cmd === 'status') {
    const roomRef = restParts[0] || currentRoomId;
    if (!roomRef) console.log('Cu phap: status <RoomID|MaPhong> (hoac join phong truoc).');
    else sendCmd(OPCODES.ROOM_STATUS, { roomId: roomRef, roomCode: roomRef });
  } else if (cmd === 'bid') {
    if (!currentRoomId) {
      console.log('[ERR] Ban chua vao phong nao. Hay dung: rooms -> join <RoomID|MaPhong>.');
    } else {
      const amount = parseMoneyInput(restParts[0]);
      if (!Number.isFinite(amount) || amount <= 0) {
        console.log('Cu phap: bid <so_tien_hop_le> (vd: bid 186000000)');
      } else {
        const minHint = currentActiveItem
          ? ` (gia HT: ${formatMoney(currentActiveItem.currentPrice)}, toi thieu: ${formatMoney(currentActiveItem.currentPrice + (currentActiveItem.minIncrement || 10000))})`
          : '';
        const ans = (await askQuestion(`Xac nhan dat gia ${formatMoney(amount)}${minHint}? [y/N]: `)).trim().toLowerCase();
        if (ans === 'y' || ans === 'yes') {
          sendCmd(OPCODES.PLACE_BID, { roomId: currentRoomId, roomCode: currentRoomCode, amount });
        } else {
          console.log('[HUY] Da huy lenh dat gia.');
        }
      }
    }
  } else if (cmd === 'buynow') {
    if (!currentRoomId) {
      console.log('[ERR] Ban chua vao phong nao. Hay dung: join <RoomID|MaPhong> truoc.');
    } else {
      const priceHint = currentActiveItem?.buyNowPrice ? ` (${formatMoney(currentActiveItem.buyNowPrice)})` : '';
      const ans = (await askQuestion(`Xac nhan MUA NGAY${priceHint}? [y/N]: `)).trim().toLowerCase();
      if (ans === 'y' || ans === 'yes') {
        sendCmd(OPCODES.BUY_NOW, { roomId: currentRoomId, roomCode: currentRoomCode });
      } else {
        console.log('[HUY] Da huy lenh mua ngay.');
      }
    }
  } else if (cmd === 'sell') {
    if (!currentRoomId) {
      console.log('[ERR] Ban chua vao phong nao. Hay dung: join <RoomID|MaPhong> truoc khi dang ban.');
    } else {
      const [title, startRaw, buyRaw] = rest.split('|').map((s) => (s || '').trim());
      const startingPrice = parseMoneyInput(startRaw);
      const buyNowPrice = buyRaw ? parseMoneyInput(buyRaw) : null;
      if (!title || !Number.isFinite(startingPrice) || startingPrice <= 0) {
        console.log('Cu phap: sell <TenVatPham>|<GiaKhoiDiem>|[GiaChot]');
      } else if (buyRaw && (!Number.isFinite(buyNowPrice) || buyNowPrice <= startingPrice)) {
        console.log('[ERR] Gia chot (buy now) phai la so hop le va lon hon gia khoi diem.');
      } else {
        sendCmd(OPCODES.SELL_ITEM, {
          roomId: currentRoomId,
          roomCode: currentRoomCode,
          title,
          startingPrice,
          buyNowPrice,
        });
      }
    }
  } else if (['metrics', 'logs', 'stream', 'hammer', 'skip', 'demo', 'sim'].includes(cmd)) {
    if (currentUserRole !== 'ADMIN') {
      console.log('[RBAC] Lenh quan tri chi kha dung sau khi dang nhap tai khoan ADMIN.');
    } else if (cmd === 'metrics') {
      sendCmd(OPCODES.ADMIN_CMD, { action: 'METRICS' });
    } else if (cmd === 'logs') {
      const lim = parseInt(restParts[0], 10);
      sendCmd(OPCODES.ADMIN_CMD, { action: 'LOGS', limit: Number.isFinite(lim) && lim > 0 ? lim : 20 });
    } else if (cmd === 'stream') {
      sendCmd(OPCODES.ADMIN_CMD, { action: 'SUBSCRIBE_LOGS' });
    } else if (cmd === 'hammer') {
      const roomRef = restParts[0] || currentRoomId;
      sendCmd(OPCODES.ADMIN_CMD, { action: 'FORCE_HAMMER', roomId: roomRef, roomCode: roomRef });
    } else if (cmd === 'skip') {
      const roomRef = restParts[0] || currentRoomId;
      sendCmd(OPCODES.ADMIN_CMD, { action: 'SKIP_ITEM', roomId: roomRef, roomCode: roomRef });
    } else if (cmd === 'demo') {
      const mode = (restParts[0] || '').toLowerCase();
      if (mode !== 'on' && mode !== 'off') console.log('Cu phap: demo <on|off>');
      else sendCmd(OPCODES.ADMIN_CMD, { action: 'DEMO_MODE', enabled: mode === 'on' });
    } else if (cmd === 'sim') {
      const sub = (restParts[0] || '').toLowerCase();
      if (sub === 'start') {
        const roomRef = restParts[1] || currentRoomId;
        const botCount = Number(restParts[2] || 5);
        const intensity = (restParts[3] || '').toLowerCase() === 'fast' ? 'FAST' : 'NORMAL';
        sendCmd(OPCODES.ADMIN_CMD, { action: 'SIM_START', roomId: roomRef, roomCode: roomRef, botCount, intensity });
      } else if (sub === 'stop') {
        const roomRef = restParts[1] || currentRoomId;
        sendCmd(OPCODES.ADMIN_CMD, { action: 'SIM_STOP', roomId: roomRef, roomCode: roomRef });
      } else {
        console.log('Cu phap: sim start <RoomID|MaPhong> [soBot] [fast]  hoac  sim stop [RoomID|Ma]');
      }
    }
  } else if (cmd === 'joins') {
    console.log(`Ban muon go "join ${rest || '<RoomID|MaPhong>'}" phai khong? Hay dung lenh: join ${rest || '40'}`);
  } else {
    console.log(`Lenh khong ton tai: "${cmd}". Go "help" de xem danh sach lenh hop le.`);
  }
  rl.prompt();
});

connectSocket();
