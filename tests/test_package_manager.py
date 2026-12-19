import io
import json
import os
import subprocess
import tarfile
import tomllib
from pathlib import Path

import pytest
import yaml

REPOSITORY = Path(__file__).resolve().parents[1]


def test_workers_builds_pnpm_is_pinned_to_local_and_actions_version():
    package = json.loads((REPOSITORY / "package.json").read_text(encoding="utf-8"))
    tools = tomllib.loads(
        (REPOSITORY / ".standards/mise.project.toml").read_text(encoding="utf-8")
    )["tools"]
    workflow = yaml.safe_load(
        (REPOSITORY / ".github/workflows/deploy.yml").read_text(encoding="utf-8")
    )
    setup = next(
        step
        for step in workflow["jobs"]["deploy"]["steps"]
        if step.get("uses", "").startswith("pnpm/action-setup@")
    )
    assert package["packageManager"] == f"pnpm@{tools['pnpm']}"
    assert setup["with"]["version"] == tools["pnpm"]
    release = json.loads((REPOSITORY / "scripts/mise-release.json").read_text(encoding="utf-8"))
    assert (
        tomllib.loads((REPOSITORY / ".standards/mise.project.toml").read_text(encoding="utf-8"))[
            "min_version"
        ]
        == release["version"]
    )
    documents = list(
        yaml.safe_load_all((REPOSITORY / "pnpm-lock.yaml").read_text(encoding="utf-8"))
    )
    assert documents[0]["importers"]["."]["packageManagerDependencies"]["pnpm"] == {
        "specifier": tools["pnpm"],
        "version": tools["pnpm"],
    }


def test_actions_use_shared_mise_tasks_and_limit_credentials_to_apply():
    workflow = yaml.safe_load(
        (REPOSITORY / ".github/workflows/deploy.yml").read_text(encoding="utf-8")
    )
    steps = workflow["jobs"]["deploy"]["steps"]
    build = next(step for step in steps if "mise run repo:build" in step.get("run", ""))
    deploy = next(step for step in steps if "mise run repo:deploy:apply" in step.get("run", ""))
    assert "mise run repo:install:web" in build["run"]
    assert "CLOUDFLARE_API_TOKEN" not in build.get("env", {})
    assert deploy["env"]["CLOUDFLARE_API_TOKEN"] == "${{ secrets.CLOUDFLARE_API_TOKEN }}"
    assert deploy["env"]["CLOUDFLARE_ACCOUNT_ID"] == "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}"
    assert steps.index(build) < steps.index(deploy)


@pytest.mark.parametrize("unreviewed", [False, True])
def test_dependency_build_permissions_are_enforced_offline(tmp_path, unreviewed):
    names = ["core-js-pure"] + (["unreviewed-build"] if unreviewed else [])
    for name in names:
        package = json.dumps(
            {
                "name": name,
                "version": "1.0.0",
                "scripts": {
                    "postinstall": "node -e \"require('fs').writeFileSync('built.txt','yes')\""
                },
            }
        ).encode()
        with tarfile.open(tmp_path / f"{name}.tgz", "w:gz") as archive:
            info = tarfile.TarInfo("package/package.json")
            info.size = len(package)
            archive.addfile(info, io.BytesIO(package))
    (tmp_path / "package.json").write_text(
        json.dumps(
            {
                "name": "fake-build-policy",
                "private": True,
                "dependencies": {name: f"file:./{name}.tgz" for name in names},
            }
        ),
        encoding="utf-8",
    )
    (tmp_path / "pnpm-workspace.yaml").write_bytes(
        (REPOSITORY / "pnpm-workspace.yaml").read_bytes()
    )
    # 実際の許可設定と自作の依存だけを使い、ネットワークや既存ストアに頼らず検査する。
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.lower().startswith(("pnpm_", "npm_", "corepack_"))
    }
    env.update(HOME=str(tmp_path / "home"), XDG_CONFIG_HOME=str(tmp_path / "config"), CI="true")
    tools = tomllib.loads(
        (REPOSITORY / ".standards/mise.project.toml").read_text(encoding="utf-8")
    )["tools"]
    version = subprocess.run(
        ["pnpm", "--version"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=30
    )
    assert version.returncode == 0, version.stderr
    assert version.stdout.strip() == tools["pnpm"]
    base = ["pnpm", "install", "--offline", "--store-dir", str(tmp_path / "store")]
    lock = subprocess.run(
        [*base, "--lockfile-only"],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert lock.returncode == 0, lock.stdout + lock.stderr
    result = subprocess.run(
        [*base, "--frozen-lockfile"],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert not (tmp_path / "node_modules/core-js-pure/built.txt").exists()
    if unreviewed:
        assert result.returncode != 0
        assert "ERR_PNPM_IGNORED_BUILDS" in result.stdout + result.stderr
        assert not (tmp_path / "node_modules/unreviewed-build/built.txt").exists()
    else:
        assert result.returncode == 0, result.stdout + result.stderr
