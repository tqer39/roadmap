import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/secrets-sync"
NAMES = ("GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "COOKIE_SECRET", "ALLOWED_GITHUB_LOGINS")


@pytest.fixture
def fake_tools(tmp_path):
    tools = tmp_path / "bin"
    tools.mkdir()
    (tools / "op").write_text(
        f"#!{sys.executable}\n"
        + """
import json, os, sys
with open(os.environ['CALLS'], 'a') as f:
    f.write(json.dumps(sys.argv[1:]) + '\\n')
if {k: v for k, v in os.environ.items() if k.startswith('OP_')} != {'OP_SERVICE_ACCOUNT_TOKEN': 'fake-service-account-token'}:
    print('fake-service-account-token', file=sys.stderr)
    sys.exit(1)
refs = set(json.loads(os.environ.get('FAKE_OP_EXTRA_REFS', '[]')))
fields = {'github-oauth-prod': ['client_id', 'client_secret'],
          'github-oauth-dev': ['client_id', 'client_secret'],
          'cookie-secret-prod': ['password'], 'cookie-secret-dev': ['password'],
          'allowed-logins': ['value'], 'cloudflare': ['api_token', 'account_id']}
for vault in ('demo-vault', 'fixture-secrets'):
    for item, names in fields.items():
        refs.update(f'op://{vault}/roadmap-{item}/{name}' for name in names)
if sys.argv[1] != 'read' or sys.argv[2] not in refs or os.environ.get('FAKE_OP_FAIL') or (os.environ.get('FAKE_OP_FAIL_SECOND') and len(open(os.environ['CALLS']).readlines()) == 2):
    print('fake-secret-error', file=sys.stderr)
    sys.exit(1)
sys.stdout.write('x' * 2500 if os.environ.get('FAKE_OP_LONG') else os.environ.get('FAKE_OP_VALUE', 'fake-secret-value'))
"""
    )
    (tools / "security").write_text(
        f"#!{sys.executable}\n"
        + """
import json, os, sys
payload = sys.stdin.read() if '-i' in sys.argv else ''
with open(os.environ['SECURITY_CALLS'], 'a') as f:
    f.write(json.dumps({'args': sys.argv[1:], 'input': payload}) + '\\n')
state = json.load(open(os.environ['STORE'])) if os.path.exists(os.environ['STORE']) else {}
if '-s' in sys.argv and sys.argv[sys.argv.index('-s') + 1] == 'roadmap-op':
    if os.environ.get('TOKEN_FAIL'):
        print('fake-service-account-token', file=sys.stderr)
        sys.exit(1)
    key = 'roadmap-op:service-account'
    if key not in state:
        sys.exit(44)
    print(state[key])
    sys.exit(0)
counts = json.load(open(os.environ['COUNTS'])) if os.path.exists(os.environ['COUNTS']) else {'write': 0, 'read': 0}
kind = 'write' if '-i' in sys.argv else 'read'
counts[kind] += 1
with open(os.environ['COUNTS'], 'w') as f:
    json.dump(counts, f)
if kind == 'write':
    if os.environ.get('SECURITY_FAIL') or int(os.environ.get('SECURITY_FAIL_AT', '0')) == counts['write']:
        print('fake-secret-error', file=sys.stderr)
        sys.exit(1)
    if os.environ.get('SECURITY_SILENT_FAIL'):
        sys.exit(0)
    args = payload.split()
    state[args[args.index('-s') + 1] + ':' + args[args.index('-a') + 1]] = bytes.fromhex(args[args.index('-X') + 1]).decode()
    with open(os.environ['STORE'], 'w') as f:
        json.dump(state, f)
    if int(os.environ.get('SECURITY_FAIL_AFTER_AT', '0')) == counts['write']:
        sys.exit(1)
    sys.exit(0)
if int(os.environ.get('SECURITY_BAD_READ_AT', '0')) == counts['read']:
    print('fake-wrong-value')
    sys.exit(0)
key = sys.argv[sys.argv.index('-s') + 1] + ':' + sys.argv[sys.argv.index('-a') + 1]
if key not in state:
    sys.exit(44)
print(state[key])
"""
    )
    for tool in tools.iterdir():
        tool.chmod(0o755)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("ROADMAP_", "OP_"))}
    env.update(
        PATH=str(tools) + os.pathsep + env["PATH"],
        CALLS=str(tmp_path / "op.jsonl"),
        SECURITY_CALLS=str(tmp_path / "security.jsonl"),
        STORE=str(tmp_path / "store.json"),
        COUNTS=str(tmp_path / "counts.json"),
        ROADMAP_OP_VAULT="fixture-secrets",
    )
    Path(env["STORE"]).write_text(
        json.dumps({"roadmap-op:service-account": "fake-service-account-token"})
    )
    return env


