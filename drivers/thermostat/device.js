'use strict';

const Homey = require('homey');
const TuyaLocal = require('../../lib/TuyaLocal');
const Schedule = require('../../lib/schedule');

// Repenic "WiFi room thermostat" (Tuya category wk, product 4ywdwlwuqyq7zkim, protocol 3.5).
// Data points verified on a live unit; values marked x10 are tenths of °C.
const DP = {
  SWITCH: '1',
  TEMP_SET: '2', // x10, separate setpoint per working mode
  TEMP_CURRENT: '3', // x10
  MODE: '4', // 'heat' | 'cool'
  WORK_STATE: '5', // 'idle' | 'heating' | 'cooling' | 'pending'
  CHILD_LOCK: '9',
  POWER: '10',
  FAULT: '11', // bitmap
  UPPER_TEMP: '15', // x10, effective setpoint maximum (follows MAX_HEAT_TEMP in heat mode)
  LOWER_TEMP: '16', // x10, effective setpoint minimum (follows MIN_COOL_TEMP in cool mode)
  TEMP_CORRECTION: '19', // x10
  SCHEDULE: '28', // base64 week program of the current working mode, only pushed on change
  FROST_PROTECTION: '102', // x10, 5.0–10.0 °C
  WINDOW_CHECK: '104',
  SENSOR: '107', // 'internal' (air sensor), ...
  PRESET: '111', // 'manual' | 'program' | 'eco' | 'boost', each with its own setpoint
  WINDOW_STATE: '112', // 'closed' | 'open'
  BOOST_LEFT: '119', // minutes
  BOOST: '120', // 'cancel' | '5min' ... '30min'
  HUMIDITY: '121',
  WORKING_BACKLIGHT: '122',
  STANDBY_BACKLIGHT: '124',
  SCREEN_ON_TIME: '125', // 'permanent' | '10s' | '30s' | '60s'
  EQUIPMENT_TYPE: '148', // 'water' | 'electric'
  MAX_HEAT_TEMP: '166', // x10
  MIN_COOL_TEMP: '170', // x10
};

const FAULT_LABELS = [
  'power_err', 'other_err', 'module_err', 'internal_sensor_err',
  'floor_sensor_err', 'air_sensor_err', 'over_heat_err', 'over_current_err',
];

// Device setting <-> data point. scale: 10 = tenths of °C, 1 = plain number, 'bool', 'enum'.
const SETTING_DPS = {
  equipment_type: { dp: DP.EQUIPMENT_TYPE, scale: 'enum' },
  sensor: { dp: DP.SENSOR, scale: 'enum' },
  temp_correction: { dp: DP.TEMP_CORRECTION, scale: 10 },
  max_heat_temp: { dp: DP.MAX_HEAT_TEMP, scale: 10 },
  min_cool_temp: { dp: DP.MIN_COOL_TEMP, scale: 10 },
  frost_protection: { dp: DP.FROST_PROTECTION, scale: 10 },
  screen_on_time: { dp: DP.SCREEN_ON_TIME, scale: 'enum' },
  working_backlight: { dp: DP.WORKING_BACKLIGHT, scale: 1 },
  standby_backlight: { dp: DP.STANDBY_BACKLIGHT, scale: 1 },
};

const toSetting = (scale, value) => {
  if (scale === 'enum') return String(value);
  if (scale === 'bool') return value === true;
  return value / scale;
};
const toDp = (scale, value) => {
  if (scale === 'enum') return String(value);
  if (scale === 'bool') return value === true;
  return Math.round(value * scale);
};

class ThermostatDevice extends Homey.Device {

  async onInit() {
    this.dps = {};
    await this.migrateCapabilities();

    this.registerCapabilityListener('onoff', value => this.send({ [DP.SWITCH]: value }));
    this.registerCapabilityListener('target_temperature', value => this.send({
      [DP.TEMP_SET]: Math.round(value * 10),
    }));
    this.registerCapabilityListener('repenic_mode', value => this.setMode(value));
    this.registerCapabilityListener('repenic_preset', value => this.send({ [DP.PRESET]: value }));
    this.registerCapabilityListener('repenic_boost', value => this.setBoost(value));
    this.registerCapabilityListener('repenic_window_detection', value => this.send({ [DP.WINDOW_CHECK]: value }));
    this.registerCapabilityListener('repenic_child_lock', value => this.send({ [DP.CHILD_LOCK]: value }));

    // Week programs per working mode; the device only reports the one of the active mode.
    this.schedules = {
      heat: this.getStoreValue('schedule_heat') || this.getStoreValue('schedule') || null,
      cool: this.getStoreValue('schedule_cool') || null,
    };

    this.startClient();
  }

