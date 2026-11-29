'use strict';

/**
 * One-time Tuya cloud login with the Smart Life / Tuya Smart "user code + QR" flow,
 * used only during pairing to read the device list with local keys.
 * Same public flow and client id as the Home Assistant Tuya integration.
 */

const crypto = require('crypto');

const LOGIN_HOST = 'https://apigw.iotbing.com';
const CLIENT_ID = 'HA_3y9q4ak7g4ephrvke';
const SCHEMA = 'haauthorize';
const TIMEOUT = 10 * 1000;

async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from Tuya`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Ask Tuya for a login QR token. Returns the text to encode in the QR code. */
async function requestQr(userCode) {
  const url = `${LOGIN_HOST}/v1.0/m/life/home-assistant/qrcode/tokens`
    + `?clientid=${CLIENT_ID}&usercode=${encodeURIComponent(userCode)}&schema=${SCHEMA}`;
  const json = await fetchJson(url, { method: 'POST' });
  if (!json.success || !json.result) throw new Error(json.msg || json.code || 'QR request failed');
  const token = json.result.qrcode;
  return { token, qrText: `tuyaSmart--qrLogin?token=${token}` };
}

/** Check once whether the QR code was scanned and confirmed. Returns a session or null. */
async function checkLogin(token, userCode) {
  const url = `${LOGIN_HOST}/v1.0/m/life/home-assistant/qrcode/tokens/${token}`
    + `?clientid=${CLIENT_ID}&usercode=${encodeURIComponent(userCode)}`;
  const json = await fetchJson(url);
  if (!json.success) return null; // not scanned yet (E0020003) or expired
  return { ...json.result, t: json.t };
}

/** Wait for the QR scan; resolves with a session, rejects on timeout or cancel(). */
function waitForLogin(token, userCode, { timeoutMs = 3 * 60 * 1000, intervalMs = 1500 } = {}) {
  let cancelled = false;
  const promise = (async () => {
    const end = Date.now() + timeoutMs;
    while (!cancelled && Date.now() < end) {
      const session = await checkLogin(token, userCode).catch(() => null);
      if (session) return session;
      await new Promise(r => setTimeout(r, intervalMs));
    }
    throw new Error(cancelled ? 'Login cancelled' : 'QR code expired');
  })();
  return { promise, cancel: () => { cancelled = true; } };
}

/* ---------- signed requests (encdata + X-sign), as in tuya-device-sharing-sdk ---------- */

function randomNonce(length) {
  const chars = 'ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678';
  let out = '';
  for (let i = 0; i < length; i++) out += chars.charAt(crypto.randomInt(chars.length));
  return out;
}

function gcmEncrypt(text, secret) {
  const nonce = Buffer.from(randomNonce(12), 'utf8');
  const cipher = crypto.createCipheriv('aes-128-gcm', Buffer.from(secret, 'utf8'), nonce);
  const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return nonce.toString('base64') + enc.toString('base64');
}

function gcmDecrypt(b64, secret) {
  const data = Buffer.from(b64, 'base64');
  const nonce = data.subarray(0, 12);
  const body = data.subarray(12, data.length - 16);
  const tag = data.subarray(data.length - 16);
  const decipher = crypto.createDecipheriv('aes-128-gcm', Buffer.from(secret, 'utf8'), nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

async function signedGet(session, path, params) {
  const rid = crypto.randomUUID();
  const hashKey = crypto.createHash('md5').update(rid + session.refresh_token).digest('hex');
  const secret = crypto.createHmac('sha256', rid).update(hashKey).digest('hex').slice(0, 16);

  let query = '';
  let encQuery = '';
  if (params && Object.keys(params).length) {
    encQuery = gcmEncrypt(JSON.stringify(params), secret);
    query = `?encdata=${encodeURIComponent(encQuery)}`;
  }
  const headers = {
    'X-appKey': CLIENT_ID,
    'X-requestId': rid,
    'X-sid': '',
    'X-time': String(Date.now()),
    'X-token': session.access_token,
  };
  const signStr = ['X-appKey', 'X-requestId', 'X-sid', 'X-time', 'X-token']
    .filter(k => headers[k] !== '')
    .map(k => `${k}=${headers[k]}`)
    .join('||') + encQuery;
  headers['X-sign'] = crypto.createHmac('sha256', hashKey).update(signStr).digest('hex');

  const json = await fetchJson(`${session.endpoint}${path}${query}`, { headers });
  if (!json.success) throw new Error(json.msg || json.code || `Tuya request ${path} failed`);
  if (typeof json.result === 'string' && json.result) return JSON.parse(gcmDecrypt(json.result, secret));
  return json.result;
}

/** All devices in all homes of the logged-in account, with local keys. */
async function listDevices(session) {
  const homes = await signedGet(session, '/v1.0/m/life/users/homes');
  const devices = [];
  for (const home of homes || []) {
    const list = await signedGet(session, '/v1.0/m/life/ha/home/devices', { homeId: String(home.ownerId) });
    for (const d of list || []) {
      devices.push({
        id: d.id,
        name: d.name,
        localKey: d.local_key,
        category: d.category,
        productId: d.product_id,
        productName: d.product_name,
        online: d.online,
        home: home.name,
      });
    }
  }
  return devices;
}

module.exports = { requestQr, checkLogin, waitForLogin, listDevices };