def invoke(env, *args):
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args], env=env, capture_output=True, text=True
    )


def execute(env):
    return invoke(
        env,
        "--exec",
        sys.executable,
        "-c",
        "import os,json; print(json.dumps({k:v for k,v in os.environ.items() if k.startswith('ROADMAP_KEYCHAIN_')}))",
    )


def expected(value):
    return {"ROADMAP_KEYCHAIN_" + name: value for name in NAMES}


def test_sync_defaults_and_no_secret_in_arguments_or_output(fake_tools):
    assert invoke(fake_tools, "--stage", "all").returncode == 0
    calls = [json.loads(line) for line in Path(fake_tools["CALLS"]).read_text().splitlines()]
    assert len(calls) == 10
    assert any(call[1].endswith("/roadmap-allowed-logins/value") for call in calls)
    records = [
        json.loads(line) for line in Path(fake_tools["SECURITY_CALLS"]).read_text().splitlines()
    ]
    writes = [call for call in records if call["input"]]
    assert len(writes) == 6
    assert all(call["args"] == ["-i"] for call in writes)
    assert all("fake-secret-value" not in str(call["args"]) for call in records)
    assert json.loads(execute(fake_tools).stdout) == expected("fake-secret-value")


def test_sync_custom_item_field_and_reference(fake_tools):
    refs = ["op://fixture-secrets/任意の項目/任意の欄", "op://fixture-secrets/別の項目/欄"]
    fake_tools.update(
        ROADMAP_OP_GITHUB_OAUTH_DEV_ITEM="任意の項目",
        ROADMAP_OP_DEV_GITHUB_CLIENT_ID_FIELD="任意の欄",
        ROADMAP_OP_PROD_COOKIE_SECRET_REF=refs[1],
        FAKE_OP_EXTRA_REFS=json.dumps(refs),
    )
    # 同じ OAuth 項目の秘密の欄もfixture-secretsに用意する。
    fake_tools["FAKE_OP_EXTRA_REFS"] = json.dumps(
        [*refs, "op://fixture-secrets/任意の項目/client_secret"]
    )
    assert invoke(fake_tools, "--stage", "all").returncode == 0
    calls = [json.loads(line)[1] for line in Path(fake_tools["CALLS"]).read_text().splitlines()]
    assert set(refs) <= set(calls)


def test_missing_vault_stops_before_reading_secrets(fake_tools):
    fake_tools.pop("ROADMAP_OP_VAULT")
    result = invoke(fake_tools)
    assert result.returncode == 1
    assert "ROADMAP_OP_VAULT" in result.stderr
    assert not Path(fake_tools["CALLS"]).exists()
    assert not Path(fake_tools["SECURITY_CALLS"]).exists()


def test_all_stages_use_only_product_vault(fake_tools):
    fake_tools["ROADMAP_OP_VAULT"] = "demo-vault"
    assert invoke(fake_tools, "--stage", "all").returncode == 0
    refs = [json.loads(line)[1] for line in Path(fake_tools["CALLS"]).read_text().splitlines()]
    assert len(refs) == 10
    assert all(ref.startswith("op://demo-vault/") for ref in refs)
    assert {
        "op://demo-vault/roadmap-cloudflare/api_token",
        "op://demo-vault/roadmap-cloudflare/account_id",
    } <= set(refs)


