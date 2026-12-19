"""公開物とコミットの秘密・個人の語を、本文を出さずに検査する。"""

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import unicodedata
from pathlib import Path


class ValidationError(Exception):
    """値や本文を含まない、利用者へ表示できる設定エラー。"""


def git(*args: str) -> bytes:
    return subprocess.run(["git", *args], check=True, capture_output=True).stdout


def check_paths(names: list[bytes]) -> None:
    paths: dict[tuple[str, ...], tuple[str, ...]] = {}
    for name in names:
        parts = Path(os.fsdecode(name)).parts
        for length in range(1, len(parts) + 1):
            original = parts[:length]
            # ファイルだけでなく親ディレクトリも、macOS で区別が失われる組を拒否する。
            key = tuple(unicodedata.normalize("NFD", part).casefold() for part in original)
            if key in paths and paths[key] != original:
                raise ValidationError("公開コミットのパスを区別して保持できません。")
            paths[key] = original


def copy_distribution(source: Path, target: Path, terms: Path | None) -> None:
    if not source.is_dir():
        raise ValidationError("配布物のディレクトリがありません。")
    files = list(source.rglob("*"))
    if source.is_symlink() or any(file.is_symlink() for file in files):
        raise ValidationError("配布物にシンボリックリンクは置けません。")
    files = [file for file in files if file.is_file()]
    if not files:
        raise ValidationError("配布物が空です。")
    for file in files:
        if terms == file.resolve():
            raise ValidationError("配布物に語の一覧を含めないでください。")
        destination = target / file.relative_to(source)
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(file, destination)


def check_commit(root: Path, revision: str, lines: list[str] | None) -> int:
    # 最初に SHA を固定し、index や作業ツリーの内容を公開対象に混ぜない。
    commit = (
        git("rev-parse", "--verify", "--end-of-options", revision + "^{commit}").decode().strip()
    )
    with tempfile.TemporaryDirectory() as temporary:
        base = Path(temporary)
        source = base / "source"
        source.mkdir()
        entries = git("ls-tree", "-r", "-z", commit)
        records = [entry.split(b"\t", 1) for entry in entries.split(b"\0") if entry]
        check_paths([name for _, name in records])
        directories = {source}
        for metadata, name in records:
            mode, kind, object_id = metadata.split()
            # 外部ファイルや、別リポジトリの内容をビルドへ持ち込まない。
            if mode not in (b"100644", b"100755") or kind != b"blob":
                raise ValidationError("公開コミットにリンクやサブモジュールは置けません。")
            destination = source / os.fsdecode(name)
            try:
                parent = source
                for part in destination.relative_to(source).parts[:-1]:
                    parent /= part
                    if parent not in directories:
                        parent.mkdir()
                        directories.add(parent)
                # ほかのファイルシステム固有の同一視でも、先の blob を上書きしない。
                with destination.open("xb") as output:
                    output.write(git("cat-file", "blob", object_id.decode()))
            except FileExistsError:
                raise ValidationError("公開コミットのパスを区別して保持できません。") from None
        if scan(source, lines):
            return 1
        checkout = base / "checkout"
        git("clone", "--quiet", "--no-checkout", "--shared", str(root), str(checkout))
        git("-C", str(checkout), "checkout", "--quiet", "--detach", commit)
        home = base / "home"
        home.mkdir()
        build_env = {
            key: value
            for key, value in os.environ.items()
            if not key.startswith(
                (
                    "GIT_",
                    "MISE_",
                    "__MISE_",
                    "COREPACK_",
                    "PNPM_",
                    "NPM_",
                    "npm_",
                    "CLOUDFLARE_",
                    "CF_",
                    "ROADMAP_",
                )
            )
        }
        build_env.update(
            HOME=str(home),
            XDG_CONFIG_HOME=str(home / ".config"),
            XDG_DATA_HOME=str(home / ".local/share"),
            XDG_CACHE_HOME=str(home / ".cache"),
            XDG_STATE_HOME=str(home / ".local/state"),
            WRANGLER_SEND_METRICS="false",
        )
        # ビルドの診断にも値が入る可能性があるため、失敗時も出力を流さない。
        for command in (["pnpm", "install", "--frozen-lockfile"], ["pnpm", "build"]):
            subprocess.run(command, cwd=checkout, env=build_env, check=True, capture_output=True)
        distribution = base / "distribution"
        distribution.mkdir()
        copy_distribution(checkout / "dist/client", distribution, None)
        if scan(distribution, lines):
            return 1
        print(f"公開コミットと同じ SHA の配布物の検査に成功しました: {commit}")
        return 0


