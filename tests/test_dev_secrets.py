import json
import os
import subprocess
from pathlib import Path

import pytest

REPOSITORY = Path(__file__).resolve().parents[1]


def test_deploy_button_secret_inputs_exclude_local_login_and_time_zone():
    required = {
        "GITHUB_CLIENT_ID",
        "GITHUB_CLIENT_SECRET",
        "COOKIE_SECRET",
        "ALLOWED_GITHUB_LOGINS",
    }
    example = (REPOSITORY / ".dev.vars.example").read_text()
    values = dict(
        line.split("=", 1) for line in example.splitlines() if line and not line.startswith("#")
    )
    assert set(values) == required
    assert all(value == "" for value in values.values())
    assert not (REPOSITORY / ".env.example").exists()
    result = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            "import {unstable_readConfig} from 'wrangler';"
            "const config = unstable_readConfig({config:'wrangler.jsonc'}, {useRedirectIfAvailable:false});"
            "console.log(JSON.stringify({vars:config.vars,secrets:config.secrets}));",
        ],
        cwd=REPOSITORY,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
    config = json.loads(result.stdout)
    assert config["vars"] == {"TIME_ZONE": "Asia/Tokyo"}
    assert set(config["secrets"]["required"]) == required
    descriptions = json.loads((REPOSITORY / "package.json").read_text())["cloudflare"]["bindings"]
    assert set(descriptions) == required | {"TIME_ZONE"}


