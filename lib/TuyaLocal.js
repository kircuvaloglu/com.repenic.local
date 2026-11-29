'use strict';

/**
 * Minimal Tuya local protocol 3.5 client (6699 framing, AES-128-GCM, session key negotiation).
 * Keeps one persistent TCP connection, sends heartbeats, emits 'dps' for every status update.
 *
 * Events: 'connected', 'disconnected' (err?), 'dps' (object of changed dps), 'error' (err)
 */

const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const PORT = 6668;
const PREFIX = 0x00006699;
const SUFFIX = 0x00009966;
const VERSION_HEADER = Buffer.concat([Buffer.from('3.5'), Buffer.alloc(12)]);

const CMD = {
  SESS_KEY_NEG_START: 3,
  SESS_KEY_NEG_RESP: 4,
  SESS_KEY_NEG_FINISH: 5,
  STATUS: 8,
  HEART_BEAT: 9,
  CONTROL_NEW: 13,
  DP_QUERY_NEW: 16,
  UPDATEDPS: 18,
};
const NO_VERSION_HEADER = new Set([
  CMD.SESS_KEY_NEG_START, CMD.SESS_KEY_NEG_RESP, CMD.SESS_KEY_NEG_FINISH,
  CMD.HEART_BEAT, CMD.DP_QUERY_NEW, CMD.UPDATEDPS,
]);

const HEARTBEAT_INTERVAL = 10 * 1000;
const RESPONSE_TIMEOUT = 5 * 1000;
const RECONNECT_MIN = 5 * 1000;
const RECONNECT_MAX = 60 * 1000;

function gcmEncrypt(key, iv, plaintext, aad) {
  const c = crypto.createCipheriv('aes-128-gcm', key, iv);
  if (aad) c.setAAD(aad);
  const enc = Buffer.concat([c.update(plaintext), c.final()]);
  return { enc, tag: c.getAuthTag() };
}

function gcmDecrypt(key, iv, ciphertext, tag, aad) {
  const d = crypto.createDecipheriv('aes-128-gcm', key, iv);
  if (aad) d.setAAD(aad);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ciphertext), d.final()]);
}

class TuyaLocal extends EventEmitter {

  /**
   * @param {object} opts
   * @param {string} opts.id      Tuya device id
   * @param {string} opts.key     16 character local key
   * @param {string} opts.ip      device IP address
   * @param {function} [opts.log] logger
   */
  constructor({ id, key, ip, log }) {
    super();
    this.id = id;
    this.ip = ip;
    this.realKey = Buffer.from(key, 'latin1');
    if (this.realKey.length !== 16) throw new Error('Local key must be 16 characters');
    this.log = log || (() => {});

    this.socket = null;
    this.sessionKey = null;
    this.seq = 1;
    this.buffer = Buffer.alloc(0);
    this.waiters = [];
    this.connected = false;
    this.connecting = null;
    this.stopped = true;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.reconnectDelay = RECONNECT_MIN;
    this.lastSeen = 0;
  }

  /* ---------------- public API ---------------- */

  /** Start the persistent connection (auto-reconnects until stop()). */
  start() {
    this.stopped = false;
    this._connectSafe();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this._teardown();
  }

  /** One-shot connect, used for pairing / connection tests. */
  async connect() {
    if (this.connected) return;
    if (!this.connecting) {
      this.connecting = this._connect().finally(() => { this.connecting = null; });
    }
    await this.connecting;
  }

  /** Request a full status. Resolves with the dps object. */
  async getStatus() {
    await this.connect();
    const resp = await this._request(CMD.DP_QUERY_NEW, Buffer.from('{}'), [CMD.DP_QUERY_NEW, CMD.STATUS]);
    const json = this._parseJson(resp.payload);
    const dps = this._extractDps(json);
    if (!dps) throw new Error('Device returned no data points');
    return dps;
  }

  /** Set one or more data points: setDps({ '2': 225 }). */
  async setDps(dps) {
    await this.connect();
    const body = JSON.stringify({ protocol: 5, t: Math.floor(Date.now() / 1000), data: { dps } });
    await this._request(CMD.CONTROL_NEW, Buffer.from(body), [CMD.CONTROL_NEW]);
  }

