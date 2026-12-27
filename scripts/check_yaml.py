"""pnpm の複数文書 lockfile だけを例外にし、ほかの YAML の検査を保つ。"""

import subprocess
import sys


def main(filenames: list[str]) -> int:
    command = ["uvx", "--from", "pre-commit-hooks==6.0.0", "check-yaml"]
    # select_files.py が返す Git の相対パスだけを受け取り、例外をルートの lockfile に絞る。
    normal = [name for name in filenames if name != "pnpm-lock.yaml"]
    if normal:
        result = subprocess.run([*command, "--", *normal], check=False)
        if result.returncode:
            return result.returncode
    if "pnpm-lock.yaml" in filenames:
        return subprocess.run(
            [*command, "--allow-multiple-documents", "--", "pnpm-lock.yaml"], check=False
        ).returncode
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
