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

let currentRoomId = null;
let currentRoomCode = null;
let currentUserRole = null;
let recvBuf = Buffer.alloc(0);
let pingSentAt = 0;

function updatePrompt() {
  if (currentRoomId) {
    const label = currentRoomCode ? `#${currentRoomId}·${currentRoomCode}` : `#${currentRoomId}`;
    rl.setPrompt(`ra-cli [${label}]> `);
  } else {
    rl.setPrompt('ra-cli> ');
  }
}

const socket = net.createConnection({ host: HOST, port: PORT }, () => {
  socket.setNoDelay(true);
  console.log('==================================================================');
  console.log(` RoyalAuction Interactive Console CLI -> TCP Binary ${HOST}:${PORT}`);
  console.log(` Protocol: RA Magic (0x5241) | Opcode 1B | Len 2B BE | JSON Payload`);
  console.log('==================================================================');
  printHelp();
  if (IS_ADMIN_PRESET) {
    console.log('[Hint] Dang nhap Admin nhanh: login admin admin123');
  } else {
    console.log('[Hint] Dang nhap nhanh: login bidder1@royalauction.vn Member@123456');
  }
  rl.prompt();
});

function sendCmd(opcode, payload = {}) {
  socket.write(encodeFrame(opcode, payload));
}

function formatMoney(v) {
  return typeof v === 'number' ? `${v.toLocaleString('vi-VN')} d` : 'N/A';
}

function formatReadableTime(iso) {
  if (!iso) return '--:--:--';
  const d = new Date(iso);
  return d.toLocaleString('vi-VN', { hour12: false });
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
  if (readableDetails) {
    console.log(`    Chi tiet  : ${readableDetails}`);
  }
  if (l.workerInfo) {
    console.log(`    He thong  : ${l.workerInfo}${lat}`);
  }
}

function handleServerFrame(opcode, payload) {
  process.stdout.write('\r\x1b[K');

  if (opcode === OPCODES.EVENT_PUSH) {
    if (payload.event === 'admin:new_log' && payload.data) {
      console.log('\n[LIVE ADMIN LOG]');
      printLogRow(payload.data);
    } else {
      console.log(`\n[LIVE EVENT: ${payload.event} | Room #${payload.roomId}] ${payload.message || ''}`);
      if (payload.data?.item?.currentPrice) {
        console.log(`  Gia hien tai: ${formatMoney(payload.data.item.currentPrice)} | Lot: ${payload.data.item.title}`);
      }
    }
    rl.prompt(true);
    return;
  }

  if (opcode === OPCODES.RESPONSE_ERR) {
    console.log(`[ERR ${payload.code || ''}] ${payload.message}`);
    rl.prompt(true);
    return;
  }

  // RESPONSE_OK
  if (payload.reqOpcode === OPCODES.PING && pingSentAt > 0) {
    const rtt = (Number(process.hrtime.bigint() - pingSentAt) / 1e6).toFixed(2);
    pingSentAt = 0;
    console.log(`[PONG] RTT=${rtt}ms | ServerFD=${payload.data?.fd} | ServerTime=${payload.data?.serverTime}`);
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
    console.log('\n  [Goi y] Vao phong bang ID hoac Ma phong: join 40  hoac  join SERKO-LUX-01\n');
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
    if (payload.reqOpcode === OPCODES.AUTH_LOGIN && payload.data?.user?.role) {
      currentUserRole = payload.data.user.role;
      if (currentUserRole === 'ADMIN') {
        console.log('[RBAC] Quyen ADMIN da duoc kich hoat — go "help" de xem nhom lenh Quan tri.');
      }
    }
    console.log(`[OK ${OPCODE_NAMES[payload.reqOpcode] || ''}] ${payload.message}`);
    if (payload.data?.room) {
      currentRoomId = payload.data.room.id;
      currentRoomCode = payload.data.room.code;
      updatePrompt();
      const active = payload.data.room.items?.find((i) => i.status === 'BIDDING');
      console.log(`  Phong     : Room ID #${payload.data.room.id} (Ma: ${payload.data.room.code}) | ${payload.data.room.title} [${payload.data.room.status}]`);
      console.log(`  Thanh vien: ${payload.data.members?.length || 0} nguoi dang co mat`);
      if (active) {
        console.log(`  Dang dau  : ${active.title}`);
        console.log(`  Gia HT    : ${formatMoney(active.currentPrice)}${active.buyNowPrice ? ` | Gia chot: ${formatMoney(active.buyNowPrice)}` : ''}`);
      } else {
        console.log('  Dang dau  : Chua co vat pham nao dang BIDDING');
      }
    }
  }
  rl.prompt(true);
}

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
  console.log('\n[TCP] Ngat ket noi.');
  process.exit(0);
});

socket.on('error', (err) => {
  console.error(`\n[TCP ERROR] Khong ket noi duoc toi ${HOST}:${PORT}: ${err.message}`);
  process.exit(1);
});

