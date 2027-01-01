# SPDX-License-Identifier: AGPL-3.0
"""Install LarkAgentX and its dependencies next to this program."""
from pathlib import Path
import subprocess
import sys
import tempfile

PIN = '97ad48e69e34bd8c78ee30f795b7c3759dd81659'
ROOT = Path(__file__).resolve().parent


def install():
    build = ROOT / '.runtime'
    if build.exists():
        return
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
        subprocess.run([sys.executable, '-m', 'pip', 'install', '--quiet', '--disable-pip-version-check',
                        '--target', str(work / 'deps'), '-r', str(source / 'requirements.txt')], check=True)
        work.rename(build)


if __name__ == '__main__':
    install()
