'use strict';

const Homey = require('homey');
const QRCode = require('qrcode');
const TuyaLocal = require('../../lib/TuyaLocal');
const TuyaCloud = require('../../lib/TuyaCloud');
const { findDevices } = require('../../lib/discover');

const USER_CODE_KEY = 'tuya_user_code';
const THERMOSTAT_CATEGORY = 'wk';

class ThermostatDriver extends Homey.Driver {

  async onInit() {
    this.discoveryRuns = new Map();
  }

  /** Homey's own LAN address, used as the subnet to scan. */
  async homeyIp() {
    const address = await this.homey.cloud.getLocalAddress();
    return String(address).split(':')[0];
  }

  /**
   * Find the current IP of a thermostat by its key. Runs at most once per device at a time.
   * @returns {Promise<string|null>}
   */
  async locate(id, localKey, lastIp) {
    if (this.discoveryRuns.has(id)) return this.discoveryRuns.get(id);
    const run = (async () => {
      const found = await findDevices(await this.homeyIp(), [{ id, localKey }], [lastIp]);
      return found[id] || null;
    })().finally(() => this.discoveryRuns.delete(id));
    this.discoveryRuns.set(id, run);
    return run;
  }

  /** Shared QR login handlers for pairing and repair. Calls onLogin(cloudDevices). */
  registerLogin(session, mode, onLogin) {
    let waiter = null;

    session.setHandler('load_usercode', async () => this.homey.settings.get(USER_CODE_KEY) || null);

    session.setHandler('usercode', async userCode => {
      userCode = String(userCode || '').trim();
      if (waiter) waiter.cancel();
      const { token, qrText } = await TuyaCloud.requestQr(userCode);
      this.homey.settings.set(USER_CODE_KEY, userCode);

      waiter = TuyaCloud.waitForLogin(token, userCode);
      waiter.promise
        .then(async cloudSession => {
          await session.emit('login_progress', this.homey.__('login.reading')).catch(() => {});
          const devices = await TuyaCloud.listDevices(cloudSession);
          await onLogin(devices);
          await session.emit('login_success', { mode });
        })
        .catch(err => {
          this.error('QR login failed:', err.message);
          session.emit('login_error', err.message).catch(() => {});
        });

      return QRCode.toDataURL(qrText, { errorCorrectionLevel: 'M', margin: 1, width: 480 });
    });

    session.setHandler('disconnect', async () => {
      if (waiter) waiter.cancel();
    });
  }

  async onPair(session) {
    let cloudDevices = [];

    this.registerLogin(session, 'pair', async devices => {
      cloudDevices = devices.filter(d => d.category === THERMOSTAT_CATEGORY && d.localKey);
      if (!cloudDevices.length) throw new Error(this.homey.__('login.none_found'));
    });

    session.setHandler('list_devices', async () => {
      const known = new Set(this.getDevices().map(d => d.getData().id));
      const fresh = cloudDevices.filter(d => !known.has(d.id));
      if (!fresh.length) return [];

      const ips = await findDevices(await this.homeyIp(), fresh);
      return fresh.map(d => ({
        name: ips[d.id] ? d.name : `${d.name} (${this.homey.__('login.ip_unknown')})`,
        data: { id: d.id },
        settings: { ip: ips[d.id] || '', device_id: d.id, local_key: d.localKey },
      }));
    });

    // Manual entry (configure view), kept for installs without cloud access.
    session.setHandler('connect', async ({ ip, id, key }) => {
      ip = String(ip || '').trim();
      id = String(id || '').trim();
      key = String(key || '');
      if (!ip || !id || !key) throw new Error(this.homey.__('pair.missing'));
      if (key.length !== 16) throw new Error(this.homey.__('pair.key_length'));
      if (this.getDevices().some(d => d.getData().id === id)) throw new Error(this.homey.__('pair.exists'));

      const client = new TuyaLocal({ id, key, ip, log: this.log.bind(this) });
      let dps;
      try {
        dps = await client.getStatus();
      } finally {
        client.stop();
      }
      if (dps['3'] === undefined) throw new Error(this.homey.__('pair.not_thermostat'));

      return {
        name: 'Repenic Termostat',
        data: { id },
        settings: { ip, device_id: id, local_key: key },
      };
    });
  }

  /** Repair: log in again to refresh the local key (and IP) of an existing thermostat. */
  async onRepair(session, device) {
    this.registerLogin(session, 'repair', async devices => {
      const { id } = device.getData();
      const match = devices.find(d => d.id === id);
      if (!match || !match.localKey) throw new Error(this.homey.__('login.not_in_account'));
      const ip = await this.locate(id, match.localKey, device.getSetting('ip'));
      await device.applyConnection({ local_key: match.localKey, ...(ip ? { ip } : {}) });
    });
  }

}

module.exports = ThermostatDriver;