  /**
   * Ask the device to re-report specific data points (e.g. ones missing from a status query,
   * like the week program). Updates arrive as normal 'dps' events.
   */
  async refreshDps(dpIds) {
    await this.connect();
    const body = JSON.stringify({ dpId: dpIds.map(Number) });
    this._send(CMD.UPDATEDPS, Buffer.from(body));
  }

  /* ---------------- connection handling ---------------- */

  _connectSafe() {
    if (this.stopped) return;
    this.connect()
      .then(() => {
        this.reconnectDelay = RECONNECT_MIN;
        return this.getStatus().then(dps => this.emit('dps', dps));
      })
      .catch(err => {
        this.log(`Connection failed: ${err.message}`);
        this.emit('connect_failed', err);
        this._teardown(err);
      });
  }

  _scheduleReconnect() {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX);
    this.reconnectTimer = setTimeout(() => this._connectSafe(), delay);
  }

  async _connect() {
    this._teardown();
    this.sessionKey = null;
    this.buffer = Buffer.alloc(0);

    const socket = new net.Socket();
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30 * 1000);

    await new Promise((resolve, reject) => {
      const onError = err => { socket.destroy(); reject(err); };
      socket.setTimeout(RESPONSE_TIMEOUT, () => onError(new Error(`Timeout connecting to ${this.ip}:${PORT}`)));
      socket.once('error', onError);
      socket.connect(PORT, this.ip, () => {
        socket.setTimeout(0);
        socket.removeListener('error', onError);
        resolve();
      });
    });

    socket.on('data', data => this._onData(data));
    socket.on('error', err => this._teardown(err));
    socket.on('close', () => this._teardown(new Error('Connection closed')));

    try {
      await this._negotiateSession();
    } catch (err) {
      if (/closed|No response/.test(err.message)) {
        throw new Error('Device rejected the session: check the local key and device id');
      }
      throw err;
    }
    this.connected = true;
    this.lastSeen = Date.now();
    this.heartbeatTimer = setInterval(() => this._heartbeat(), HEARTBEAT_INTERVAL);
    this.emit('connected');
  }

  _teardown(err) {
    const wasActive = this.socket || this.connected;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.socket) {
      this.socket.removeAllListeners('data');
      this.socket.removeAllListeners('close');
      this.socket.on('error', () => {});
      this.socket.destroy();
      this.socket = null;
    }
    const wasConnected = this.connected;
    this.connected = false;
    this.sessionKey = null;
    for (const w of this.waiters.splice(0)) w.reject(err || new Error('Disconnected'));
    if (wasConnected) this.emit('disconnected', err);
    if (wasActive && !this.stopped) this._scheduleReconnect();
  }

  async _heartbeat() {
    try {
      const body = JSON.stringify({ gwId: this.id, devId: this.id });
      await this._request(CMD.HEART_BEAT, Buffer.from(body), [CMD.HEART_BEAT]);
    } catch (err) {
      this.log(`Heartbeat failed: ${err.message}`);
      this._teardown(err);
    }
  }

  /* ---------------- session key negotiation ---------------- */

  async _negotiateSession() {
    const localNonce = crypto.randomBytes(16);
    const resp = await this._request(CMD.SESS_KEY_NEG_START, localNonce, [CMD.SESS_KEY_NEG_RESP], this.realKey);
    const p = resp.payload;
    if (p.length < 48) throw new Error('Session negotiation failed (short response)');

    const remoteNonce = p.subarray(0, 16);
    const expected = crypto.createHmac('sha256', this.realKey).update(localNonce).digest();
    if (!expected.equals(p.subarray(16, 48))) {
      throw new Error('Session negotiation failed: wrong local key');
    }

    const finish = crypto.createHmac('sha256', this.realKey).update(remoteNonce).digest();
    this._send(CMD.SESS_KEY_NEG_FINISH, finish, this.realKey);

    const xor = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) xor[i] = localNonce[i] ^ remoteNonce[i];
    this.sessionKey = gcmEncrypt(this.realKey, localNonce.subarray(0, 12), xor).enc;
  }

  /* ---------------- framing ---------------- */

  _send(cmd, payload, key = this.sessionKey) {
    if (!this.socket) throw new Error('Not connected');
    if (!NO_VERSION_HEADER.has(cmd)) payload = Buffer.concat([VERSION_HEADER, payload]);

    const header = Buffer.alloc(18);
    header.writeUInt32BE(PREFIX, 0);
    header.writeUInt16BE(0, 4);
    header.writeUInt32BE(this.seq++, 6);
    header.writeUInt32BE(cmd, 10);
    header.writeUInt32BE(12 + payload.length + 16, 14);

    const iv = crypto.randomBytes(12);
    const { enc, tag } = gcmEncrypt(key, iv, payload, header.subarray(4));
    const suffix = Buffer.alloc(4);
    suffix.writeUInt32BE(SUFFIX, 0);
    this.socket.write(Buffer.concat([header, iv, enc, tag, suffix]));
  }

  /** Send a command and wait for the first reply with one of the given commands. */
  _request(cmd, payload, replyCmds, key) {
    return new Promise((resolve, reject) => {
      const waiter = {
        cmds: replyCmds,
        resolve: msg => { clearTimeout(waiter.timer); resolve(msg); },
        reject: err => { clearTimeout(waiter.timer); reject(err); },
      };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter(w => w !== waiter);
        reject(new Error(`No response to command ${cmd}`));
      }, RESPONSE_TIMEOUT);
      this.waiters.push(waiter);
      try {
        this._send(cmd, payload, key);
      } catch (err) {
        this.waiters = this.waiters.filter(w => w !== waiter);
        waiter.reject(err);
      }
    });
  }

  _onData(data) {
    this.buffer = Buffer.concat([this.buffer, data]);
    while (this.buffer.length >= 22) {
      const start = this.buffer.indexOf(Buffer.from([0x00, 0x00, 0x66, 0x99]));
      if (start < 0) { this.buffer = Buffer.alloc(0); return; }
      if (start > 0) this.buffer = this.buffer.subarray(start);
      if (this.buffer.length < 22) return;

      const len = this.buffer.readUInt32BE(14);
      const total = 18 + len + 4;
      if (len > 1024 * 64) { this.buffer = Buffer.alloc(0); return; }
      if (this.buffer.length < total) return;

      const frame = this.buffer.subarray(0, total);
      this.buffer = this.buffer.subarray(total);
      try {
        this._handleFrame(frame);
      } catch (err) {
        this.log(`Bad frame: ${err.message}`);
      }
    }
  }

  _handleFrame(frame) {
    const cmd = frame.readUInt32BE(10);
    const len = frame.readUInt32BE(14);
    const iv = frame.subarray(18, 30);
    const ciphertext = frame.subarray(30, 18 + len - 16);
    const tag = frame.subarray(18 + len - 16, 18 + len);
    // Negotiation reply is encrypted with the real key, everything after with the session key.
    const key = cmd === CMD.SESS_KEY_NEG_RESP || !this.sessionKey ? this.realKey : this.sessionKey;
    let payload = gcmDecrypt(key, iv, ciphertext, tag, frame.subarray(4, 18));

    // Strip optional 4 byte return code and "3.5" version header.
    if (payload.length >= 4 && payload[0] !== 0x7b && !payload.subarray(0, 3).equals(VERSION_HEADER.subarray(0, 3))
        && cmd !== CMD.SESS_KEY_NEG_RESP) {
      payload = payload.subarray(4);
    } else if (cmd === CMD.SESS_KEY_NEG_RESP && payload.length >= 52) {
      payload = payload.subarray(4);
    }
    if (payload.subarray(0, 3).equals(VERSION_HEADER.subarray(0, 3))) payload = payload.subarray(15);

    this.lastSeen = Date.now();
    const msg = { cmd, payload };

    const idx = this.waiters.findIndex(w => w.cmds.includes(cmd));
    if (idx >= 0) {
      const [waiter] = this.waiters.splice(idx, 1);
      waiter.resolve(msg);
      // A status reply may also carry dps for listeners, handled by the caller.
      if (cmd !== CMD.STATUS) return;
    }

    if (cmd === CMD.STATUS && payload.length) {
      const dps = this._extractDps(this._parseJson(payload));
      if (dps) this.emit('dps', dps);
    }
  }

  _parseJson(buf) {
    if (!buf || !buf.length) return null;
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch (err) {
      this.log(`Invalid JSON from device: ${buf.toString('hex')}`);
      return null;
    }
  }

  _extractDps(json) {
    if (!json) return null;
    if (json.dps) return json.dps;
    if (json.data && json.data.dps) return json.data.dps;
    return null;
  }

}

module.exports = TuyaLocal;
