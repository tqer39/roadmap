import base64
import json
import os
import shlex
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

import pytest

REPOSITORY = Path(__file__).resolve().parents[1]


@pytest.fixture
def runner(tmp_path):
    mise = shutil.which("mise")
    assert mise, "mise のタスクを検証するには mise が必要です"
    source = (REPOSITORY / ".standards/mise.project.toml").read_text()
    # 実際のタスク定義を使い、ツールの取得だけを偽のコマンドへ置き換える。
    project = tmp_path / "project"
    project.mkdir()
    (project / "mise.toml").write_text(source[source.index("[tasks.") :])
    (project / "sample").mkdir()
    (project / "sample/dev.vars.example").write_text(
        (REPOSITORY / "sample/dev.vars.example").read_text()
    )
    (project / ".dev.vars.example").write_text((REPOSITORY / ".dev.vars.example").read_text())
    tools = tmp_path / "bin"
    tools.mkdir()
    for tool in ("uv", "pnpm", "lefthook"):
        file = tools / tool
        file.write_text(
            f"#!{sys.executable}\n"
            "import json,os,sys\n"
            "from pathlib import Path\n"
            "call = [Path(sys.argv[0]).name, *sys.argv[1:]]\n"
            "Path(os.environ['CWD_RECORD']).write_text(str(Path.cwd()))\n"
            "with open(os.environ['TASK_CALLS'], 'a') as log:\n"
            "    log.write(json.dumps(call) + '\\n')\n"
            "if os.environ.get('PROBE_IO'):\n"
            "    io = {'stdin_tty': sys.stdin.isatty(), 'stdout_tty': sys.stdout.isatty(), 'input': '' if sys.stdin.isatty() else sys.stdin.read()}\n"
            "    Path(os.environ['IO_RECORD']).write_text(json.dumps(io))\n"
            "    print('IO:' + json.dumps(io))\n"
            "sys.exit(17 if os.environ.get('FAIL_CALL') == json.dumps(call) else 0)\n"
        )
        file.chmod(0o755)
    env = {key: value for key, value in os.environ.items() if not key.startswith("MISE_")}
    env.update(
        PATH=str(tools) + os.pathsep + env["PATH"],
        TASK_CALLS=str(tmp_path / "calls.jsonl"),
        IO_RECORD=str(project / "io.json"),
        CWD_RECORD=str(project / "cwd.txt"),
        MISE_CONFIG_DIR=str(tmp_path / "config"),
        MISE_SYSTEM_CONFIG_DIR=str(tmp_path / "system"),
        MISE_GLOBAL_CONFIG_FILE=str(tmp_path / "global.toml"),
        MISE_DATA_DIR=str(tmp_path / "data"),
        MISE_CACHE_DIR=str(tmp_path / "cache"),
        MISE_STATE_DIR=str(tmp_path / "state"),
        MISE_TRUSTED_CONFIG_PATHS=str(project),
    )

    def invoke(task, *args, failure=None, input_text=None, terminal=False, cwd=None):
        options = dict(env)
        if failure:
            options["FAIL_CALL"] = json.dumps(failure)
        command = [mise, "run", task, "--", *args]
        if input_text is not None or terminal:
            options["PROBE_IO"] = "1"
        if terminal:
            master, slave = os.openpty()
            try:
                result = subprocess.run(
                    command,
                    cwd=project,
                    env=options,
                    stdin=slave,
                    stdout=slave,
                    stderr=slave,
                    timeout=30,
                )
            finally:
                os.close(slave)
                os.close(master)
            result.stdout = ""
            result.stderr = ""
            return result
        return subprocess.run(
            command,
            cwd=cwd or project,
            env=options,
            capture_output=True,
            text=True,
            input=input_text,
            timeout=30,
        )

    def calls():
        return [json.loads(line) for line in Path(env["TASK_CALLS"]).read_text().splitlines()]

    return project, invoke, calls


@pytest.mark.parametrize("fail", [False, True])
def test_dev_prepares_database_in_order_and_stops_on_failure(runner, fail):
    _, invoke, calls = runner
    migrate = ["pnpm", "run", "db:migrate:local"]
    result = invoke("repo:dev", failure=migrate if fail else None)
    if fail:
        assert result.returncode != 0
        assert calls() == [migrate]
    else:
        assert result.returncode == 0, result.stderr
        assert calls() == [
            migrate,
            ["pnpm", "run", "db:seed:local"],
            ["pnpm", "dev"],
        ]


