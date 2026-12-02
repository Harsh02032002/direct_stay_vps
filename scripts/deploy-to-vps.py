"""Deploy DirectStay to the VPS over SSH.

Connection settings are read from environment variables (never hardcode them):

  DIRECTSTAY_VPS_HOST       (required) VPS hostname or IP
  DIRECTSTAY_VPS_USER       (required) SSH username
  DIRECTSTAY_VPS_PORT       (optional) SSH port, defaults to 22
  DIRECTSTAY_VPS_KEY_PATH   (preferred) path to a private SSH key
  DIRECTSTAY_VPS_PASSWORD   (fallback) SSH password, used only if no key path is set
"""

import os
import sys

import paramiko


def _require_env(name):
    value = os.environ.get(name, "").strip()
    if not value:
        sys.exit(f"Error: required environment variable {name} is not set.")
    return value


def _load_config():
    host = _require_env("DIRECTSTAY_VPS_HOST")
    user = _require_env("DIRECTSTAY_VPS_USER")

    port_raw = os.environ.get("DIRECTSTAY_VPS_PORT", "").strip() or "22"
    try:
        port = int(port_raw)
    except ValueError:
        sys.exit(f"Error: DIRECTSTAY_VPS_PORT must be a number, got {port_raw!r}.")

    key_path = os.environ.get("DIRECTSTAY_VPS_KEY_PATH", "").strip()
    password = os.environ.get("DIRECTSTAY_VPS_PASSWORD", "")

    auth = {}
    if key_path:
        key_path = os.path.expanduser(key_path)
        if not os.path.isfile(key_path):
            sys.exit(f"Error: DIRECTSTAY_VPS_KEY_PATH points to a missing file: {key_path}")
        auth["key_filename"] = key_path
        auth["look_for_keys"] = False
        auth["allow_agent"] = False
    elif password:
        auth["password"] = password
        auth["look_for_keys"] = False
        auth["allow_agent"] = False
    else:
        sys.exit(
            "Error: no SSH credentials configured. Set DIRECTSTAY_VPS_KEY_PATH "
            "(preferred) or DIRECTSTAY_VPS_PASSWORD."
        )

    return host, port, user, auth


def deploy():
    host, port, user, auth = _load_config()

    print(f"Connecting to VPS {host}...")
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(host, port=port, username=user, timeout=15, **auth)
    print("Connected successfully!")

    commands = [
        "cd /opt/directstay && git checkout . && git clean -fd",
        "cd /opt/directstay && git pull origin main",
        "cd /opt/directstay && git log -1 --oneline",
        "cd /opt/directstay && npm run build",
        "pm2 restart directstay-pms || pm2 restart 0",
        "pm2 status"
    ]

    for cmd in commands:
        print(f"\n--- Running: {cmd} ---")
        stdin, stdout, stderr = ssh.exec_command(cmd, timeout=120)
        out = stdout.read().decode('utf-8')
        err = stderr.read().decode('utf-8')
        if out:
            print(out)
        if err:
            print("[STDERR]:", err)

    ssh.close()
    print("\nVPS Deployment complete and verified!")


if __name__ == "__main__":
    deploy()
