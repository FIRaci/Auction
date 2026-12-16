/**
 * Admin Audit Log & Network Telemetry Controller
 * Exposes structured DB logs, filter facets, log export (.log / .json),
 * and live TCP/UDP/Fork/Thread metrics.
 */
const prisma = require('../config/prisma');
const auditLogService = require('../services/auditLogService');
const tcpBinaryServer = require('../network/tcpBinaryServer');
const udpTelemetryServer = require('../network/udpTelemetryServer');
const botSwarmService = require('../services/botSwarmService');

function buildLogWhere(query) {
  const where = {};
  if (query.roomId && query.roomId !== 'ALL') {
    if (query.roomId === 'GLOBAL') {
      where.roomId = null;
    } else {
      const parsed = parseInt(query.roomId, 10);
      if (!Number.isNaN(parsed)) where.roomId = parsed;
    }
  }
  if (query.severity && query.severity !== 'ALL') {
    where.severity = query.severity;
  }
  if (query.transport && query.transport !== 'ALL') {
    where.transport = query.transport;
  }
  if (query.eventType && query.eventType !== 'ALL') {
    where.eventType = query.eventType;
  }
  if (query.search && String(query.search).trim()) {
    const q = String(query.search).trim();
    where.OR = [
      { message: { contains: q } },
      { eventType: { contains: q } },
      { actorEmail: { contains: q } },
      { actorName: { contains: q } },
      { sourceAddr: { contains: q } },
      { details: { contains: q } },
    ];
  }
  return where;
}

async function getAuditLogs(req, res) {
  try {
    const where = buildLogWhere(req.query);
    const rawLimit = parseInt(req.query.limit, 10);
    const rawOffset = parseInt(req.query.offset, 10);
    const limit = Math.min(250, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : 100));
    const offset = Math.max(0, Number.isFinite(rawOffset) ? rawOffset : 0);

    const [logs, total, bySeverity, byTransport, eventTypes] = await Promise.all([
      prisma.auctionEventLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
        include: {
          room: { select: { id: true, code: true, title: true } },
          item: { select: { id: true, title: true } },
        },
      }),
      prisma.auctionEventLog.count({ where }),
      prisma.auctionEventLog.groupBy({ by: ['severity'], _count: { _all: true } }),
      prisma.auctionEventLog.groupBy({ by: ['transport'], _count: { _all: true } }),
      prisma.auctionEventLog.groupBy({ by: ['eventType'], _count: { _all: true } }),
    ]);

    return res.json({
      success: true,
      data: {
        logs,
        total,
        limit,
        offset,
        facets: {
          bySeverity: bySeverity.map((g) => ({ key: g.severity, count: g._count._all })),
          byTransport: byTransport.map((g) => ({ key: g.transport, count: g._count._all })),
          eventTypes: eventTypes.map((g) => ({ key: g.eventType, count: g._count._all })),
        },
      },
    });
  } catch (error) {
    console.error('Lỗi getAuditLogs:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi tải nhật ký hệ thống' });
  }
}

async function exportAuditLogs(req, res) {
  try {
    const format = String(req.query.format || 'txt').toLowerCase();
    const where = buildLogWhere(req.query);
    const logs = await prisma.auctionEventLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 1000,
      include: {
        room: { select: { code: true } },
        item: { select: { title: true } },
      },
    });

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="royalauction-audit-${Date.now()}.json"`);
      return res.send(JSON.stringify({ exportedAt: new Date().toISOString(), count: logs.length, logs }, null, 2));
    }

    const text = logs
      .map((l) => {
        const ts = new Date(l.createdAt).toISOString();
        const room = l.room?.code || (l.roomId ? `ROOM#${l.roomId}` : 'GLOBAL');
        const actor = l.actorEmail || l.actorName || 'SYSTEM';
        const src = l.sourceAddr ? ` src=${l.sourceAddr}` : '';
        const worker = l.workerInfo ? ` worker="${l.workerInfo}"` : '';
        const lat = typeof l.latencyMs === 'number' ? ` latency=${l.latencyMs.toFixed(2)}ms` : '';
        const det = l.details ? ` | details=${l.details}` : '';
        return `[${ts}] [${l.severity}] [${l.transport}] [${l.eventType}] ${room} actor=${actor}${src}${worker}${lat} :: ${l.message}${det}`;
      })
      .join('\n');

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="royalauction-audit-${Date.now()}.log"`);
    return res.send(text);
  } catch (error) {
    console.error('Lỗi exportAuditLogs:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi xuất file nhật ký' });
  }
}

async function getNetworkMetrics(req, res) {
  try {
    const workers = await auditLogService.getWorkerMetrics();
    const tcp = tcpBinaryServer.getMetrics();
    const udp = udpTelemetryServer.getMetrics();
    const socketIoStats = auditLogService.io
      ? {
          connectedClients: auditLogService.io.engine?.clientsCount || 0,
          adminMonitors: auditLogService.io.sockets?.adapter?.rooms?.get('admin_monitors')?.size || 0,
        }
      : { connectedClients: 0, adminMonitors: 0 };

    return res.json({
      success: true,
      data: {
        timestamp: new Date().toISOString(),
        tcpGateway: tcp,
        udpArqEngine: udp,
        workers,
        socketIo: socketIoStats,
        swarm: botSwarmService.getStatus(),
      },
    });
  } catch (error) {
    console.error('Lỗi getNetworkMetrics:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi lấy telemetry mạng' });
  }
}

async function getSwarmStatus(req, res) {
  return res.json({ success: true, data: botSwarmService.getStatus() });
}

async function startSwarm(req, res) {
  try {
    const { roomId, botCount, intensity, tcpPort } = req.body;
    const status = await botSwarmService.startSwarm({
      roomId,
      botCount,
      intensity,
      tcpPort,
      actor: req.user,
    });
    return res.json({
      success: true,
      message: 'Đã kích hoạt cụm Nhà sưu tầm ảo qua TCP Binary thật.',
      data: status,
    });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

async function stopSwarm(req, res) {
  try {
    const { roomId } = req.body || {};
    if (roomId) {
      botSwarmService.stopRoom(roomId);
    } else {
      botSwarmService.stopAll();
    }
    return res.json({
      success: true,
      message: 'Đã dừng cụm Bot Simulator.',
      data: botSwarmService.getStatus(),
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

module.exports = {
  getAuditLogs,
  exportAuditLogs,
  getNetworkMetrics,
  getSwarmStatus,
  startSwarm,
  stopSwarm,
};