@pytest.mark.parametrize("vault", ["other-vault", ""])
def test_removed_shared_vault_setting_stops_before_reading_secrets(fake_tools, vault):
    fake_tools["ROADMAP_OP_SHARED_VAULT"] = vault
    result = invoke(fake_tools, "--stage", "all")
    assert result.returncode == 1
    assert "ROADMAP_OP_SHARED_VAULT は廃止しました" in result.stderr
    assert not Path(fake_tools["CALLS"]).exists()
    assert not Path(fake_tools["SECURITY_CALLS"]).exists()


@pytest.mark.parametrize(
    "setting,value",
    [
        ("ROADMAP_OP_DEV_COOKIE_SECRET_REF", "op://other-vault/item/password"),
        ("ROADMAP_OP_DEV_COOKIE_SECRET_REF", "op://別の保管庫/item/password"),
    ],
)
def test_shared_or_foreign_vault_is_rejected_before_op(fake_tools, setting, value):
    fake_tools[setting] = value
    result = invoke(fake_tools)
    assert result.returncode == 1
    assert "専用の保管庫" in result.stderr
    assert not Path(fake_tools["CALLS"]).exists()
    assert not Path(fake_tools["SECURITY_CALLS"]).exists()


@pytest.mark.parametrize(
    "vault",
    [
        "other-vault/rogue",
        "demo-vault/../other-vault",
        "demo-vault%2fother-vault",
        "demo-vault\\other-vault",
        "demo-vault?x=other-vault",
        "demo-vault#other-vault",
        "demo-vault@other-vault",
        "op://demo-vault",
        "",
        " demo-vault",
        "demo-vault ",
        "demo-vault\n",
        "roadmap\tsecrets",
        ".",
        "..",
    ],
)
def test_vault_must_be_one_component_before_credentials(fake_tools, vault):
    # 旧実装で有効な shared vault 内の section 参照を合成できた入力も含める。
    fake_tools.update(
        ROADMAP_OP_VAULT=vault,
        FAKE_OP_EXTRA_REFS=json.dumps(
            [
                f"op://{vault}/roadmap-cloudflare/api_token",
                f"op://{vault}/roadmap-cloudflare/account_id",
            ]
        ),
    )
    result = invoke(fake_tools, "--stage", "cloudflare")
    assert result.returncode == 1
    assert not Path(fake_tools["SECURITY_CALLS"]).exists()
    assert not Path(fake_tools["CALLS"]).exists()


@pytest.mark.parametrize("vault", ["product-secrets", "Product Secrets", "a" * 26])
def test_product_vault_name_or_id_is_one_component(fake_tools, vault):
    refs = [f"op://{vault}/roadmap-cloudflare/{field}" for field in ("api_token", "account_id")]
    fake_tools.update(ROADMAP_OP_VAULT=vault, FAKE_OP_EXTRA_REFS=json.dumps(refs))
    assert invoke(fake_tools, "--stage", "cloudflare").returncode == 0
    calls = [json.loads(line)[1] for line in Path(fake_tools["CALLS"]).read_text().splitlines()]
    assert calls == refs


def test_missing_field_fails_before_keychain_writes(fake_tools):
    fake_tools["ROADMAP_OP_DEV_ALLOWED_GITHUB_LOGINS_FIELD"] = "logins"
    assert invoke(fake_tools).returncode == 1
    assert_no_keychain_writes(fake_tools)


def assert_no_keychain_writes(env):
    calls = [json.loads(line) for line in Path(env["SECURITY_CALLS"]).read_text().splitlines()]
    assert all(not call["input"] for call in calls)


@pytest.mark.parametrize(
    "failure", ["FAKE_OP_FAIL", "FAKE_OP_LONG", "SECURITY_FAIL", "SECURITY_SILENT_FAIL"]
)
def test_sync_error_is_redacted(fake_tools, failure):
    fake_tools[failure] = "1"
    result = invoke(fake_tools)
    assert result.returncode == 1
    assert "fake-secret" not in result.stdout + result.stderr
    if failure.startswith("FAKE_OP_"):
        assert_no_keychain_writes(fake_tools)


