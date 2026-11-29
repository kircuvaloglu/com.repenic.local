'use strict';

/**
 * Find the LAN IP of Tuya devices whose id + local key we know.
 * Scans a /24 for open TCP port 6668, then tries a session handshake with each key:
 * only the device that owns a key completes the handshake, so a match is unambiguous.
 */

const net = require('net');
const TuyaLocal = require('./TuyaLocal');

const PORT = 6668;

function portOpen(ip, timeoutMs) {
  return new Promise(resolve => {
    const socket = new net.Socket();
    const done = open => { socket.destroy(); resolve(open); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('error', () => done(false));
    socket.connect(PORT, ip, () => done(true));
  });
}

async function pool(items, size, fn) {
  const results = [];
  let next = 0;
  const workers = Array.from({ length: size }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** All hosts in the /24 of `baseIp` with TCP 6668 open. */
async function scanSubnet(baseIp, { timeoutMs = 700, concurrency = 48 } = {}) {
  const prefix = String(baseIp).split('.').slice(0, 3).join('.');
  const hosts = Array.from({ length: 254 }, (_, i) => `${prefix}.${i + 1}`);
  const open = await pool(hosts, concurrency, ip => portOpen(ip, timeoutMs));
  return hosts.filter((_, i) => open[i]);
}

async function keyMatches(ip, device) {
  const client = new TuyaLocal({ id: device.id, key: device.localKey, ip });
  try {
    await client.connect();
    return true;
  } catch (err) {
    return false;
  } finally {
    client.stop();
  }
}

/**
 * @param {string} baseIp any address in the subnet to scan (e.g. Homey's own)
 * @param {Array<{id, localKey}>} devices
 * @param {string[]} [preferIps] addresses to try first (e.g. the last known IP)
 * @returns {Promise<Object<string, string>>} device id -> ip
 */
async function findDevices(baseIp, devices, preferIps = []) {
  const found = {};
  const remaining = () => devices.filter(d => !found[d.id]);

  for (const ip of preferIps.filter(Boolean)) {
    for (const d of remaining()) {
      if (await keyMatches(ip, d)) found[d.id] = ip;
    }
  }
  if (!remaining().length) return found;

  const hosts = await scanSubnet(baseIp);
  for (const ip of hosts) {
    if (Object.values(found).includes(ip)) continue;
    for (const d of remaining()) {
      if (await keyMatches(ip, d)) {
        found[d.id] = ip;
        break;
      }
    }
    if (!remaining().length) break;
  }
  return found;
}

module.exports = { findDevices, scanSubnet };
