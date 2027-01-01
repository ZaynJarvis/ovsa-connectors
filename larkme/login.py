# SPDX-License-Identifier: AGPL-3.0
"""login.py STATE_DIR: sign in by QR code. SuperAgent shows the code."""
import json
import os
from pathlib import Path
import sys
import time

from connector import load_larkx

SCANNED, CANCELLED, FAILED = 2, 3, 4  # LarkAgentX QR_STATUS_NAMES


def login(state):
    larkx = load_larkx(state)
    deadline = time.monotonic() + 600
    while time.monotonic() < deadline:
        flow = larkx.QrLogin()
        print(json.dumps({"scan": flow.qr_content, "where": "飞书"}, ensure_ascii=False), flush=True)
        done, data = flow.wait(on_status=lambda status, step: status == SCANNED and print("已扫码，请在手机上确认", flush=True))
        if done:
            flow.finish(larkx.LarkAuth())
            return 0
        if ((data or {}).get("step_info") or {}).get("status") in (CANCELLED, FAILED):
            break
        # Feishu's code lasts about a minute: show a new one.
    print("登录已取消或超时", flush=True)
    return 1


if __name__ == '__main__':
    os._exit(login(Path(sys.argv[1]).resolve()))
