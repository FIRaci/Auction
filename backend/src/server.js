require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const prisma = require('./config/prisma');
const auctionEngine = require('./services/auctionEngine');
const auditLogService = require('./services/auditLogService');
const tcpBinaryServer = require('./network/tcpBinaryServer');
const udpTelemetryServer = require('./network/udpTelemetryServer');

auctionEngine.setNetworkTransports(tcpBinaryServer, udpTelemetryServer);
auditLogService.setTcpServer(tcpBinaryServer);

async function startServer() {
  auditLogService.startWorkers();
  tcpBinaryServer.start();
  udpTelemetryServer.start();

  try {
    await prisma.roomParticipant.deleteMany({});
  } catch (err) {
    console.error('[Boot] Cleanup stale participants error:', err.message);
  }
  await auctionEngine.bootstrapLiveRooms();

  console.log('====================================================');
  console.log(' RoyalAuction CLI/LTM Server is running');
  console.log(` TCP Binary Gateway : 127.0.0.1:${tcpBinaryServer.port}`);
  console.log(` UDP ARQ Telemetry  : 127.0.0.1:${udpTelemetryServer.port}`);
  console.log('====================================================');
}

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
  setTimeout(() => process.exit(0), 500).unref();
};

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);

startServer();