def scan(directory: Path, terms: list[str] | None) -> int:
    if terms is not None and any(
        word in str(file.relative_to(directory)) for file in directory.rglob("*") for word in terms
    ):
        print("パスの語の一覧の検査に失敗しました（検出内容は表示しません）。", file=sys.stderr)
        return 1
    # 利用者の設定や無視ファイルで、公開前の検査を意図せず弱めない。
    env = {k: v for k, v in os.environ.items() if not k.startswith("GITLEAKS_")}
    with tempfile.TemporaryDirectory() as settings:
        config = Path(settings) / "gitleaks.toml"
        config.write_text("[extend]\nuseDefault = true\n")
        result = subprocess.run(
            [
                "gitleaks",
                "dir",
                str(directory),
                "--config",
                str(config),
                "--gitleaks-ignore-path",
                settings,
                "--ignore-gitleaks-allow",
                "--redact=100",
                "--no-banner",
                "--no-color",
            ],
            env=env,
            capture_output=True,
        )
    if result.returncode:
        print("gitleaks の検査に失敗しました（検出内容は表示しません）。", file=sys.stderr)
        return 1
    if terms is not None:
        with tempfile.TemporaryDirectory() as settings:
            patterns = Path(settings) / "terms.txt"
            # CRLF の一覧でも CR が語の一部にならないよう、検証した内容を LF に揃える。
            patterns.write_text("\n".join(terms) + "\n", encoding="utf-8")
            # grep の一致行・エラーには本文や個人のファイル名が含まれるため、出力しない。
            for file in directory.rglob("*"):
                if file.is_file():
                    result = subprocess.run(
                        ["grep", "-a", "-F", "-q", "-f", str(patterns), "--", str(file)],
                        capture_output=True,
                    )
                    if result.returncode != 1:
                        print(
                            "語の一覧の検査に失敗しました（検出内容は表示しません）。",
                            file=sys.stderr,
                        )
                        return 1
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--staged", action="store_true", help="コミットする内容を検査")
    mode.add_argument(
        "--tracked", action="store_true", help="index の全ファイルを検査（語一覧必須）"
    )
    mode.add_argument("--directory", type=Path, help="ビルドした配布物を検査（語一覧必須）")
    mode.add_argument(
        "--commit", help="公開するコミットと同じ SHA の隔離ビルドを検査（語一覧必須）"
    )
    parser.add_argument("--terms-file", type=Path, help="git 管理外の公開前検査用の語一覧")
    args = parser.parse_args(argv)
    try:
        root = Path(git("rev-parse", "--show-toplevel").decode().strip())
        source = args.directory.resolve() if args.directory else None
        terms_value = args.terms_file or os.environ.get("ROADMAP_PRIVATE_TERMS_FILE")
        terms = Path(terms_value).resolve() if terms_value else None
        lines = None
        if terms is None and not args.staged:
            raise ValidationError("公開前は ROADMAP_PRIVATE_TERMS_FILE に語の一覧が必要です。")
        if terms is not None:
            lines = terms.read_text(encoding="utf-8").splitlines()
            if not lines or any(
                not line.strip() or line != line.strip() or "\0" in line or "\ufeff" in line
                for line in lines
            ):
                raise ValidationError(
                    "語の一覧は BOM・空行・前後空白のない、1 行 1 語のファイルにしてください。"
                )
            if terms.is_relative_to(root):
                tracked = git("-C", str(root), "ls-files", "-z", "--", str(terms.relative_to(root)))
                if tracked:
                    raise ValidationError("語の一覧は git 管理外に置いてください。")
        elif args.staged:
            print(
                "語の一覧は未設定です。公開前は一覧を指定して全ファイルと配布物を検査してください。"
            )

        os.chdir(root)
        if args.commit is not None:
            return check_commit(root, args.commit, lines)
        # index の内容を写すので、未ステージの変更で検査をすり抜けない。
        # ファイル名による gitleaks の規則も使うため、相対パスを保つ。ツールの出力は表示しない。
        with tempfile.TemporaryDirectory() as temporary:
            target = Path(temporary)
            if source is not None:
                copy_distribution(source, target, terms)
            else:
                names = (
                    git("ls-files", "-z")
                    if args.tracked
                    else git("diff", "--cached", "--name-only", "--diff-filter=ACMRT", "-z")
                )
                for name in filter(None, names.split(b"\0")):
                    filename = os.fsdecode(name)
                    destination = target / filename
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    destination.write_bytes(git("show", ":0:" + filename))
            return scan(target, lines)
    except ValidationError as error:
        print(str(error), file=sys.stderr)
        return 1
    except (OSError, ValueError, subprocess.CalledProcessError):
        # 例外には値やファイル名が入る可能性があるため、内容を出さない。
        print(
            "公開の検査を実行できません。ツール、対象、語一覧の設定を確認してください。",
            file=sys.stderr,
        )
        return 1


if __name__ == "__main__":
    sys.exit(main())