def test_setup_creates_private_config_and_preserves_it_on_rerun(runner):
    project, invoke, calls = runner
    result = invoke("repo:setup")
    assert result.returncode == 0, result.stderr
    config = project / ".dev.vars"
    assert config.read_text() == (REPOSITORY / "sample/dev.vars.example").read_text()
    assert "DEV_LOGIN=dev\n" in config.read_text()
    assert config.stat().st_mode & 0o777 == 0o600
    config.write_text("DEV_LOGIN=fake-preserved\n")
    assert invoke("repo:setup").returncode == 0
    assert config.read_text() == "DEV_LOGIN=fake-preserved\n"
    assert (
        calls()
        == [
            ["uv", "sync", "--locked"],
            ["pnpm", "install", "--frozen-lockfile"],
            ["lefthook", "install"],
        ]
        * 2
    )


def test_cloudflare_deploy_reuses_build_and_never_reads_local_credentials(runner):
    _, invoke, calls = runner
    result = invoke("repo:deploy:cloudflare")
    assert result.returncode == 0, result.stderr
    assert calls() == [
        ["pnpm", "exec", "vite", "build"],
        ["pnpm", "exec", "wrangler", "d1", "migrations", "apply", "DB", "--remote"],
        ["pnpm", "exec", "wrangler", "d1", "migrations", "apply", "AUTH_DB", "--remote"],
        ["pnpm", "exec", "wrangler", "deploy"],
    ]


def test_deploy_apply_does_not_build_under_deployment_credentials(runner):
    _, invoke, calls = runner
    result = invoke("repo:deploy:apply")
    assert result.returncode == 0, result.stderr
    assert calls() == [
        ["pnpm", "exec", "wrangler", "d1", "migrations", "apply", "DB", "--remote"],
        ["pnpm", "exec", "wrangler", "d1", "migrations", "apply", "AUTH_DB", "--remote"],
        ["pnpm", "exec", "wrangler", "deploy"],
    ]


@pytest.mark.parametrize(
    "failure",
    [
        ["pnpm", "exec", "vite", "build"],
        ["pnpm", "exec", "wrangler", "d1", "migrations", "apply", "DB", "--remote"],
        ["pnpm", "exec", "wrangler", "d1", "migrations", "apply", "AUTH_DB", "--remote"],
    ],
)
def test_cloudflare_deploy_stops_after_build_or_migration_failure(runner, failure):
    _, invoke, calls = runner
    result = invoke("repo:deploy:cloudflare", failure=failure)
    assert result.returncode != 0
    assert calls()[-1] == failure
    assert ["pnpm", "exec", "wrangler", "deploy"] not in calls()


def test_cookie_secret_task_outputs_32_bytes_without_storing_them(runner):
    _, invoke, _ = runner
    result = invoke("repo:cookie-secret:generate")
    assert result.returncode == 0, result.stderr
    assert len(base64.b64decode(result.stdout.strip(), validate=True)) == 32


@pytest.mark.parametrize(
    "task,command,args",
    [
        (
            "repo:migrate:sql",
            ["uv", "run", "--locked", "roadmap", "migrate", "sql"],
            ["snap with space", "$(touch injected); `touch injected`"],
        ),
        (
            "repo:maintenance",
            ["uv", "run", "--locked", "roadmap", "admin", "maintenance"],
            ["close", "--work-id", "fake-work"],
        ),
        ("repo:sync", ["uv", "run", "--locked", "roadmap", "sync"], ["--config", "a b.toml"]),
        (
            "repo:secrets:sync",
            ["uv", "run", "--locked", "python", "scripts/secrets-sync"],
            ["--stage", "cloudflare"],
        ),
        (
            "repo:public:check",
            ["uv", "run", "--locked", "python", "scripts/check_public.py"],
            ["--directory", "folder with space"],
        ),
    ],
)
def test_task_forwards_arguments_without_shell_interpretation(runner, task, command, args):
    project, invoke, calls = runner
    result = invoke(task, *args)
    assert result.returncode == 0, result.stderr
    assert calls() == [[*command, *args]]
    assert not (project / "injected").exists()