@pytest.mark.parametrize("value", [None, "", "   "])
def test_missing_or_empty_service_token_stops_before_op(fake_tools, value):
    state = {} if value is None else {"roadmap-op:service-account": value}
    Path(fake_tools["STORE"]).write_text(json.dumps(state))
    result = invoke(fake_tools)
    assert result.returncode == 1
    assert "roadmap-op / service-account" in result.stderr
    assert not Path(fake_tools["CALLS"]).exists()
    assert_no_keychain_writes(fake_tools)


def test_service_token_read_error_is_redacted(fake_tools):
    fake_tools["TOKEN_FAIL"] = "1"
    result = invoke(fake_tools)
    assert result.returncode == 1
    assert "fake-service-account-token" not in result.stdout + result.stderr
    assert not Path(fake_tools["CALLS"]).exists()
    assert_no_keychain_writes(fake_tools)


def test_service_token_trims_pasted_whitespace(fake_tools):
    Path(fake_tools["STORE"]).write_text(
        json.dumps({"roadmap-op:service-account": " fake-service-account-token \n"})
    )
    assert invoke(fake_tools).returncode == 0


def test_service_token_overrides_inherited_op_auth_and_stays_out_of_output(fake_tools):
    fake_tools.update(
        OP_SERVICE_ACCOUNT_TOKEN="inherited-token",
        OP_CONNECT_HOST="https://example.invalid",
        OP_CONNECT_TOKEN="inherited-connect-token",
        OP_SESSION="inherited-session",
        OP_SESSION_example="inherited-session",
        OP_DEBUG="true",
    )
    result = invoke(fake_tools)
    assert result.returncode == 0
    calls = Path(fake_tools["CALLS"]).read_text()
    state = json.loads(Path(fake_tools["STORE"]).read_text())
    for token in ("fake-service-account-token", "inherited-token", "inherited-connect-token"):
        assert token not in result.stdout + result.stderr + calls
        assert all(
            token not in value
            for key, value in state.items()
            if key != "roadmap-op:service-account"
        )
    child = invoke(
        fake_tools,
        "--exec",
        sys.executable,
        "-c",
        "import os,json; print(json.dumps([k for k in os.environ if k.startswith('OP_')]))",
    )
    assert child.returncode == 0
    assert json.loads(child.stdout) == []


@pytest.mark.parametrize(
    "failure,number",
    [
        ("FAKE_OP_FAIL_SECOND", "1"),
        ("SECURITY_FAIL_AT", "1"),
        ("SECURITY_FAIL_AT", "2"),
        ("SECURITY_BAD_READ_AT", "1"),
        ("SECURITY_BAD_READ_AT", "2"),
        ("SECURITY_FAIL_AFTER_AT", "2"),
    ],
)
def test_failed_sync_and_retry_never_expose_mixed_values(fake_tools, failure, number):
    fake_tools["FAKE_OP_VALUE"] = "old-set"
    assert invoke(fake_tools).returncode == 0
    assert json.loads(execute(fake_tools).stdout) == expected("old-set")
    Path(fake_tools["COUNTS"]).unlink()
    Path(fake_tools["CALLS"]).unlink()
    fake_tools.update(FAKE_OP_VALUE="new-set", **{failure: number})
    assert invoke(fake_tools).returncode == 1
    fake_tools.pop(failure)
    result = execute(fake_tools)
    assert result.returncode == 0
    # 公開する参照の書き込み後に応答・照合だけ失敗した場合も、検査済みの一式になる。
    current = json.loads(result.stdout)
    assert current in (expected("old-set"), expected("new-set"))
    if (
        failure == "FAKE_OP_FAIL_SECOND"
        or (failure == "SECURITY_FAIL_AT")
        or (failure == "SECURITY_BAD_READ_AT" and number == "1")
    ):
        assert current == expected("old-set")
    assert invoke(fake_tools).returncode == 0
    assert json.loads(execute(fake_tools).stdout) == expected("new-set")


def test_exec_without_active_bundle_ignores_old_individual_items(fake_tools):
    Path(fake_tools["STORE"]).write_text(
        json.dumps({"roadmap-dev:GITHUB_CLIENT_ID": "old-partial-value"})
    )
    assert json.loads(execute(fake_tools).stdout) == {}
    assert not Path(fake_tools["CALLS"]).exists()


