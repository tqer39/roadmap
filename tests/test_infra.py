"""Terraform とデプロイ設定の境界を検査する。実サービスは使わない。"""

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INFRA = ROOT / "infra/cloudflare"


def test_resource_names_and_location_require_explicit_configuration():
    variables = (INFRA / "variables.tf").read_text()
    for name in (
        "account_id",
        "worker_name",
        "d1_data_name",
        "d1_auth_name",
        "oauth_kv_title",
        "d1_location_hint",
    ):
        block = re.search(rf'variable "{name}"\s*{{([^}}]*)}}', variables)[1]
        assert "default" not in block
    backend = (INFRA / "backend.tf").read_text()
    assert not re.search(r"^\s*(key|region|bucket)\s*=", backend, re.M)
    names = re.findall(r'variable "([^"]+)"', variables)
    assert not any(re.search(r"token|secret|password", name, re.I) for name in names)


def test_every_resource_is_protected_and_no_versions_or_tokens_are_managed():
    main = (INFRA / "main.tf").read_text()
    resources = re.split(r'(?=resource ")', main)[1:]
    assert len(resources) == 5
    for resource in resources:
        assert re.search(r"lifecycle\s*{\s*prevent_destroy\s*=\s*true", resource)
    assert not re.search(r'"cloudflare_(worker_version|workers_deployment|account_token)"', main)


def test_local_terraform_artifacts_are_ignored():
    import subprocess

    paths = [
        "infra/cloudflare/" + name
        for name in (
            ".terraform/terraform.tfstate",
            "test.tfplan",
            "terraform.tfstate",
            "terraform.tfstate.backup",
            "secret.tfvars",
            "secret.tfvars.json",
            ".terraform.tfstate.lock.info",
        )
    ]
    result = subprocess.run(
        ["git", "check-ignore", "--stdin"],
        cwd=ROOT,
        input="\n".join(paths),
        capture_output=True,
        text=True,
        check=True,
    )
    assert result.stdout.splitlines() == paths