def test_hook_preserves_selector_separator_and_filename(runner):
    _, invoke, calls = runner
    result = invoke("repo:hook:check-json", "file with space.json")
    assert result.returncode == 0, result.stderr
    assert calls() == [
        [
            "uv",
            "run",
            "--script",
            "scripts/select_files.py",
            "--types",
            "json",
            "--",
            "uvx",
            "--from",
            "pre-commit-hooks==6.0.0",
            "check-json",
            "--",
            "file with space.json",
        ]
    ]


@pytest.mark.parametrize(
    "filename,selected",
    [
        (".dev.vars.example", True),
        (".env.example", True),
        ("wrangler.jsonc", True),
        ("package.json", True),
        ("pnpm-lock.yaml", True),
        ("pnpm-workspace.yaml", True),
        (".github/workflows/deploy.yml", True),
        ("sample/dev.vars.example", True),
        (".standards/mise.project.toml", True),
        ("mise.toml", True),
        ("lefthook.yml", True),
        ("vite.config.ts", True),
        ("src/roadmap/example.py", True),
        ("tests/example.py", True),
        ("schema/example.json", True),
        ("scripts/example.py", True),
        ("migrations/data/example.sql", True),
        ("infra/example.tf", True),
        ("README.md", False),
        ("package.json.backup", False),
    ],
)
def test_pytest_hook_selects_each_input_independently(tmp_path, monkeypatch, filename, selected):
    # コミットフックから渡る Git の設定で、実リポジトリの index を触らないようにする。
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    config = tomllib.loads((REPOSITORY / ".standards/mise.project.toml").read_text())
    command = shlex.split(config["tasks"]["repo:hook:pytest"]["run"])
    separator = command.index("--")
    assert command[separator + 1 :] == ["uv", "run", "pytest", "-q", "--"]
    (tmp_path / "scripts").mkdir()
    shutil.copyfile(REPOSITORY / "scripts/select_files.py", tmp_path / "scripts/select_files.py")
    candidate = tmp_path / filename
    candidate.parent.mkdir(parents=True, exist_ok=True)
    candidate.touch()
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    subprocess.run(["git", "add", "--", filename], cwd=tmp_path, check=True)
    # 実際の選別処理を通し、pytest 自身の再帰実行だけを観測用コマンドに置き換える。
    result = subprocess.run(
        [
            *command[: separator + 1],
            sys.executable,
            "-c",
            "import sys; assert len(sys.argv) == 1; print('PYTEST_SELECTED')",
            "--",
            filename,
        ],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == ("PYTEST_SELECTED" if selected else "")


@pytest.mark.parametrize("task", ["repo:wrangler", "repo:deploy", "repo:token:save"])
@pytest.mark.parametrize("terminal", [False, True])
def test_interactive_tasks_preserve_stdin_and_terminal(runner, task, terminal):
    project, invoke, _ = runner
    result = invoke(task, input_text=None if terminal else "fake-input\n", terminal=terminal)
    assert result.returncode == 0, result.stderr
    observed = json.loads((project / "io.json").read_text())
    if not terminal:
        assert "IO:" in result.stdout, result.stdout
        assert json.loads(result.stdout.split("IO:", 1)[1]) == observed
    assert observed == {
        "stdin_tty": terminal,
        "stdout_tty": terminal,
        "input": "" if terminal else "fake-input\n",
    }


@pytest.mark.parametrize(
    "task,args",
    [
        ("repo:migrate:freeze", []),
        ("repo:migrate:source", ["yaml"]),
        ("repo:migrate:check-sql", ["snapshot", "import.sql"]),
        ("repo:roadmap", ["show", "T-1"]),
        ("repo:maintenance", ["status"]),
        ("repo:sync", ["--json"]),
    ],
)
def test_inherited_tasks_keep_target_checkout_directory(runner, task, args):
    project, invoke, _ = runner
    checkout = project / "old-checkout"
    checkout.mkdir()
    # タスク定義がない古い checkout が、親の定義を継承する場合を再現する。
    result = invoke(task, *args, cwd=checkout)
    assert result.returncode == 0, result.stderr
    assert Path((project / "cwd.txt").read_text()).resolve() == checkout.resolve()
