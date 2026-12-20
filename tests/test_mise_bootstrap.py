import base64
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPOSITORY = Path(__file__).resolve().parents[1]
FAKE_MISE = b"""#!/bin/sh
if [ "$1" = "--version" ]; then
  echo '2026.12.8 fake'
else
  printf '%s\\n' "$@" "tools=$MISE_ENABLE_TOOLS" "path=${PATH%%:*}" "state=$MISE_STATE_DIR" >> "$CALLS_FILE"
  if [ -n "$DETAILS_FILE" ]; then
    printf '%s\\n' "$PNPM_HOME" "$MISE_CONFIG_DIR" "$MISE_DATA_DIR" "$MISE_CACHE_DIR" >> "$DETAILS_FILE"
  fi
  if [ "$1" = "run" ]; then exit "${FAKE_EXIT:-0}"; fi
fi
"""


@pytest.fixture
def bootstrap(tmp_path):
    root = tmp_path / "project with 'quote'"
    scripts = root / "scripts"
    scripts.mkdir(parents=True)
    shutil.copyfile(REPOSITORY / "scripts/mise-run.mjs", scripts / "mise-run.mjs")
    (root / "mise.toml").write_text('[tools]\nnode = "24.24.0"\n', encoding="utf-8")
    target = f"{'macos' if platform.system() == 'Darwin' else 'linux'}-{'arm64' if platform.machine() in ('arm64', 'aarch64') else 'x64'}"
    (scripts / "mise-release.json").write_text(
        json.dumps(
            {"version": "2026.12.8", "sha256": {target: hashlib.sha256(FAKE_MISE).hexdigest()}}
        ),
        encoding="utf-8",
    )
    commands = tmp_path / "bin"
    commands.mkdir()
    (commands / "rm").symlink_to(shutil.which("rm"))
    calls = tmp_path / "calls.txt"
    env = {
        **os.environ,
        "PATH": str(commands),
        "XDG_CACHE_HOME": str(tmp_path / "cache"),
        "CALLS_FILE": str(calls),
        "FAKE_DOWNLOAD": base64.b64encode(FAKE_MISE).decode(),
        "BOOTSTRAP_SCRIPT": str(scripts / "mise-run.mjs"),
    }
    code = """
globalThis.fetch = async () => {
  if (process.env.DISABLE_DOWNLOAD) throw new Error('unexpected download');
  return new Response(Buffer.from(process.env.FAKE_DOWNLOAD, 'base64'), {status: Number(process.env.DOWNLOAD_STATUS ?? 200)});
};
process.argv = [process.execPath, process.env.BOOTSTRAP_SCRIPT, process.env.TEST_TASK];
await import(process.env.BOOTSTRAP_SCRIPT);
"""
    node = shutil.which("node")
    assert node

    def run(task="repo:build", **overrides):
        return subprocess.run(
            [node, "--input-type=module", "-e", code],
            env={**env, "TEST_TASK": task, **overrides},
            capture_output=True,
            text=True,
            timeout=10,
        )

    return root, commands, calls, run


@pytest.mark.parametrize(
    "task", ["repo:build", "repo:deploy:cloudflare", "repo:deploy:apply", "repo:deploy:check"]
)
def test_existing_pinned_mise_trusts_only_checkout_and_runs_shared_task(bootstrap, task):
    root, commands, calls, run = bootstrap
    binary = commands / "mise"
    binary.write_bytes(FAKE_MISE)
    binary.chmod(0o700)
    result = run(task, DISABLE_DOWNLOAD="1")
    assert result.returncode == 0, result.stderr
    lines = calls.read_text().splitlines()
    assert [line for line in lines if not line.startswith("state=")] == [
        "trust",
        str(root / "mise.toml"),
        "tools=node,pnpm",
        f"path={commands}",
        "run",
        task,
        "tools=node,pnpm",
        f"path={commands}",
    ]
    states = [Path(line.removeprefix("state=")) for line in lines if line.startswith("state=")]
    assert len(states) == 2 and states[0] == states[1]
    assert not states[0].exists()