  /** Add capabilities introduced in newer app versions to already paired devices. */
  async migrateCapabilities() {
    const wanted = this.driver.manifest.capabilities;
    for (const cap of wanted) {
      if (!this.hasCapability(cap)) await this.addCapability(cap).catch(this.error);
    }
  }

  /* ---------------- connection ---------------- */

  startClient() {
    if (this.client) this.client.stop();
    const { ip, device_id: id, local_key: key } = this.getSettings();
    try {
      this.client = new TuyaLocal({ id, key, ip, log: msg => this.log(msg) });
    } catch (err) {
      this.client = null;
      this.setUnavailable(err.message).catch(this.error);
      return;
    }
    this.failures = 0;
    this.client.on('connected', () => {
      this.log(`Connected to ${ip}`);
      this.failures = 0;
      this.setAvailable().catch(this.error);
    });
    this.client.on('disconnected', err => {
      this.log(`Disconnected: ${err ? err.message : ''}`);
      this.setUnavailable(this.homey.__('device.unreachable')).catch(this.error);
    });
    this.client.on('connect_failed', () => {
      this.failures += 1;
      this.setUnavailable(this.homey.__('device.unreachable')).catch(this.error);
      // The thermostat may have a new IP from DHCP: look for it by its key.
      if (!ip || this.failures >= 3) this.relocate().catch(err => this.error('Relocate failed:', err.message));
    });
    this.client.on('dps', dps => this.onDps(dps).catch(this.error));
    if (!ip) {
      this.relocate().catch(err => this.error('Relocate failed:', err.message));
      return;
    }
    this.client.start();
  }

  /** Scan the LAN for this thermostat (by its key) and switch to the IP where it answers. */
  async relocate() {
    const now = Date.now();
    if (this.lastRelocate && now - this.lastRelocate < 10 * 60 * 1000) return;
    this.lastRelocate = now;

    const { ip, device_id: id, local_key: key } = this.getSettings();
    this.log(`Looking for thermostat on the LAN (last IP: ${ip || 'none'})`);
    const found = await this.driver.locate(id, key, ip);
    if (!found) {
      this.setUnavailable(this.homey.__('device.not_found')).catch(this.error);
      return;
    }
    if (found !== ip) {
      this.log(`Thermostat found at new IP ${found}`);
      await this.applyConnection({ ip: found });
    }
  }

  /** Store new connection settings (IP and/or key) and reconnect. */
  async applyConnection(settings) {
    await this.setSettings(settings);
    this.startClient();
  }

  async send(dps) {
    if (!this.client) throw new Error(this.homey.__('device.unreachable'));
    await this.client.setDps(dps);
  }

  /* ---------------- incoming data ---------------- */