function printHelp() {
  console.log('\nLenh ho tro:');
  console.log('  login <email> <password>         Dang nhap TCP session');
  console.log('  rooms                            Xem danh sach phong (hien ro Room ID & Ma phong)');
  console.log('  join <RoomID|MaPhong>            Vao phong (vd: join 40 hoac join SERKO-LUX-01)');
  console.log('  leave                            Roi phong hien tai');
  console.log('  status [RoomID|MaPhong]          Xem chi tiet vat pham dang dau trong phong');
  console.log('  bid <amount>                     Dat gia (+ >= 10.000 d)');
  console.log('  buynow                           Chot gia mua ngay');
  console.log('  sell <ten>|<giaKhoiDiem>|[chot]  Dang vat pham vao hang doi FIFO');
  console.log('  ping                             Do RTT toi TCP Binary Server');
  console.log('  resolve <domain|ip>              Phan giai DNS thuan/nguoc');
  if (currentUserRole === 'ADMIN') {
    console.log('  --- Lenh Admin ---');
    console.log('  metrics                          Xem TCP FDs, Fork PID, Thread TID, ARQ');
    console.log('  logs [limit]                     Xem chi tiet log gan nhat (de doc)');
    console.log('  stream                           Bat nhan log thoi gian thuc');
    console.log('  hammer [RoomID|MaPhong]          Admin go bua cuong buc');
    console.log('  skip [RoomID|MaPhong]            Admin bo qua lo hien tai');
    console.log('  demo <on|off>                    Bat/tat Demo Fast-Forward');
    console.log('  sim start <RoomID|Ma> [n] [fast] Kich hoat N nha suu tam ao (TCP thật)');
    console.log('  sim stop [RoomID|Ma]             Dung mo phong Bot Swarm');
  }
  console.log('  quit                             Thoat console\n');
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'ra-cli> ' });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) {
    rl.prompt();
    return;
  }
  const [rawCmd, ...restParts] = trimmed.split(/\s+/);
  const cmd = rawCmd.toLowerCase();
  const rest = trimmed.slice(rawCmd.length).trim();

  if (cmd === 'help') printHelp();
  else if (cmd === 'quit' || cmd === 'exit') socket.end();
  else if (cmd === 'ping') {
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
    sendCmd(OPCODES.AUTH_LOGIN, { email: 'admin', password: 'admin123' });
  } else if (cmd === 'login') {
    const [email, password] = restParts;
    if (!email || !password) console.log('Cu phap: login <email> <password>');
    else sendCmd(OPCODES.AUTH_LOGIN, { email, password });
  } else if (cmd === 'rooms') sendCmd(OPCODES.LIST_ROOMS, {});
  else if (cmd === 'join') {
    const roomRef = restParts[0];
    if (!roomRef) {
      console.log('Cu phap: join <RoomID hoac MaPhong> (vd: join 40 hoac join SERKO-LUX-01)');
    } else {
      sendCmd(OPCODES.JOIN_ROOM, { roomId: roomRef, roomCode: roomRef });
    }
  } else if (cmd === 'leave') {
    currentRoomId = null;
    currentRoomCode = null;
    updatePrompt();
    sendCmd(OPCODES.LEAVE_ROOM, {});
  } else if (cmd === 'status') {
    const roomRef = restParts[0] || currentRoomId;
    sendCmd(OPCODES.ROOM_STATUS, { roomId: roomRef, roomCode: roomRef });
  } else if (cmd === 'bid') {
    sendCmd(OPCODES.PLACE_BID, { roomId: currentRoomId, roomCode: currentRoomCode, amount: Number(restParts[0]) });
  } else if (cmd === 'buynow') {
    sendCmd(OPCODES.BUY_NOW, { roomId: currentRoomId, roomCode: currentRoomCode });
  } else if (cmd === 'sell') {
    const [title, startingPrice, buyNowPrice] = rest.split('|').map((s) => s.trim());
    sendCmd(OPCODES.SELL_ITEM, {
      roomId: currentRoomId,
      roomCode: currentRoomCode,
      title,
      startingPrice: Number(startingPrice),
      buyNowPrice: buyNowPrice ? Number(buyNowPrice) : null,
    });
  } else if (['metrics', 'logs', 'stream', 'hammer', 'skip', 'demo', 'sim'].includes(cmd)) {
    if (currentUserRole !== 'ADMIN') {
      console.log('[RBAC] Lenh quan tri chi kha dung sau khi dang nhap tai khoan ADMIN.');
    } else if (cmd === 'metrics') {
      sendCmd(OPCODES.ADMIN_CMD, { action: 'METRICS' });
    } else if (cmd === 'logs') {
      sendCmd(OPCODES.ADMIN_CMD, { action: 'LOGS', limit: Number(restParts[0] || 20) });
    } else if (cmd === 'stream') {
      sendCmd(OPCODES.ADMIN_CMD, { action: 'SUBSCRIBE_LOGS' });
    } else if (cmd === 'hammer') {
      const roomRef = restParts[0] || currentRoomId;
      sendCmd(OPCODES.ADMIN_CMD, { action: 'FORCE_HAMMER', roomId: roomRef, roomCode: roomRef });
    } else if (cmd === 'skip') {
      const roomRef = restParts[0] || currentRoomId;
      sendCmd(OPCODES.ADMIN_CMD, { action: 'SKIP_ITEM', roomId: roomRef, roomCode: roomRef });
    } else if (cmd === 'demo') {
      sendCmd(OPCODES.ADMIN_CMD, { action: 'DEMO_MODE', enabled: restParts[0] === 'on' });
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