def test_exec_reads_only_one_verified_bundle_and_never_op(fake_tools):
    assert invoke(fake_tools).returncode == 0
    Path(fake_tools["CALLS"]).unlink()
    Path(fake_tools["SECURITY_CALLS"]).unlink()
    assert json.loads(execute(fake_tools).stdout) == expected("fake-secret-value")
    assert not Path(fake_tools["CALLS"]).exists()
    calls = [
        json.loads(line) for line in Path(fake_tools["SECURITY_CALLS"]).read_text().splitlines()
    ]
    assert len(calls) == 2
    assert all("roadmap-dev" in call["args"] for call in calls)


def test_invalid_active_bundle_does_not_start_child(fake_tools):
    assert invoke(fake_tools).returncode == 0
    path = Path(fake_tools["STORE"])
    state = json.loads(path.read_text())
    state["roadmap-dev:bundle-" + state["roadmap-dev:active-bundle"]] = json.dumps(
        {"GITHUB_CLIENT_ID": "partial"}
    )
    path.write_text(json.dumps(state))
    result = execute(fake_tools)
    assert result.returncode == 1
    assert result.stdout == ""


@pytest.mark.parametrize(
    "suffix",
    [
        "",
        "/",
        "/item",
        "/item/",
        "//field",
        "/item//field",
        "/item/section/field/extra",
        "/item/field?x=1",
        "/item/field\n",
        "/../field",
    ],
)
def test_incomplete_reference_stops_before_credentials(fake_tools, suffix):
    fake_tools["ROADMAP_OP_DEV_COOKIE_SECRET_REF"] = "op://fixture-secrets" + suffix
    result = invoke(fake_tools)
    assert result.returncode == 1
    assert not Path(fake_tools["SECURITY_CALLS"]).exists()
    assert not Path(fake_tools["CALLS"]).exists()


def test_section_reference_is_complete(fake_tools):
    ref = "op://fixture-secrets/item/section/field"
    fake_tools.update(ROADMAP_OP_DEV_COOKIE_SECRET_REF=ref, FAKE_OP_EXTRA_REFS=json.dumps([ref]))
    assert invoke(fake_tools).returncode == 0


@pytest.mark.parametrize(
    "setting",
    [
        "ROADMAP_OP_DEV_COOKIE_SECRET_REF",
        "ROADMAP_OP_DEV_COOKIE_SECRET_FIELD",
        "ROADMAP_OP_COOKIE_SECRET_DEV_ITEM",
    ],
)
def test_empty_reference_settings_stop_before_credentials(fake_tools, setting):
    fake_tools[setting] = ""
    assert invoke(fake_tools).returncode == 1
    assert not Path(fake_tools["SECURITY_CALLS"]).exists()
    assert not Path(fake_tools["CALLS"]).exists()


def cloudflare_exec(env):
    return invoke(
        env,
        "--exec",
        "--stage",
        "cloudflare",
        sys.executable,
        "-c",
        "import os,json; print(json.dumps({k:v for k,v in os.environ.items() if k.startswith(('CLOUDFLARE_', 'OP_', 'ROADMAP_KEYCHAIN_'))}))",
    )


def test_cloudflare_exec_reads_verified_bundle_without_op(fake_tools):
    assert invoke(fake_tools, "--stage", "cloudflare").returncode == 0
    Path(fake_tools["CALLS"]).unlink()
    fake_tools.update(
        OP_SERVICE_ACCOUNT_TOKEN="inherited",
        CLOUDFLARE_API_TOKEN="old",
        ROADMAP_KEYCHAIN_COOKIE_SECRET="old",
    )
    result = cloudflare_exec(fake_tools)
    assert result.returncode == 0
    assert json.loads(result.stdout) == {
        "CLOUDFLARE_API_TOKEN": "fake-secret-value",
        "CLOUDFLARE_ACCOUNT_ID": "fake-secret-value",
    }
    assert not Path(fake_tools["CALLS"]).exists()
    records = [
        json.loads(line) for line in Path(fake_tools["SECURITY_CALLS"]).read_text().splitlines()
    ]
    assert all("fake-secret-value" not in str(record["args"]) for record in records)