def test_downloaded_mise_is_verified_and_cache_needs_no_network(bootstrap):
    _, _, calls, run = bootstrap
    assert run().returncode == 0
    assert run(DISABLE_DOWNLOAD="1").returncode == 0
    assert calls.read_text().splitlines().count("trust") == 2


def test_corrupted_download_is_never_executed(bootstrap):
    _, _, calls, run = bootstrap
    result = run(FAKE_DOWNLOAD=base64.b64encode(FAKE_MISE + b"corrupted").decode())
    assert result.returncode != 0
    assert "SHA-256" in result.stderr
    assert not calls.exists()


def test_mise_failure_is_propagated_and_temporary_trust_is_removed(bootstrap):
    _, _, calls, run = bootstrap
    result = run(FAKE_EXIT="17")
    assert result.returncode == 17
    states = [
        Path(line.removeprefix("state="))
        for line in calls.read_text().splitlines()
        if line.startswith("state=")
    ]
    assert states and not any(path.exists() for path in states)


def test_http_failure_never_executes_download(bootstrap):
    _, _, calls, run = bootstrap
    result = run(DOWNLOAD_STATUS="503")
    assert result.returncode != 0 and "HTTP 503" in result.stderr
    assert not calls.exists()


def test_old_mise_on_path_is_not_used_for_tasks(bootstrap):
    _, commands, calls, run = bootstrap
    binary = commands / "mise"
    binary.write_bytes(FAKE_MISE.replace(b"2026.12.8", b"2026.1.1"))
    binary.chmod(0o700)
    assert run().returncode == 0
    assert f"path={commands}" not in calls.read_text().splitlines()


def test_project_mise_on_path_is_not_executed(bootstrap):
    root, _, calls, run = bootstrap
    commands = root / "node_modules/.bin"
    commands.mkdir(parents=True)
    binary = commands / "mise"
    binary.write_bytes(FAKE_MISE)
    binary.chmod(0o700)
    assert run(PATH=str(commands)).returncode == 0
    assert f"path={commands}" not in calls.read_text().splitlines()


def test_unapproved_task_is_rejected_before_download(bootstrap):
    _, _, calls, run = bootstrap
    assert run("repo:deploy", DISABLE_DOWNLOAD="1").returncode != 0
    assert not calls.exists()


def test_readme_manual_shell_commands_use_mise_tasks():
    text = (REPOSITORY / "README.md").read_text(encoding="utf-8")
    blocks = re.findall(r"```bash\n(.*?)```", text, re.DOTALL)
    assert blocks
    for block in blocks:
        for line in block.splitlines():
            if line.strip():
                for command in line.split(" && "):
                    assert command.startswith("mise run ") or command in {
                        'roadmap_mise_env="$(node scripts/mise-run.mjs --prepare)"',
                        'eval "$roadmap_mise_env"',
                    }, command


