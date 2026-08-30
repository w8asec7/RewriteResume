#!/usr/bin/env python3
"""One-time: move a plaintext password from extension/credentials.js into the OS keychain.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend import profile_store, secrets  # noqa: E402

CRED_JS = ROOT / "extension" / "credentials.js"
PATTERN = re.compile(r'LOGIN_PASSWORD\s*=\s*"([^"]*)"')


def main() -> int:
    if not CRED_JS.exists():
        print("No extension/credentials.js — nothing to migrate.")
        return 0
    m = PATTERN.search(CRED_JS.read_text(encoding="utf-8"))
    if not m or not m.group(1).strip():
        print("credentials.js has no password — nothing to migrate.")
        return 0
    pw = m.group(1).strip()
    profile = profile_store.load()
    acct = secrets.login_account(profile)
    if secrets.login_password(profile):
        print(f"Keychain already has a login password for {acct!r} — skipping migrate.")
    else:
        if not secrets.set_secret(secrets.SERVICE_LOGIN, acct, pw):
            print("Failed to store password in OS keychain. Set RR_LOGIN_PASSWORD instead.", file=sys.stderr)
            return 1
        print(f"Stored job-site password in {secrets.backend_name()} for {acct!r}.")
    CRED_JS.write_text(
        "// Deprecated — password is in your OS keychain. Set at http://127.0.0.1:8765/app/ → Login.\n"
        'const LOGIN_PASSWORD = "";\n',
        encoding="utf-8",
    )
    print("Cleared extension/credentials.js.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