@pytest.mark.parametrize("payload", [None, "{}", '{"CLOUDFLARE_API_TOKEN":"partial"}', "not-json"])
def test_cloudflare_exec_missing_or_invalid_bundle_stops(fake_tools, payload):
    if payload is not None:
        assert invoke(fake_tools, "--stage", "cloudflare").returncode == 0
        path = Path(fake_tools["STORE"])
        state = json.loads(path.read_text())
        state["roadmap-cloudflare:bundle-" + state["roadmap-cloudflare:active-bundle"]] = payload
        path.write_text(json.dumps(state))
    fake_tools["CLOUDFLARE_API_TOKEN"] = "inherited-must-not-fallback"
    result = cloudflare_exec(fake_tools)
    assert result.returncode == 1
    assert result.stdout == ""
    assert "inherited-must-not-fallback" not in result.stderr
    if payload is None:
        assert "repo:secrets:sync -- --stage cloudflare" in result.stderr


@pytest.mark.parametrize("operation", ["counts", "export"])
@pytest.mark.parametrize("remote,bundle", [(False, False), (True, True), (True, False)])
@pytest.mark.parametrize("relative_root", [False, True])
def test_migration_authenticates_only_remote_wrangler(
    fake_tools, operation, remote, bundle, relative_root
):
    from roadmap.admin import COUNTED
    from roadmap.migrate import TABLES

    tools = Path(fake_tools["CALLS"]).parent / "bin"
    pnpm = tools / "pnpm"
    pnpm.write_text(
        f"#!{sys.executable}\n"
        "import json,os,sys\n"
        "from pathlib import Path\n"
        "assert Path.cwd() == Path(os.environ['D1_EXPECTED_CWD'])\n"
        "remote = '--remote' in sys.argv\n"
        "keys = ('CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID')\n"
        "assert all(os.environ.get(k) == 'fake-secret-value' if remote else k not in os.environ for k in keys)\n"
        "assert not any(k.startswith('OP_') for k in os.environ) if remote else True\n"
        "Path(os.environ['D1_CALLS']).write_text(json.dumps(sys.argv[1:]))\n"
        "print(os.environ['D1_RESPONSE'])\n"
    )
    pnpm.chmod(0o755)
    for name in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"):
        fake_tools.pop(name, None)
    fake_tools["D1_CALLS"] = str(tools.parent / "d1.json")
    repository = SCRIPT.parent.parent
    fake_tools["D1_EXPECTED_CWD"] = str(repository)
    fake_tools["ROADMAP_ROOT"] = repository.name if relative_root else str(repository)
    if operation == "counts":
        response = [{"success": True, "results": [{name: 0 for name in COUNTED}]}]
        code = "from roadmap.admin import counts; counts('DB',cwd=root,local=local,persist_to=None)"
    else:
        response = [{"success": True, "results": []} for name in TABLES]
        code = "from roadmap.migrate import read_d1; read_d1('DB',cwd=root,local=local)"
    fake_tools["D1_RESPONSE"] = json.dumps(response)
    if bundle:
        assert invoke(fake_tools, "--stage", "cloudflare").returncode == 0
        Path(fake_tools["SECURITY_CALLS"]).unlink()
        Path(fake_tools["CALLS"]).unlink()
    code = f"from roadmap.store import find_root; root=find_root(); local={not remote!r}; " + code
    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=repository.parent,
        env=fake_tools,
        capture_output=True,
        text=True,
    )
    if remote and not bundle:
        assert result.returncode != 0
        assert not Path(fake_tools["D1_CALLS"]).exists()
        assert not Path(fake_tools["CALLS"]).exists()
        return
    assert result.returncode == 0, result.stderr
    arguments = json.loads(Path(fake_tools["D1_CALLS"]).read_text())
    assert ("--remote" if remote else "--local") in arguments
    assert "fake-secret-value" not in result.stdout + result.stderr + str(arguments)
    assert Path(fake_tools["SECURITY_CALLS"]).exists() is remote
    assert not Path(fake_tools["CALLS"]).exists()