  async onDps(dps) {
    const previous = { ...this.dps };
    Object.assign(this.dps, dps);
    this.setAvailable().catch(this.error);

    // Range first, so a new setpoint for the other mode is always inside the allowed range.
    if (DP.UPPER_TEMP in dps || DP.LOWER_TEMP in dps) await this.updateTargetRange();

    if (DP.SWITCH in dps) await this.setCap('onoff', dps[DP.SWITCH] === true);
    if (DP.TEMP_SET in dps) await this.setCap('target_temperature', dps[DP.TEMP_SET] / 10);
    if (DP.TEMP_CURRENT in dps) await this.setCap('measure_temperature', dps[DP.TEMP_CURRENT] / 10);
    if (DP.HUMIDITY in dps) await this.setCap('measure_humidity', dps[DP.HUMIDITY]);
    if (DP.CHILD_LOCK in dps) await this.setCap('repenic_child_lock', dps[DP.CHILD_LOCK] === true);
    if (DP.WINDOW_CHECK in dps) await this.setCap('repenic_window_detection', dps[DP.WINDOW_CHECK] === true);
    if (DP.BOOST_LEFT in dps) await this.setCap('repenic_boost_left', dps[DP.BOOST_LEFT]);

    if (DP.MODE in dps && ['heat', 'cool'].includes(dps[DP.MODE])) {
      await this.setCap('repenic_mode', dps[DP.MODE]);
      if (previous[DP.MODE] !== undefined && previous[DP.MODE] !== dps[DP.MODE]) {
        this.homey.app.trigger('mode_changed', this, { mode: dps[DP.MODE] });
      }
    }

    if (DP.PRESET in dps) {
      const preset = dps[DP.PRESET];
      if (['manual', 'program', 'eco', 'boost'].includes(preset)) await this.setCap('repenic_preset', preset);
      else this.log(`New preset value: ${preset}`);
      if (previous[DP.PRESET] !== undefined && previous[DP.PRESET] !== preset) {
        this.homey.app.trigger('preset_changed', this, { preset });
      }
    }

    if (DP.WORK_STATE in dps) {
      const state = dps[DP.WORK_STATE];
      if (['idle', 'heating', 'cooling', 'pending'].includes(state)) await this.setCap('repenic_work_state', state);
      else this.log(`New work state value: ${state}`);
      if (previous[DP.WORK_STATE] !== undefined && previous[DP.WORK_STATE] !== state) {
        this.homey.app.trigger('work_state_changed', this, { state });
      }

      const heating = state === 'heating';
      const was = this.getCapabilityValue('repenic_heating');
      await this.setCap('repenic_heating', heating);
      if (was !== null && was !== heating) {
        this.homey.app.trigger(heating ? 'heating_started' : 'heating_stopped', this);
      }
    }

    if (DP.PRESET in dps && dps[DP.PRESET] !== 'boost') this.lastPreset = dps[DP.PRESET];

    // Boost can be started two ways: the hourglass timer (DP 120) or the app's boost
    // button, which only sets the preset to 'boost' and counts down DP 119.
    if (DP.BOOST in dps || DP.PRESET in dps || DP.BOOST_LEFT in dps) {
      const active = this.isBoostActive(this.dps);
      await this.setCap('repenic_boost', this.boostValue());
      if (this.isBoostActive(previous) && !active) this.homey.app.trigger('boost_finished', this);
    }

    if (DP.WINDOW_STATE in dps) {
      const open = dps[DP.WINDOW_STATE] !== 'closed';
      const was = this.getCapabilityValue('repenic_window_open');
      await this.setCap('repenic_window_open', open);
      if (was !== null && was !== open) this.homey.app.trigger(open ? 'window_opened' : 'window_closed', this);
      if (!['closed', 'open'].includes(dps[DP.WINDOW_STATE])) this.log(`New window state value: ${dps[DP.WINDOW_STATE]}`);
    }

    if (DP.FAULT in dps && previous[DP.FAULT] !== undefined && previous[DP.FAULT] !== dps[DP.FAULT]) {
      this.homey.app.trigger('fault_changed', this, { faults: this.faultText(dps[DP.FAULT]) });
    }

    if (DP.SCHEDULE in dps) {
      const mode = this.dps[DP.MODE] === 'cool' ? 'cool' : 'heat';
      this.schedules[mode] = dps[DP.SCHEDULE];
      await this.setStoreValue(`schedule_${mode}`, dps[DP.SCHEDULE]);
    }

    await this.syncSettings(dps);
  }

  async setCap(capability, value) {
    if (!this.hasCapability(capability)) return;
    if (this.getCapabilityValue(capability) !== value) {
      await this.setCapabilityValue(capability, value);
    }
  }

  async updateTargetRange() {
    const min = (this.dps[DP.LOWER_TEMP] ?? 50) / 10;
    const max = (this.dps[DP.UPPER_TEMP] ?? 350) / 10;
    const opts = this.getCapabilityOptions('target_temperature');
    if (opts.min !== min || opts.max !== max) {
      await this.setCapabilityOptions('target_temperature', { ...opts, min, max });
    }
  }

  faultText(bits) {
    const labels = FAULT_LABELS.filter((_, i) => bits & (1 << i));
    return labels.length ? `${labels.join(', ')} (${bits})` : this.homey.__('device.no_fault');
  }

  /** Mirror device-side values into the settings page (does not trigger onSettings). */
  async syncSettings(dps) {
    const current = this.getSettings();
    const update = {};
    for (const [setting, { dp, scale }] of Object.entries(SETTING_DPS)) {
      if (!(dp in dps)) continue;
      const value = toSetting(scale, dps[dp]);
      if (scale === 'enum' && !this.allowedValues(setting).includes(value)) {
        this.log(`Unknown value "${value}" for ${setting} (DP ${dp})`);
        continue;
      }
      if (current[setting] !== value) update[setting] = value;
    }
    if (DP.FAULT in dps) {
      const text = this.faultText(dps[DP.FAULT]);
      if (current.fault !== text) update.fault = text;
    }
    for (const [setting, mode] of [['schedule', 'heat'], ['schedule_cool', 'cool']]) {
      let text = this.homey.__('device.schedule_unknown');
      if (this.schedules[mode]) {
        try {
          text = Schedule.format(Schedule.decode(this.schedules[mode]));
        } catch (err) {
          text = String(err.message);
        }
      }
      if (current[setting] !== text) update[setting] = text;
    }
    const { [DP.SCHEDULE]: _ignored, ...rest } = this.dps;
    const raw = JSON.stringify(rest);
    if (current.raw_dps !== raw) update.raw_dps = raw;
    if (Object.keys(update).length) {
      await this.setSettings(update).catch(err => this.error('setSettings failed', err.message, update));
    }
  }

