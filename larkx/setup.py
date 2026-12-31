# SPDX-License-Identifier: AGPL-3.0
"""Install dependencies next to this revision. Keep the sign-in separate."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

PIN = '97ad48e69e34bd8c78ee30f795b7c3759dd81659'
ROOT = Path(__file__).resolve().parent


def install(state):
    os.umask(0o077)
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    build = ROOT / '.runtime'
    if not build.exists():
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            work = Path(tmp) / 'build'
            source = work / 'LarkAgentX'
            source.mkdir(parents=True)
            def git(*args):
                return subprocess.check_output(['git', '-C', str(source), *args], text=True).strip()
            git('init', '-q')
            git('fetch', '-q', '--depth=1', 'https://github.com/cv-cat/LarkAgentX.git', PIN)
            if git('rev-parse', 'FETCH_HEAD') != PIN:
                raise SystemExit('unexpected dependency commit')
            git('checkout', '-q', '--detach', PIN)
            subprocess.run([sys.executable, '-m', 'pip', 'install', '--disable-pip-version-check',
                            '--target', str(work / 'deps'), '-r', str(source / 'requirements.txt')], check=True)
            work.rename(build)
    if not (state / 'credentials.json').is_file() or '--login' in sys.argv[2:]:
        subprocess.run([sys.executable, str(ROOT / 'connector.py'), str(state), 'login'], check=True)


if __name__ == '__main__':
    install(Path(sys.argv[1]).resolve())