@pytest.mark.parametrize("keychain", [False, True])
def test_vite_worker_receives_keychain_with_dev_vars_fallback(tmp_path, keychain):
    (tmp_path / "wrangler.jsonc").write_text(
        json.dumps(
            {
                "name": "fake-secret-test",
                "main": "index.ts",
                "compatibility_date": "2026-12-01",
                "d1_databases": [{"binding": "DB", "database_name": "fake-data"}],
                "durable_objects": {"bindings": [{"name": "PROBE", "class_name": "Probe"}]},
                "migrations": [{"tag": "v1", "new_sqlite_classes": ["Probe"]}],
                "vars": {"TIME_ZONE": "Asia/Tokyo"},
                "secrets": {
                    "required": [
                        "GITHUB_CLIENT_ID",
                        "GITHUB_CLIENT_SECRET",
                        "COOKIE_SECRET",
                        "ALLOWED_GITHUB_LOGINS",
                    ]
                },
            }
        )
    )
    (tmp_path / "index.ts").write_text(
        "export class Probe {async fetch() {return new Response('ok')}}\n"
        "export default {async fetch(request, env) {"
        "const db = await env.DB.prepare('SELECT 1 AS ok').first();"
        "const obj = env.PROBE.get(env.PROBE.idFromName('test'));"
        "return Response.json({id:env.GITHUB_CLIENT_ID,cookie:env.COOKIE_SECRET,"
        "login:env.DEV_LOGIN,db:db.ok,object:await (await obj.fetch('https://example.com')).text()})}}"
    )
    original = "GITHUB_CLIENT_ID=fake-file-id\nGITHUB_CLIENT_SECRET=fake-client-secret\nCOOKIE_SECRET=fake-cookie\nALLOWED_GITHUB_LOGINS=dev:0\nDEV_LOGIN=fake-dev\n"
    (tmp_path / ".dev.vars").write_text(original)
    code = """
const {createServer} = await import(process.env.VITE_IMPORT);
const server = await createServer({root:process.env.TEST_ROOT,configFile:process.env.TEST_CONFIG,logLevel:'silent',server:{host:'127.0.0.1',port:0}});
try {
  await server.listen();
  const address = server.httpServer.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/probe`);
  console.log('RESULT:' + JSON.stringify(await response.json()));
} finally {await server.close();}
"""
    env = {k: v for k, v in os.environ.items() if not k.startswith("ROADMAP_KEYCHAIN_")}
    env.update(
        VITE_IMPORT=str(REPOSITORY / "node_modules/vite/dist/node/index.js"),
        TEST_ROOT=str(tmp_path),
        TEST_CONFIG=str(REPOSITORY / "vite.config.ts"),
        WRANGLER_WRITE_LOGS="false",
        WRANGLER_SEND_METRICS="false",
        ROADMAP_CUSTOM_DOMAIN="invalid-dev-domain/path",
    )
    if keychain:
        env["ROADMAP_KEYCHAIN_GITHUB_CLIENT_ID"] = "fake-keychain-id"
    result = subprocess.run(
        ["node", "--input-type=module", "-e", code],
        cwd=REPOSITORY,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stderr
    line = next(line for line in result.stdout.splitlines() if line.startswith("RESULT:"))
    assert json.loads(line.removeprefix("RESULT:")) == {
        "id": "fake-keychain-id" if keychain else "fake-file-id",
        "cookie": "fake-cookie",
        "login": "fake-dev",
        "db": 1,
        "object": "ok",
    }
    assert (tmp_path / ".dev.vars").read_text() == original
    assert list(tmp_path.glob(".env*")) == []


@pytest.mark.parametrize(
    "domain,workers_dev",
    [
        ("", ""),
        ("app.example.com", ""),
        ("example.com", ""),
        ("https://app.example.com/path", ""),
        ("App.example.com", ""),
        ("app.example.com.", ""),
        (" app.example.com", ""),
        ("*.example.com", ""),
        ("a" * 254 + ".com", ""),
        ("", "false"),
        ("app.example.com", "false"),
        ("", "true"),
        ("", "FALSE"),
        ("", "0"),
    ],
)
def test_build_custom_domain_is_optional_and_validated(tmp_path, domain, workers_dev):
    (tmp_path / "wrangler.jsonc").write_text(
        json.dumps(
            {
                "name": "fake-domain-test",
                "main": "index.ts",
                "compatibility_date": "2026-12-01",
            }
        )
    )
    (tmp_path / "index.ts").write_text("export default {fetch() {return new Response('ok')}}")
    (tmp_path / "index.html").write_text('<script type="module" src="/client.js"></script>')
    (tmp_path / "client.js").write_text("console.log('fake-client')")
    (tmp_path / ".dev.vars").write_text("DEV_LOGIN=dev\n")
    env = {k: v for k, v in os.environ.items() if not k.startswith("ROADMAP_")}
    env.update(
        VITE_IMPORT=str(REPOSITORY / "node_modules/vite/dist/node/index.js"),
        TEST_ROOT=str(tmp_path),
        TEST_CONFIG=str(REPOSITORY / "vite.config.ts"),
        ROADMAP_CUSTOM_DOMAIN=domain,
        ROADMAP_WORKERS_DEV=workers_dev,
        WRANGLER_WRITE_LOGS="false",
        WRANGLER_SEND_METRICS="false",
    )
    result = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            "const {createBuilder} = await import(process.env.VITE_IMPORT);"
            "const builder = await createBuilder({root:process.env.TEST_ROOT,configFile:process.env.TEST_CONFIG,logLevel:'silent'}); await builder.buildApp();",
        ],
        cwd=REPOSITORY,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    if workers_dev and (workers_dev != "false" or domain):
        assert result.returncode != 0
        assert "ROADMAP_WORKERS_DEV" in result.stderr
        return
    if domain not in ("", "app.example.com", "example.com"):
        assert result.returncode != 0
        assert "ROADMAP_CUSTOM_DOMAIN" in result.stderr
        return
    assert result.returncode == 0, result.stderr
    configs = list((tmp_path / "dist").rglob("wrangler.json"))
    assert len(configs) == 1
    config = json.loads(configs[0].read_text())
    assert "DEV_LOGIN" not in config.get("vars", {})
    assert "DEV_LOGIN" not in config.get("secrets", {}).get("required", [])
    if domain:
        assert config["routes"] == [{"pattern": domain, "custom_domain": True}]
        assert config["workers_dev"] is False
        assert config["preview_urls"] is False
    elif workers_dev == "false":
        assert not config.get("routes")
        assert config["workers_dev"] is False
        assert config["preview_urls"] is False
    else:
        assert not config.get("routes")
        assert config.get("workers_dev", True) is not False
