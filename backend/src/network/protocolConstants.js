/**
 * Shared Wire Protocol Constants (5-byte header + UTF-8/JSON payload)
 * Mirrors network-core/c/common/protocol.h for 100% C <-> Node compatibility.
 */
const MAGIC_0 = 0x52; // 'R'
const MAGIC_1 = 0x41; // 'A'
const HEADER_SIZE = 5;
const MAX_PAYLOAD_SIZE = 32768;

const OPCODES = {
  PING: 0x01,
  AUTH_LOGIN: 0x02,
  LIST_ROOMS: 0x03,
  JOIN_ROOM: 0x04,
  LEAVE_ROOM: 0x05,
  ROOM_STATUS: 0x06,
  PLACE_BID: 0x07,
  BUY_NOW: 0x08,
  SELL_ITEM: 0x09,
  ADMIN_CMD: 0x0a,
  AUTH_REGISTER: 0x0b,
  AUTH_LOGOUT: 0x0c,
  USER_PROFILE: 0x0d,
  CREATE_ROOM: 0x0e,
  START_ROOM: 0x0f,
  TOPUP: 0x10,

  RESPONSE_OK: 0x81,
  RESPONSE_ERR: 0x82,
  EVENT_PUSH: 0x83,
};

const OPCODE_NAMES = Object.fromEntries(
  Object.entries(OPCODES).map(([name, code]) => [code, name])
);

const STATES = {
  CONNECTED: 'STATE_CONNECTED',
  AUTHENTICATED: 'STATE_AUTHENTICATED',
  IN_ROOM: 'STATE_IN_ROOM',
};

function encodeFrame(opcode, payloadObj) {
  const payloadStr =
    payloadObj === undefined || payloadObj === null
      ? ''
      : typeof payloadObj === 'string'
        ? payloadObj
        : JSON.stringify(payloadObj);
  const payloadBuf = Buffer.from(payloadStr, 'utf8');
  if (payloadBuf.length > MAX_PAYLOAD_SIZE) {
    throw new Error(`Payload vượt quá kích thước tối đa (${MAX_PAYLOAD_SIZE} bytes)`);
  }
  const frame = Buffer.allocUnsafe(HEADER_SIZE + payloadBuf.length);
  frame[0] = MAGIC_0;
  frame[1] = MAGIC_1;
  frame[2] = opcode & 0xff;
  frame.writeUInt16BE(payloadBuf.length, 3);
  payloadBuf.copy(frame, HEADER_SIZE);
  return frame;
}

module.exports = {
  MAGIC_0,
  MAGIC_1,
  HEADER_SIZE,
  MAX_PAYLOAD_SIZE,
  OPCODES,
  OPCODE_NAMES,
  STATES,
  encodeFrame,
};
