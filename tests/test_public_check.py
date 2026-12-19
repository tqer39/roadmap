"""公開前の検査を架空の語とダミーの秘密だけで確かめる。"""

import json
import os
import shlex
import subprocess
import sys
import tomllib
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/check_public.py"


@pytest.fixture
def repository(tmp_path, monkeypatch):
    # pre-commit が渡す index などを、テスト用の別リポジトリへ引き継がない。
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    return repo


def run_check(repo, *args, terms=None):
    env = {k: v for k, v in os.environ.items() if k != "ROADMAP_PRIVATE_TERMS_FILE"}
    if terms is not None:
        env["ROADMAP_PRIVATE_TERMS_FILE"] = str(terms)
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        cwd=repo,
        env=env,
        capture_output=True,
        text=True,
    )


def stage(repo, name, content):
    (repo / name).write_text(content)
    subprocess.run(["git", "add", "--", name], cwd=repo, check=True)


def test_terms_file_argument_overrides_environment_and_still_rejects_matches(repository, tmp_path):
    terms = tmp_path / "terms.txt"
    terms.write_text("PRIVATE_FAKE_MARKER\n", encoding="utf-8")
    stage(repository, "public.txt", "ordinary text\n")
    result = run_check(
        repository, "--terms-file", str(terms), "--tracked", terms=tmp_path / "missing"
    )
    assert result.returncode == 0, result.stderr
    stage(repository, "public.txt", "PRIVATE_FAKE_MARKER\n")
    result = run_check(repository, "--terms-file", str(terms), "--tracked")
    assert result.returncode != 0
    assert "PRIVATE_FAKE_MARKER" not in result.stdout + result.stderr


def commit(repo):
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=テスト",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-qm",
            "テスト用の公開候補",
        ],
        cwd=repo,
        check=True,
    )
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()


@pytest.fixture
def isolated_build(tmp_path, monkeypatch):
    commands = tmp_path / "bin"
    commands.mkdir()
    pnpm = commands / "pnpm"
    record = tmp_path / "build-record"
    settings = tmp_path / "build-env.json"
    settings.write_text("{}")
    pnpm.write_text(
        f"#!{sys.executable}\n"
        "import json, os, pathlib, subprocess, sys\n"
        f"settings = json.loads(pathlib.Path({str(settings)!r}).read_text())\n"
        f"assert pathlib.Path.home() != pathlib.Path({str(Path.home())!r})\n"
        "assert not {'CLOUDFLARE_API_TOKEN', 'GH_TOKEN', 'OP_SERVICE_ACCOUNT_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS', 'UNLISTED_FAKE_SECRET'} & os.environ.keys()\n"
        "if sys.argv[1:] == ['install', '--frozen-lockfile']:\n"
        "    sys.exit(0)\n"
        "assert sys.argv[1:] == ['build']\n"
        "assert not pathlib.Path('untracked.txt').exists()\n"
        "assert not pathlib.Path('dist/client').exists()\n"
        "sha = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()\n"
        f"pathlib.Path({str(record)!r}).write_text(sha + '\\n' + str(pathlib.Path.cwd()))\n"
        "if settings.get('fail'):\n"
        "    print(settings['word'], file=sys.stderr)\n"
        "    sys.exit(1)\n"
        "pathlib.Path('dist/client').mkdir(parents=True)\n"
        "pathlib.Path('dist/client/app.js').write_text(\n"
        "    settings.get('word', pathlib.Path('build.txt').read_text()))\n"
    )
    pnpm.chmod(0o755)
    monkeypatch.setenv("PATH", str(commands) + os.pathsep + os.environ["PATH"])
    for key in (
        "CLOUDFLARE_API_TOKEN",
        "GH_TOKEN",
        "OP_SERVICE_ACCOUNT_TOKEN",
        "AWS_SECRET_ACCESS_KEY",
        "NODE_OPTIONS",
        "UNLISTED_FAKE_SECRET",
    ):
        monkeypatch.setenv(key, "fake-do-not-use")
    terms = tmp_path / "terms.txt"
    terms.write_text("架空の非公開語\n")
    return terms, record


