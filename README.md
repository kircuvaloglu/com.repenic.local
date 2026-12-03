# Repenic Local for Homey

Local control of the **Repenic WiFi Thermostat** (Tuya based, item no. RT-FTWF01) on **Homey Pro**, with no Tuya cloud in the loop.

The thermostat speaks Tuya's local protocol **3.5** on TCP port 6668. This app holds an encrypted connection to it using the device's **local key**, so commands and status updates stay on your network, react in about a second and keep working without internet. Smart Life keeps working alongside it.

> Unofficial community app. Not affiliated with or endorsed by Repenic or Tuya. Use at your own risk.

## Features

| In Homey | Details |
| --- | --- |
| Thermostat | On/off, target temperature (0.5 °C steps), room temperature, humidity |
| Program | Manual, Week program, ECO, Boost (each keeps its own setpoint) |
| Working mode | Heat, Cool (each keeps its own setpoint and week program) |
| Status | Idle, Heating, Cooling, Switching |
| Boost | 5–30 min with minutes remaining |
| Window | Open window detection toggle, window open sensor |
| Child lock | Toggle |
| Settings (two-way) | Equipment type, sensor (air / floor / air + floor), temperature correction, max heat / min cool temperature, frost protection, screen timeout, working / standby brightness |
| Diagnostics | Decoded week programs (heat and cool), fault flags, raw data points |
| Flow cards | 9 triggers, 6 conditions, 8 actions, including *Set week program* and *Start boost* |

The thermostat's IP is found automatically: if it changes, the app scans the subnet and reconnects to the device that accepts its key.

## Requirements

- Homey Pro (2023 or later), on the same network as the thermostat
- The thermostat paired in the Smart Life or Tuya Smart app

## Install

The app is not in the Homey App Store. Install it from source with the [Homey CLI](https://apps.developer.homey.app/the-basics/getting-started/homey-cli):

```bash
git clone https://github.com/kircuvaloglu/com.repenic.local.git
cd com.repenic.local
npm install
homey login
homey app install
```

## Adding the thermostat

Give the thermostat a fixed IP in your router first. Then in Homey: **Devices → + → Repenic Local → WiFi Thermostat**.

**With Smart Life (recommended).** Enter your Smart Life *User Code* (Me → settings → Account and Security → User Code) and scan the QR code with the Smart Life app. Homey reads the local key once and finds the thermostat on your network. After that the cloud is not used.

**Manually.** Choose *Enter IP, device ID and local key manually*. To get the device ID and local key on a computer:

```bash
python3 -m venv .venv
.venv/bin/pip install tuya-device-sharing-sdk cryptography "qrcode[pil]"
.venv/bin/python get_local_key.py <USER_CODE>
```

This uses the same user code + QR login and writes `tuya_devices.json` (keep it private, it contains your keys). No Tuya developer account is needed.

If the thermostat is ever re-paired in Smart Life its local key changes. Use **Repair** on the device in Homey to read the new key without removing the device.

## Wiring note

The output (L' / N') is **switched 230 V**, not a volt-free contact. It drives a heating mat or 230 V valve actuators directly. Maximum load: **16 A (3680 W) for electric underfloor heating, 3 A for water underfloor heating**. Check with Repenic before using it to control a boiler. Normally open (NO) and normally closed (NC) actuators both connect to L' / N': choose the type on the thermostat under **Installer → Valve type** (hold the screen for 5 s to open the menu). This setting is not exposed over WiFi. If no floor or external sensor is connected, set those sensor types to *Not wired* in the same menu. Wiring must be done by a qualified electrician.

## Data points

Decoded on a live unit. Values marked ×10 are tenths of °C.

| DP | Meaning | Values |
| --- | --- | --- |
| 1 | Power | true / false |
| 2 | Target temperature ×10 | per mode and per program |
| 3 | Room temperature ×10 | read only |
| 4 | Working mode | heat, cool |
| 5 | Status | idle, heating, cooling, pending |
| 9 | Child lock | true / false |
| 10 | Power (W) | read only |
| 11 | Fault bitmap | power, other, module, internal sensor, floor sensor, air sensor, overheat, overcurrent |
| 12 | Display unit | c, f |
| 15 / 16 | Effective setpoint max / min ×10 | follows DP 166 / 170 and the mode |
| 19 | Temperature correction ×10 | −100 to 100 |
| 28 | Week program of the active mode | base64, 7 days × 6 points × [hour, minute, temp ×10 (uint16)] |
| 102 | Frost protection ×10 | 50–100 |
| 104 | Open window detection | true / false |
| 107 | Sensor | internal, floor, internal_floor |
| 111 | Program | manual, program, eco, boost |
| 112 | Window state | closed / open |
| 119 | Boost minutes left | |
| 120 | Boost timer | cancel, 5min … 30min |
| 121 | Humidity % | read only |
| 122 / 124 | Working / standby brightness % | 0–100 |
| 125 | Screen timeout | permanent, 10s, 30s, 60s |
| 148 | Equipment type | water, electric |
| 166 / 170 | Max heat / min cool temperature ×10 | |

The week program (DP 28) is only reported when it changes, for example on a heat/cool switch.

## Project layout

| Path | Purpose |
| --- | --- |
| `lib/TuyaLocal.js` | Tuya local protocol 3.5 client (session key negotiation, AES-128-GCM, persistent connection) |
| `lib/TuyaCloud.js` | One-time user code + QR login to read local keys |
| `lib/discover.js` | Finds the thermostat's IP by scanning the subnet and checking its key |
| `lib/schedule.js` | Week program encoder / decoder |
| `drivers/thermostat/` | Homey driver, device, pairing and repair views |
| `tools/monitor.js` | Logs every data point change, handy for decoding other models |
| `get_local_key.py` | Reads device IDs and local keys from the command line |

## Credits

Protocol details were cross-checked against [tinytuya](https://github.com/jasonacox/tinytuya) and Tuya's [tuya-device-sharing-sdk](https://github.com/tuya/tuya-device-sharing-sdk).

## License

[MIT](LICENSE)
