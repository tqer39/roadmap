# /// script
# requires-python = ">=3.12"
# dependencies = ["identify==2.6.20"]
# ///
"""pre-commit が選んだのと同じファイルで、コマンドを動かす。

lefthook の glob はファイルを glob で選ぶので、pre-commit の types（identify のタグ）や
files・exclude の正規表現とは選ぶファイルが変わる。ここで pre-commit と同じ規則で選び直す。

候補は lefthook の {staged_files} で受け取る（`lefthook run --all-files` のときは全ファイルになる）。
lefthook は名前の前後の空白を落とすので、git の一覧（NUL 区切り）と突き合わせて元の名前に戻す。

使い方:
    select_files.py [--types TAG]... [--files REGEX] [--exclude REGEX] [--no-filenames]
        -- COMMAND [ARG]... -- CANDIDATE...

--stage-fixed は lefthook の stage_fixed の代わり。lefthook の stage_fixed は glob で絞ったファイルを
stage するが、glob では拡張子のない Python のスクリプトを選べない。ここで選んだファイルのうち、
コマンドが書き換えたものだけを stage する。
"""

import argparse
import hashlib
import os
import re
import subprocess
import sys

from identify import identify


def git_names(*command: str) -> list[str]:
    """git が NUL 区切りで出すファイル名を、git が持つとおりに返す。"""
    output = subprocess.run(command, check=True, capture_output=True).stdout
    return [os.fsdecode(name) for name in output.split(b"\0") if name]


def tracked_files() -> list[str]:
    """index にあるファイル名を返す（ステージ済みの新しいファイルも含む）。"""
    return git_names("git", "ls-files", "-z")


def select(candidates: list[str], types: list[str], files: str, exclude: str) -> list[str]:
    """pre-commit がフックに渡すファイルを、候補の中から選ぶ。"""
    wanted = set(candidates)
    include_re = re.compile(files)
    exclude_re = re.compile(exclude)
    required = set(types)
    selected = []
    for filename in tracked_files():
        if filename not in wanted and filename.strip() not in wanted:
            continue
        if not include_re.search(filename) or exclude_re.search(filename):
            continue
        try:
            tags = identify.tags_from_path(filename)
        except ValueError:
            # 実体がないときは、pre-commit と同じくファイル名だけで判定する
            tags = identify.tags_from_filename(filename)
        if required <= tags:
            selected.append(filename)
    return selected


def digest(filename: str) -> str | None:
    """ファイルの中身のハッシュ。読めないときは None。"""
    try:
        with open(filename, "rb") as file:
            return hashlib.sha256(file.read()).hexdigest()
    except OSError:
        return None


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    # pre-commit の既定値と同じ
    parser.add_argument("--types", action="append", default=["file"])
    parser.add_argument("--files", default="")
    parser.add_argument("--exclude", default="^$")
    # pre-commit の pass_filenames: false。1 つでも選ばれたら、ファイル名を付けずに 1 回だけ動かす
    parser.add_argument("--no-filenames", action="store_true")
    # コマンドが成功したら、書き換えたファイルを stage する（ruff の自動修正をコミットに取り込む）
    parser.add_argument("--stage-fixed", action="store_true")
    parser.add_argument("rest", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)

    rest = args.rest[1:] if args.rest[:1] == ["--"] else args.rest
    if "--" not in rest or rest.index("--") == 0:
        parser.error("usage: ... -- COMMAND [ARG]... -- CANDIDATE...")
    split = rest.index("--")
    command, candidates = rest[:split], rest[split + 1 :]

    selected = select(candidates, args.types, args.files, args.exclude)
    if not selected:
        return 0
    # uv run --script が設定する、この script 用の仮想環境を子に引き継がない（uv run が警告を出す）
    before = {filename: digest(filename) for filename in selected} if args.stage_fixed else {}
    env = {key: value for key, value in os.environ.items() if key != "VIRTUAL_ENV"}
    returncode = subprocess.run(
        command if args.no_filenames else [*command, *selected], check=False, env=env
    ).returncode
    if args.stage_fixed and returncode == 0:
        # --all-files で動かしたときに、stage していない作業まで stage しない
        staged = set(git_names("git", "diff", "--cached", "--name-only", "-z"))
        fixed = [
            filename
            for filename in selected
            if filename in staged and digest(filename) != before[filename]
        ]
        if fixed:
            subprocess.run(("git", "add", "--", *fixed), check=True)
    # シグナルで終わると負の値になり、成功と区別できなくなる
    return 128 - returncode if returncode < 0 else returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