def test_commit_scan_ignores_cleaned_index_and_worktree(repository, isolated_build):
    terms, record = isolated_build
    stage(repository, "build.txt", "架空の非公開語")
    revision = commit(repository)
    stage(repository, "build.txt", "安全な内容")
    result = run_check(repository, "--commit", revision, terms=terms)
    assert result.returncode == 1
    assert "架空の非公開語" not in result.stdout + result.stderr
    assert not record.exists()


def test_commit_build_uses_same_sha_without_local_inputs(repository, isolated_build):
    terms, record = isolated_build
    stage(repository, "build.txt", "安全な内容")
    revision = commit(repository)
    stage(repository, "build.txt", "架空の非公開語")
    commit(repository)
    stage(repository, "build.txt", "架空の非公開語 index の変更")
    (repository / "build.txt").write_text("別の未ステージの内容")
    (repository / "untracked.txt").write_text("架空の非公開語")
    assets = repository / "dist/client"
    assets.mkdir(parents=True)
    (assets / "app.js").write_text("架空の非公開語")
    result = run_check(repository, "--commit", revision, terms=terms)
    assert result.returncode == 0, result.stderr
    assert revision in result.stdout
    built_sha, checkout = record.read_text().splitlines()
    assert built_sha == revision
    assert Path(checkout) != repository
    assert not Path(checkout).exists()
    assert (assets / "app.js").read_text() == "架空の非公開語"
    assert (repository / "build.txt").read_text() == "別の未ステージの内容"


@pytest.mark.parametrize("build_fail", [False, True])
def test_commit_rejects_private_bundle_and_build_failure(
    repository, isolated_build, monkeypatch, build_fail
):
    terms, record = isolated_build
    stage(repository, "build.txt", "安全な内容")
    revision = commit(repository)
    (record.parent / "build-env.json").write_text(
        json.dumps({"word": "架空の非公開語", "fail": build_fail})
    )
    result = run_check(repository, "--commit", revision, terms=terms)
    assert result.returncode == 1
    assert "架空の非公開語" not in result.stdout + result.stderr
    assert not Path(record.read_text().splitlines()[1]).exists()


def test_commit_rejects_invalid_revision_missing_terms_and_links(repository, isolated_build):
    terms, record = isolated_build
    stage(repository, "build.txt", "安全な内容")
    revision = commit(repository)
    assert run_check(repository, "--commit", revision).returncode == 1
    assert run_check(repository, "--commit", "not-a-commit", terms=terms).returncode == 1
    assert run_check(repository, "--commit", "", terms=terms).returncode == 1
    (repository / "link").symlink_to("build.txt")
    subprocess.run(["git", "add", "--", "link"], cwd=repository, check=True)
    revision = commit(repository)
    result = run_check(repository, "--commit", revision, terms=terms)
    assert result.returncode == 1
    assert "リンクやサブモジュール" in result.stderr
    assert not record.exists()


@pytest.mark.parametrize(
    "names",
    [
        ("Example.txt", "example.txt"),
        ("Directory/first.txt", "directory/second.txt"),
        ("Example", "example/child.txt"),
        ("caf\u00e9.txt", "cafe\u0301.txt"),
        ("caf\u00e9/first.txt", "cafe\u0301/second.txt"),
    ],
)
def test_commit_rejects_paths_that_cannot_be_preserved(repository, isolated_build, names):
    terms, record = isolated_build
    # macOS 版 Git の入力名の合成も止め、正規化が異なる名前をそのまま木に残す。
    subprocess.run(["git", "config", "core.precomposeunicode", "false"], cwd=repository, check=True)
    stage(repository, "build.txt", "安全な内容")
    # 作業ツリーに置くと macOS が同一視するので、異なる blob を Git の木へ直接入れる。
    for number, name in enumerate(names):
        object_id = (
            subprocess.check_output(
                ["git", "hash-object", "-w", "--stdin"],
                cwd=repository,
                input=f"安全なテキスト {number}".encode(),
            )
            .decode()
            .strip()
        )
        subprocess.run(
            [
                "git",
                "-c",
                "core.ignorecase=false",
                "update-index",
                "--add",
                "--cacheinfo",
                f"100644,{object_id},{name}",
            ],
            cwd=repository,
            check=True,
        )
    tree = subprocess.check_output(["git", "write-tree"], cwd=repository, text=True).strip()
    revision = subprocess.check_output(
        [
            "git",
            "-c",
            "user.name=テスト",
            "-c",
            "user.email=test@example.invalid",
            "commit-tree",
            tree,
        ],
        cwd=repository,
        input="パス衝突の回帰\n",
        text=True,
    ).strip()
    paths = (
        subprocess.check_output(
            ["git", "ls-tree", "-r", "--name-only", "-z", revision],
            cwd=repository,
        )
        .decode()
        .split("\0")
    )
    assert all(name in paths for name in names)
    result = run_check(repository, "--commit", revision, terms=terms)
    assert result.returncode == 1
    assert result.stderr == "公開コミットのパスを区別して保持できません。\n"
    assert result.stdout == ""
    assert not record.exists()


