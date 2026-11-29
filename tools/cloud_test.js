// Manual test of lib/TuyaCloud.js: node tools/cloud_test.js <USER_CODE> <any IP in the thermostat's subnet>
'use strict';

const path = require('path');
const { execFile } = require('child_process');
const QRCode = require('qrcode');
const TuyaCloud = require('../lib/TuyaCloud');
const { findDevices } = require('../lib/discover');

(async () => {
  const userCode = process.argv[2];
  const subnetIp = process.argv[3];
  if (!userCode || !subnetIp) throw new Error('usage: node tools/cloud_test.js <USER_CODE> <subnet ip>');
  const { token, qrText } = await TuyaCloud.requestQr(userCode);
  console.log(await QRCode.toString(qrText, { type: 'terminal', small: true }));
  const png = path.join(__dirname, '..', 'logs', 'cloud_test_qr.png');
  await QRCode.toFile(png, qrText, { width: 400 });
  execFile('open', [png]);
  console.log('Scan with Smart Life (Me > scan icon) and confirm. Waiting...');

  const session = await TuyaCloud.waitForLogin(token, userCode).promise;
  console.log('logged in, endpoint', session.endpoint);
  const devices = await TuyaCloud.listDevices(session);
  for (const d of devices) {
    console.log(`${d.name} | ${d.id} | ${d.category} | key ${d.localKey ? d.localKey.length + ' chars' : 'missing'}`);
  }
  const thermostats = devices.filter(d => d.category === 'wk');
  console.log('IPs:', JSON.stringify(await findDevices(subnetIp, thermostats)));
  require('fs').unlinkSync(png);
})().catch(err => { console.error('FAIL', err.message); process.exit(1); });