def test_prepare_hands_environment_to_shell_and_removes_trust_on_exit(bootstrap):
    _, _, calls, run = bootstrap
    prepared = run("--prepare")
    assert prepared.returncode == 0, prepared.stderr
    states = [
        Path(line.removeprefix("state="))
        for line in calls.read_text().splitlines()
        if line.startswith("state=")
    ]
    assert len(states) == 1 and states[0].exists()
    result = subprocess.run(
        ["/bin/sh", "-c", prepared.stdout + "\nmise run repo:build"],
        env={"CALLS_FILE": str(calls)},
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert result.returncode == 0, result.stderr
    assert "repo:build" in calls.read_text().splitlines()
    assert not states[0].exists()


def readme_command_section():
    text = (REPOSITORY / "README.md").read_text(encoding="utf-8")
    section = re.search(
        r"^### Cloudflare のビルド・デプロイコマンド\n(.*?)(?=^### |\Z)",
        text,
        re.MULTILINE | re.DOTALL,
    )
    assert section
    return section.group(1)


@pytest.mark.parametrize("task", ["repo:install:web", "mise run repo:deploy:apply"])
def test_manual_command_stops_when_prepare_fails(bootstrap, task):
    _, commands, calls, _ = bootstrap
    node = commands / "node"
    node.write_text("#!/bin/sh\nexit 17\n", encoding="utf-8")
    node.chmod(0o700)
    mise = commands / "mise"
    mise.write_bytes(FAKE_MISE)
    mise.chmod(0o700)
    section = readme_command_section()
    command = next(
        block for block in re.findall(r"```bash\n(.*?)```", section, re.DOTALL) if task in block
    )
    result = subprocess.run(
        ["/bin/sh", "-c", command],
        env={"PATH": str(commands), "CALLS_FILE": str(calls)},
        capture_output=True,
        timeout=10,
    )
    assert result.returncode == 17
    assert not calls.exists()


def test_initial_deploy_requires_both_commands_before_submit_and_separates_variables():
    text = (REPOSITORY / "README.md").read_text(encoding="utf-8")
    deploy = re.search(
        r"^## 自分の Cloudflare にデプロイする\n(.*?)(?=^### )",
        text,
        re.MULTILINE | re.DOTALL,
    )
    assert deploy
    match = re.search(r"^5\. (.*?)(?=^6\. )", deploy.group(1), re.MULTILINE | re.DOTALL)
    assert match
    step = match.group(1)
    assert "送信前に" in step and "両コマンド欄" in step and "書き換え" in step
    assert "#cloudflare-のビルドデプロイコマンド" in step
    section = readme_command_section()
    commands = re.findall(r"```bash\n(.*?)```", section, re.DOTALL)
    assert len(commands) == 2
    assert "mise run repo:install:web && mise run repo:build" in commands[0]
    assert "mise run repo:deploy:apply" in commands[1]
    assert all("scripts/mise-run.mjs --prepare" in command for command in commands)
    assert "「詳細設定」のビルド変数欄" in step and "SKIP_DEPENDENCY_INSTALL" in step
    assert "送信前に入力" in section and "変数値 `1`" in section
    assert "実行時 vars や秘密値の欄とは別" in section
    assert "作成済みの Worker" in section and "Build Variables and Secrets" in section
    assert "両コマンド欄を先に保存し、その後にビルド変数を設定" in section


@pytest.mark.parametrize("prepare", [False, True])
@pytest.mark.parametrize("existing_home", [False, True])
def test_bootstrap_preserves_pnpm_home_and_separates_mise_directories(
    bootstrap, prepare, existing_home
):
    root, commands, _, run = bootstrap
    details = commands.parent / "details"
    inherited = commands.parent / "existing-pnpm"
    result = run(
        "--prepare" if prepare else "repo:build",
        DETAILS_FILE=str(details),
        PNPM_HOME=str(inherited) if existing_home else "",
        MISE_CONFIG_DIR=str(commands.parent / "user-config"),
        MISE_DATA_DIR=str(commands.parent / "user-data"),
        MISE_CACHE_DIR=str(commands.parent / "user-cache"),
    )
    assert result.returncode == 0, result.stderr
    cache = commands.parent / "cache/roadmap-mise"
    expected = [str(inherited if existing_home else cache / "pnpm")]
    expected += [str(cache / name) for name in ("config", "data", "tools")]
    lines = details.read_text().splitlines()
    assert lines == expected * (1 if prepare else 2)
    if prepare:
        # --prepare の出力を経由しても、同じ隔離先が後続の mise に渡る。
        executed = subprocess.run(
            ["/bin/sh", "-c", result.stdout + "\nmise run repo:build"],
            env={"CALLS_FILE": str(commands.parent / "calls.txt"), "DETAILS_FILE": str(details)},
            capture_output=True,
            text=True,
            timeout=10,
        )
        assert executed.returncode == 0, executed.stderr
        assert details.read_text().splitlines() == expected * 2
