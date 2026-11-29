"""Fetch Tuya device IDs + local keys via the Smart Life / Tuya Smart "User Code + QR" login.

Same login method that Home Assistant and the Homey Tuya app use; no Tuya developer
account is needed. Run once; the local key stays valid until the device is re-paired.

Usage:  .venv/bin/python get_local_key.py <USER_CODE>
"""
import json
import subprocess
import sys
import time
from pathlib import Path

import qrcode
from tuya_sharing import LoginControl, Manager

CLIENT_ID = "HA_3y9q4ak7g4ephrvke"
SCHEMA = "haauthorize"
HERE = Path(__file__).resolve().parent
OUT_JSON = HERE / "tuya_devices.json"
QR_PNG = HERE / "tuya_login_qr.png"


def main() -> None:
    user_code = sys.argv[1] if len(sys.argv) > 1 else input("User Code: ").strip()
    login = LoginControl()

    resp = login.qr_code(CLIENT_ID, SCHEMA, user_code)
    if not resp.get("success"):
        sys.exit(f"QR code request failed: {resp.get('msg') or resp}")
    token = resp["result"]["qrcode"]
    content = f"tuyaSmart--qrLogin?token={token}"

    qr = qrcode.QRCode(border=2)
    qr.add_data(content)
    qr.make()
    qr.print_ascii(invert=True)
    qr.make_image().save(QR_PNG)
    subprocess.run(["open", str(QR_PNG)], check=False)
    print("\nScan this QR with the Smart Life / Tuya Smart app (Me tab -> scan icon top right)")
    print("and confirm the login. Waiting...\n")

    info = None
    for _ in range(240):  # ~2 minutes
        ok, info = login.login_result(token, CLIENT_ID, user_code)
        if ok:
            break
        time.sleep(0.5)
    else:
        sys.exit("Timed out waiting for the QR scan.")
    QR_PNG.unlink(missing_ok=True)

    manager = Manager(CLIENT_ID, user_code, info["terminal_id"], info["endpoint"], info, None)
    manager.update_device_cache()

    devices = []
    for d in manager.device_map.values():
        dev = {
            "name": d.name,
            "id": d.id,
            "local_key": d.local_key,
            "category": d.category,
            "product_id": d.product_id,
            "product_name": d.product_name,
            "online": d.online,
            "public_ip": d.ip,
            "status": d.status,
            "dp_map": {
                str(dp): {"code": s.get("status_code"), "type": s.get("config_item", {}).get("valueType"),
                          "values": s.get("config_item", {}).get("valueDesc")}
                for dp, s in (d.local_strategy or {}).items()
            },
            "functions": {k: {"type": f.type, "values": f.values} for k, f in d.function.items()},
            "status_range": {k: {"type": s.type, "values": s.values} for k, s in d.status_range.items()},
        }
        devices.append(dev)
        print(f"{d.name:30} id={d.id}  local_key={d.local_key}  category={d.category}")

    OUT_JSON.write_text(json.dumps(devices, indent=2, ensure_ascii=False, default=str))
    print(f"\nSaved {len(devices)} device(s) to {OUT_JSON}")


if __name__ == "__main__":
    main()
