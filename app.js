'use strict';

const Homey = require('homey');

class RepenicApp extends Homey.App {

  async onInit() {
    const { flow } = this.homey;

    // Device trigger cards, fired from the device via this.trigger().
    this.triggers = {};
    for (const id of ['heating_started', 'heating_stopped', 'window_opened', 'window_closed',
      'mode_changed', 'preset_changed', 'work_state_changed', 'boost_finished', 'fault_changed']) {
      this.triggers[id] = flow.getDeviceTriggerCard(id);
    }

    const cap = (device, capability) => device.getCapabilityValue(capability);

    flow.getConditionCard('is_heating').registerRunListener(({ device }) => cap(device, 'repenic_heating') === true);
    flow.getConditionCard('mode_is').registerRunListener(({ device, mode }) => cap(device, 'repenic_mode') === mode);
    flow.getConditionCard('preset_is').registerRunListener(({ device, preset }) => cap(device, 'repenic_preset') === preset);
    flow.getConditionCard('boost_active').registerRunListener(({ device }) => {
      const boost = cap(device, 'repenic_boost');
      return Boolean(boost) && boost !== 'cancel';
    });
    flow.getConditionCard('window_is_open').registerRunListener(({ device }) => cap(device, 'repenic_window_open') === true);
    flow.getConditionCard('child_lock_on').registerRunListener(({ device }) => cap(device, 'repenic_child_lock') === true);

    flow.getActionCard('set_preset').registerRunListener(({ device, preset }) => device.setPreset(preset));
    flow.getActionCard('set_mode').registerRunListener(({ device, mode }) => device.setMode(mode));
    flow.getActionCard('start_boost').registerRunListener(({ device, duration }) => device.setBoost(duration));
    flow.getActionCard('stop_boost').registerRunListener(({ device }) => device.setBoost('cancel'));
    flow.getActionCard('set_child_lock').registerRunListener(({ device, state }) => device.setChildLock(state === 'on'));
    flow.getActionCard('set_window_detection')
      .registerRunListener(({ device, state }) => device.setWindowDetection(state === 'on'));
    flow.getActionCard('set_backlight').registerRunListener(({ device, which, level }) => device.setBacklight(which, level));
    flow.getActionCard('set_schedule').registerRunListener(({ device, days, program }) => device.setSchedule(days, program));

    this.log('Repenic Local started');
  }

  trigger(id, device, tokens = {}) {
    const card = this.triggers[id];
    if (!card) return;
    card.trigger(device, tokens).catch(this.error);
  }

}

module.exports = RepenicApp;
