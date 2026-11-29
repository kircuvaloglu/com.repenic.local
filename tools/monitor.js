// Live DP monitor: logs every data point change of the thermostat with a timestamp.
// Usage: node tools/monitor.js <minutes> <thermostat ip>
'use strict';

const fs = require('fs');
const path = require('path');
const TuyaLocal = require('../lib/TuyaLocal');

const minutes = Number(process.argv[2] || 15);
const ip = process.argv[3];
if (!ip) throw new Error('usage: node tools/monitor.js <minutes> <thermostat ip>');
const devices = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tuya_devices.json')));
const dev = devices.find(d => d.category === 'wk');

const state = {};
const stamp = () => new Date().toLocaleTimeString('tr-TR');
const client = new TuyaLocal({ id: dev.id, key: dev.local_key, ip, log: m => console.log(stamp(), '[log]', m) });

client.on('connected', () => console.log(stamp(), 'connected'));
client.on('disconnected', e => console.log(stamp(), 'disconnected', e ? e.message : ''));
client.on('dps', dps => {
  const changes = [];
  for (const [k, v] of Object.entries(dps)) {
    if (!(k in state)) changes.push(`${k}=${JSON.stringify(v)}`);
    else if (JSON.stringify(state[k]) !== JSON.stringify(v)) changes.push(`${k}: ${JSON.stringify(state[k])} -> ${JSON.stringify(v)}`);
    state[k] = v;
  }
  if (changes.length) console.log(stamp(), changes.join('  |  '));
});

client.start();
setTimeout(() => { client.stop(); console.log(stamp(), 'monitor finished'); process.exit(0); }, minutes * 60 * 1000);