def test_public_hook_runs_after_all_index_mutations():
    config = yaml.safe_load((SCRIPT.parents[1] / "lefthook.yml").read_text())
    assert config["pre-commit"]["parallel"] is False
    jobs = config["pre-commit"]["jobs"]
    tasks = tomllib.loads((SCRIPT.parents[1] / "mise.toml").read_text())["tasks"]
    for filename in ("tasks.project.toml", "tasks.standards.toml"):
        tasks.update(tomllib.loads((SCRIPT.parents[1] / ".standards" / filename).read_text()))

    def command(job):
        args = shlex.split(job["run"])
        assert args[:2] == ["mise", "run"]
        return tasks[args[2]]["run"]

    public_check = next(i for i, job in enumerate(jobs) if job["name"] == "public-check")
    mutations = [i for i, job in enumerate(jobs) if "--stage-fixed" in command(job)]
    assert mutations
    assert all(i < public_check for i in mutations)
    assert "scripts/check_public.py --staged" in command(jobs[public_check])


def test_checks_index_instead_of_unstaged_content(repository, tmp_path):
    word = "架空の非公開プロジェクト"
    terms = tmp_path / "terms.txt"
    terms.write_text(word + "\n")
    stage(repository, "space name.txt", word)
    (repository / "space name.txt").write_text("安全な内容")
    result = run_check(repository, "--staged", terms=terms)
    assert result.returncode == 1
    assert word not in result.stdout + result.stderr
    assert "space name" not in result.stdout + result.stderr
    stage(repository, "space name.txt", "安全な内容")
    (repository / "space name.txt").write_text(word)
    assert run_check(repository, "--staged", terms=terms).returncode == 0


def test_distribution_includes_ignored_files_and_literal_terms(repository, tmp_path):
    terms = tmp_path / "terms.txt"
    terms.write_text("架空.example[1]\n")
    assets = repository / "dist"
    assets.mkdir()
    (repository / ".gitignore").write_text("dist/\n")
    bundle = assets / "app.js"
    bundle.write_text("架空Xexample1")
    assert run_check(repository, "--directory", str(assets), terms=terms).returncode == 0
    bundle.write_text("架空.example[1]")
    result = run_check(repository, "--directory", str(assets), terms=terms)
    assert result.returncode == 1
    assert "架空.example" not in result.stdout + result.stderr


def test_crlf_terms_match_lf_distribution(repository, tmp_path):
    terms = tmp_path / "terms.txt"
    terms.write_bytes("架空の語\r\n".encode())
    assets = tmp_path / "assets"
    assets.mkdir()
    (assets / "app.js").write_text("架空の語\n")
    assert run_check(repository, "--directory", str(assets), terms=terms).returncode == 1


@pytest.mark.parametrize(
    "value", [None, "", "\n", "word\n\n", "word\0word", "\ufeffword", "word ", " word"]
)
def test_public_scan_requires_nonempty_terms(repository, tmp_path, value):
    stage(repository, "safe.txt", "安全な内容")
    terms = None
    if value is not None:
        terms = tmp_path / "terms.txt"
        terms.write_text(value)
    assert run_check(repository, "--tracked", terms=terms).returncode == 1


def test_terms_cannot_be_tracked_or_distributed(repository, tmp_path):
    stage(repository, "terms.txt", "架空の語\n")
    result = run_check(repository, "--tracked", terms=repository / "terms.txt")
    assert result.returncode == 1
    assert "git 管理外" in result.stderr
    assets = tmp_path / "assets"
    assets.mkdir()
    terms = assets / "terms.txt"
    terms.write_text("架空の語\n")
    result = run_check(repository, "--directory", str(assets), terms=terms)
    assert result.returncode == 1
    assert "配布物に語の一覧" in result.stderr