  /** Dropdown values of a setting, read from the driver manifest. */
  allowedValues(settingId) {
    if (!this.settingValues) {
      this.settingValues = {};
      const walk = items => items.forEach(item => {
        if (item.children) walk(item.children);
        if (item.type === 'dropdown') this.settingValues[item.id] = item.values.map(v => v.id);
      });
      walk(this.driver.manifest.settings || []);
    }
    return this.settingValues[settingId] || [];
  }

  /* ---------------- settings ---------------- */

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.some(k => ['ip', 'device_id', 'local_key'].includes(k))) {
      const { ip, device_id: id, local_key: key } = newSettings;
      if (String(key).length !== 16) throw new Error(this.homey.__('pair.key_length'));
      const test = new TuyaLocal({ id, key, ip });
      try {
        await test.getStatus();
      } finally {
        test.stop();
      }
      this.homey.setTimeout(() => this.startClient(), 500);
    }

    const dps = {};
    for (const key of changedKeys) {
      const map = SETTING_DPS[key];
      if (map) dps[map.dp] = toDp(map.scale, newSettings[key]);
    }
    if (Object.keys(dps).length) await this.send(dps);
  }

  /* ---------------- flow helpers ---------------- */

  async setMode(mode) {
    await this.send({ [DP.MODE]: mode });
    await this.setCap('repenic_mode', mode);
  }

  async setPreset(preset) {
    await this.send({ [DP.PRESET]: preset });
    await this.setCap('repenic_preset', preset);
  }

  isBoostActive(dps) {
    return dps[DP.PRESET] === 'boost' || (dps[DP.BOOST] !== undefined && dps[DP.BOOST] !== 'cancel');
  }

  /** Picker value for the boost capability: the timer, or the remaining time rounded up to 5 min. */
  boostValue() {
    const timer = this.dps[DP.BOOST];
    if (timer && timer !== 'cancel') return timer;
    if (this.dps[DP.PRESET] !== 'boost') return 'cancel';
    const left = Math.max(1, Number(this.dps[DP.BOOST_LEFT]) || 5);
    return `${Math.min(30, Math.ceil(left / 5) * 5)}min`;
  }

  async setBoost(value) {
    if (value === 'cancel') {
      // Stop both the timer and a boost started from the app, and return to the previous program.
      const dps = { [DP.BOOST]: 'cancel' };
      if (this.dps[DP.PRESET] === 'boost') dps[DP.PRESET] = this.lastPreset || 'manual';
      await this.send(dps);
    } else {
      await this.send({ [DP.BOOST]: value });
    }
    await this.setCap('repenic_boost', value);
  }

  async setChildLock(on) {
    await this.send({ [DP.CHILD_LOCK]: on });
    await this.setCap('repenic_child_lock', on);
  }

  async setWindowDetection(on) {
    await this.send({ [DP.WINDOW_CHECK]: on });
    await this.setCap('repenic_window_detection', on);
  }

  async setBacklight(which, level) {
    const dp = which === 'standby' ? DP.STANDBY_BACKLIGHT : DP.WORKING_BACKLIGHT;
    const value = Math.max(which === 'standby' ? 0 : 1, Math.min(100, Math.round(level)));
    await this.send({ [dp]: value });
  }

  async setSchedule(daySelection, programText) {
    const points = Schedule.parseDay(programText);
    const mode = this.dps[DP.MODE] === 'cool' ? 'cool' : 'heat';
    let days;
    if (this.schedules[mode]) {
      days = Schedule.decode(this.schedules[mode]);
    } else if (daySelection === 'all') {
      days = Array.from({ length: 7 }, () => points);
    } else {
      throw new Error(this.homey.__('device.schedule_needs_all'));
    }
    for (const d of Schedule.selectDays(daySelection)) days[d] = points;
    const encoded = Schedule.encode(days);
    await this.send({ [DP.SCHEDULE]: encoded });
    await this.onDps({ [DP.SCHEDULE]: encoded });
  }

  /* ---------------- lifecycle ---------------- */

  async onUninit() {
    if (this.client) this.client.stop();
  }

  async onDeleted() {
    if (this.client) this.client.stop();
  }

}

module.exports = ThermostatDevice;
