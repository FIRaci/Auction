/**
 * Child Process Fork Worker (IPC + Buffered File I/O + Log Rotation)
 * Runs in an isolated OS process spawned by child_process.fork()
 * to handle asynchronous disk logging without blocking the Auction Event Loop.
 */
const fs = require('fs');
const path = require('path');

const LOG_DIR = process.env.LOG_DIR || path.resolve(__dirname, '../../logs');
const AUDIT_LOG_PATH = path.join(LOG_DIR, 'auction-audit.log');
const TELEMETRY_LOG_PATH = path.join(LOG_DIR, 'network-telemetry.log');
const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MB per rotating log segment

fs.mkdirSync(LOG_DIR, { recursive: true });

let auditStream = fs.createWriteStream(AUDIT_LOG_PATH, { flags: 'a' });
let telemetryStream = fs.createWriteStream(TELEMETRY_LOG_PATH, { flags: 'a' });

const stats = {
  pid: process.pid,
  ppid: process.ppid,
  startedAt: new Date().toISOString(),
  writtenCount: 0,
  bytesWritten: 0,
  rotations: 0,
  lastWriteAt: null,
};

function rotateIfNeeded(filePath, currentStream, reopenFn) {
  try {
    if (!fs.existsSync(filePath)) return currentStream;
    const { size } = fs.statSync(filePath);
    if (size < MAX_FILE_BYTES) return currentStream;

    currentStream.end();
    const archivePath = `${filePath}.1`;
    if (fs.existsSync(archivePath)) {
      fs.unlinkSync(archivePath);
    }
    fs.renameSync(filePath, archivePath);
    stats.rotations += 1;
    return reopenFn(filePath);
  } catch (err) {
    process.stderr.write(`[ForkLogWorker PID:${process.pid}] Rotate error: ${err.message}\n`);
    return currentStream;
  }
}

function summarizeDetails(raw) {
  if (!raw) return '';
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const parts = [];
    if (obj.previousPrice !== undefined && obj.newPrice !== undefined) {
      parts.push(`Gia: ${Number(obj.previousPrice).toLocaleString('vi-VN')} -> ${Number(obj.newPrice).toLocaleString('vi-VN')} VND`);
    }
    if (obj.soldPrice !== undefined) {
      parts.push(`Gia chot: ${Number(obj.soldPrice).toLocaleString('vi-VN')} VND`);
    }
    if (obj.reasonCode) parts.push(`Ma ly do: ${obj.reasonCode}`);
    if (obj.switchedFrom) parts.push(`Tu phong #${obj.switchedFrom}`);
    if (parts.length > 0) return ` | Chi tiet: ${parts.join(', ')}`;
    return ` | Chi tiet: ${typeof raw === 'string' ? raw : JSON.stringify(raw)}`;
  } catch {
    return ` | Chi tiet: ${raw}`;
  }
}

function formatReadableLine(entry) {
  const ts = new Date(entry.createdAt || Date.now()).toLocaleString('sv-SE', { hour12: false });
  const roomCode = entry.room?.code ? ` (${entry.room.code})` : '';
  const roomTag = entry.roomId ? `Phong #${entry.roomId}${roomCode}` : 'Toan cuc (GLOBAL)';
  const itemTag = entry.item?.title ? ` | Lo: "${entry.item.title}"` : entry.itemId ? ` | Lo #${entry.itemId}` : '';
  const actorTag = entry.actorName || entry.actorEmail || (entry.actorId ? `User #${entry.actorId}` : 'He thong');
  const srcTag = entry.sourceAddr ? ` | Nguon: ${entry.sourceAddr}` : '';
  const latTag = typeof entry.latencyMs === 'number' ? ` | Tre: ${entry.latencyMs.toFixed(2)}ms` : '';
  const detailsTag = summarizeDetails(entry.details);
  return `[${ts}] [${entry.severity || 'INFO'}] [${entry.transport || 'SYSTEM'}] [${entry.eventType}] ${roomTag}${itemTag} | Ai: ${actorTag}${srcTag}${latTag} => ${entry.message}${detailsTag}\n`;
}

function handleWrite(entry) {
  const humanLine = formatReadableLine(entry);
  const jsonLine = `${JSON.stringify({ ...entry, loggedByForkPid: process.pid })}\n`;

  auditStream = rotateIfNeeded(AUDIT_LOG_PATH, auditStream, (p) => fs.createWriteStream(p, { flags: 'a' }));
  telemetryStream = rotateIfNeeded(TELEMETRY_LOG_PATH, telemetryStream, (p) => fs.createWriteStream(p, { flags: 'a' }));

  auditStream.write(humanLine);
  telemetryStream.write(jsonLine);

  stats.writtenCount += 1;
  stats.bytesWritten += Buffer.byteLength(humanLine) + Buffer.byteLength(jsonLine);
  stats.lastWriteAt = new Date().toISOString();
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'WRITE_LOG' && msg.entry) {
    handleWrite(msg.entry);
  } else if (msg.type === 'GET_STATS') {
    if (process.send) {
      process.send({
        type: 'STATS_REPLY',
        requestId: msg.requestId,
        stats: {
          ...stats,
          memoryRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
          auditLogPath: AUDIT_LOG_PATH,
          telemetryLogPath: TELEMETRY_LOG_PATH,
        },
      });
    }
  }
});

function shutdown() {
  auditStream.end(() => {
    telemetryStream.end(() => process.exit(0));
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

if (process.send) {
  process.send({ type: 'READY', stats });
}