def test_gitleaks_detects_dummy_secret_without_printing_it(repository, tmp_path):
    # 実在しない値を組み立て、リポジトリそのものには秘密の形を置かない。
    secret = "ghp_" + "Ab9cDe8fGh7iJk6lMn5oPq4rSt3uVw2xYz1A"
    stage(repository, "credentials.txt", secret)
    result = run_check(repository, "--staged")
    assert result.returncode == 1
    assert secret not in result.stdout + result.stderr
    assert "credentials.txt" not in result.stdout + result.stderr
    assert "gitleaks" in result.stderr


def test_staged_scan_runs_without_owner_terms(repository):
    stage(repository, "safe.txt", "安全な内容")
    result = run_check(repository, "--staged")
    assert result.returncode == 0
    assert "未設定" in result.stdout


def test_tracked_scan_from_subdirectory_and_stage_like_filename(repository, tmp_path):
    terms = tmp_path / "terms.txt"
    terms.write_text("架空の語\n")
    stage(repository, "1:x", "安全な内容")
    subdirectory = repository / "subdir"
    subdirectory.mkdir()
    assert run_check(subdirectory, "--tracked", terms=terms).returncode == 0
    stage(repository, "1:x", "架空の語")
    result = run_check(subdirectory, "--tracked", terms=terms)
    assert result.returncode == 1
    assert "語の一覧の検査に失敗" in result.stderr


def test_type_change_is_scanned(repository, tmp_path):
    terms = tmp_path / "terms.txt"
    terms.write_text("架空の語\n")
    file = repository / "type-change"
    file.symlink_to("old-target")
    subprocess.run(["git", "add", "--", "type-change"], cwd=repository, check=True)
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=テスト",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-qm",
            "テスト用の基準",
        ],
        cwd=repository,
        check=True,
    )
    file.unlink()
    stage(repository, "type-change", "架空の語")
    result = run_check(repository, "--staged", terms=terms)
    assert result.returncode == 1
    assert "語の一覧の検査に失敗" in result.stderr


def test_private_word_in_asset_path_is_scanned(repository, tmp_path):
    terms = tmp_path / "terms.txt"
    terms.write_text("架空の語\n")
    assets = tmp_path / "assets"
    assets.mkdir()
    (assets / "架空の語.js").write_text("安全な内容")
    result = run_check(repository, "--directory", str(assets), terms=terms)
    assert result.returncode == 1
    assert "パスの語" in result.stderr
    assert "架空の語" not in result.stderr


def test_distribution_rejects_empty_missing_and_symlink(repository, tmp_path):
    terms = tmp_path / "terms.txt"
    terms.write_text("架空の語\n")
    assets = tmp_path / "assets"
    assert run_check(repository, "--directory", str(assets), terms=terms).returncode == 1
    assets.mkdir()
    assert run_check(repository, "--directory", str(assets), terms=terms).returncode == 1
    (assets / "link").symlink_to(terms)
    assert run_check(repository, "--directory", str(assets), terms=terms).returncode == 1


@pytest.mark.parametrize("private", [True, False])
@pytest.mark.parametrize("enabled", ["", "false", "true"])
@pytest.mark.parametrize("ref", ["refs/heads/main", "refs/heads/other"])
def test_deploy_guard_requires_public_opt_in_and_main(private, enabled, ref):
    workflow = yaml.safe_load((SCRIPT.parents[1] / ".github/workflows/deploy.yml").read_text())
    condition = workflow["jobs"]["deploy"]["if"]
    # 今回使う真偽値・文字列比較と論理積の部分だけを、保存された条件式から評価する。
    expression = condition.removeprefix("${{").removesuffix("}}")
    expression = expression.replace("!", "not ").replace("&&", " and ").strip()
    context = {
        "github": SimpleNamespace(
            event=SimpleNamespace(repository=SimpleNamespace(private=private)), ref=ref
        ),
        "vars": SimpleNamespace(DEPLOY_WITH_ACTIONS=enabled),
    }
    assert eval(expression, {"__builtins__": {}}, context) is (
        not private and enabled == "true" and ref == "refs/heads/main"
    )
