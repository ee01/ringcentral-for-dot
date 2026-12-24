import os
import plistlib
import subprocess
import sys
from pathlib import Path


LABEL = "com.ringcentral.chat-bridge"
ROOT = Path(__file__).resolve().parent
HOME = Path.home()
CONFIG = HOME / ".config" / "chat-bridge"
PLIST = HOME / "Library" / "LaunchAgents" / (LABEL + ".plist")

CONFIG_TEXT = """CHAT_ENABLED=true
TRANSPORT=poll
POLL_SECONDS=5
BIND_HOST=127.0.0.1
BIND_PORT=8787
READ_VOICE_CREDENTIALS=true
CHAT_TARGET_EXTENSION=121
CHAT_MIRROR_SENDER_NAME=
CHAT_MIRROR_AS_TARGET=false
CHAT_MIRROR_IDENTITY=service_attributed
PUBLIC_BASE_URL=
WEBHOOK_ROUTE=
WEBHOOK_VERIFICATION_TOKEN=
"""


def write_private(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    os.chmod(path, 0o600)


def ensure_config() -> None:
    os.chmod(CONFIG, 0o700) if CONFIG.exists() else CONFIG.mkdir(mode=0o700)
    os.chmod(CONFIG, 0o700)
    config_path = CONFIG / "config"
    if not config_path.exists():
        write_private(config_path, CONFIG_TEXT)
    credentials = CONFIG / "credentials"
    if not credentials.exists():
        token = subprocess.check_output([sys.executable, str(ROOT / "bridge.py"), "token"], text=True).strip()
        write_private(credentials, "CHAT_LOCAL_TOKEN=%s\n" % token)
    else:
        os.chmod(credentials, 0o600)


def install_agent() -> None:
    logs = ROOT / "logs"
    logs.mkdir(exist_ok=True)
    payload = {
        "Label": LABEL,
        "ProgramArguments": [sys.executable, str(ROOT / "bridge.py")],
        "WorkingDirectory": str(ROOT),
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 10,
        "StandardOutPath": str(logs / "stdout.log"),
        "StandardErrorPath": str(logs / "stderr.log"),
        "EnvironmentVariables": {"CHAT_CONFIG_DIR": str(CONFIG), "HOME": str(HOME)},
    }
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    PLIST.write_bytes(plistlib.dumps(payload))
    uid = os.getuid()
    domain = "gui/%s" % uid
    target = "%s/%s" % (domain, LABEL)
    subprocess.run(["launchctl", "bootout", target], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    subprocess.run(["launchctl", "bootstrap", domain, str(PLIST)], check=True)
    subprocess.run(["launchctl", "enable", target], check=False)
    subprocess.run(["launchctl", "kickstart", "-k", target], check=False)


def main() -> None:
    voice_credentials = HOME / ".config" / "voice-bridge" / "credentials"
    before = voice_credentials.stat().st_mtime if voice_credentials.exists() else None
    ensure_config()
    install_agent()
    after = voice_credentials.stat().st_mtime if voice_credentials.exists() else None
    if before != after:
        raise SystemExit("voice credentials mtime changed")
    print("installed")


if __name__ == "__main__":
    main()
