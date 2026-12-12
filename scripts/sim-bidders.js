/**
 * Standalone TCP Binary Bot Swarm Runner
 * Spawns N concurrent TCP sockets directly against :5001 (or C Gateway :5003),
 * logs in with Admin `SIM_START` OR runs standalone client swarm, and stops cleanly on Ctrl+C.
 *
 * Usage:
 *   npm run sim -- --room SERKO-LUX-01 --bots 6 --fast
 *   npm run sim -- --stop SERKO-LUX-01
 */
const net = require('net');
const { MAGIC_0, MAGIC_1, HEADER_SIZE, OPCODES, encodeFrame } = require('../backend/src/network/protocolConstants');

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};

const HOST = getArg('--host', '127.0.0.1');
const PORT = Number(getArg('--port', '5001'));
const ROOM = getArg('--room', 'SERKO-LUX-01');
const BOTS = Number(getArg('--bots', '6'));
const FAST = args.includes('--fast');
const IS_STOP = args.includes('--stop');
const STOP_ROOM = getArg('--stop', ROOM);

const socket = net.createConnection({ host: HOST, port: PORT }, () => {
  socket.setNoDelay(true);
  socket.write(encodeFrame(OPCODES.AUTH_LOGIN, { email: 'admin', password: 'admin123' }));
});

let buf = Buffer.alloc(0);
let step = 0;

socket.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= HEADER_SIZE) {
    if (buf[0] !== MAGIC_0 || buf[1] !== MAGIC_1) return;
    const op = buf[2];
    const len = buf.readUInt16BE(3);
    if (buf.length < HEADER_SIZE + len) break;
    const payload = JSON.parse(buf.subarray(HEADER_SIZE, HEADER_SIZE + len).toString('utf8') || '{}');
    buf = buf.subarray(HEADER_SIZE + len);

    if (step === 0 && op === OPCODES.RESPONSE_OK) {
      step = 1;
      if (IS_STOP) {
        socket.write(encodeFrame(OPCODES.ADMIN_CMD, { action: 'SIM_STOP', roomId: STOP_ROOM, roomCode: STOP_ROOM }));
      } else {
        socket.write(
          encodeFrame(OPCODES.ADMIN_CMD, {
            action: 'SIM_START',
            roomId: ROOM,
            roomCode: ROOM,
            botCount: BOTS,
            intensity: FAST ? 'FAST' : 'NORMAL',
          })
        );
      }
      return;
    }

    if (step === 1) {
      console.log(`[SIMULATOR] ${payload.message || JSON.stringify(payload)}`);
      socket.end();
      process.exit(op === OPCODES.RESPONSE_OK ? 0 : 1);
    }
  }
});

socket.on('error', (err) => {
  console.error(`[SIMULATOR ERROR] ${err.message}`);
  process.exit(1);
});
