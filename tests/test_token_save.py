import io
import os
import runpy
import select
import subprocess
import sys
from pathlib import Path
from unittest.mock import Mock

import pytest

from roadmap.api import api_origin

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/token-save"


@pytest.mark.parametrize(
    "url",
    [
        "https://example.test",
        "https://example.test/",
        "http://localhost:5173/",
        "http://127.0.0.1:5173",
        "http://[::1]:5173",
    ],
)
def test_origin_is_same_as_cli(url):
    assert api_origin(url) == url.rstrip("/")


@pytest.mark.parametrize(
    "url",
    [
        "http://example.test",
        "https://user:secret@example.test",
        "https://example.test/path",
        "https://example.test?secret=x",
        "https://example.test/#x",
        "https://example.test:bad",
        "https://example.test\n",
        "file:///tmp/x",
        "http://localhost.evil.test",
        "https://example.test//",
    ],
)
def test_invalid_origin_never_calls_security(monkeypatch, url):
    run = Mock()
    monkeypatch.setattr(subprocess, "run", run)
    monkeypatch.setattr(sys, "argv", [str(SCRIPT), url])
    with pytest.raises(SystemExit):
        runpy.run_path(str(SCRIPT), run_name="__main__")
    run.assert_not_called()


@pytest.mark.parametrize("returncode", [0, 1])
def test_security_owns_hidden_input_and_can_update(monkeypatch, returncode):
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(sys, "argv", [str(SCRIPT), "https://example.test/"])
    terminal = io.StringIO()
    monkeypatch.setattr(terminal, "isatty", lambda: True)
    monkeypatch.setattr(sys, "stdin", terminal)
    monkeypatch.setattr(sys, "stdout", terminal)
    run = Mock(return_value=subprocess.CompletedProcess([], returncode))
    monkeypatch.setattr(subprocess, "run", run)
    with pytest.raises(SystemExit) as result:
        runpy.run_path(str(SCRIPT), run_name="__main__")
    assert result.value.code == returncode
    run.assert_called_once_with(
        [
            "security",
            "add-generic-password",
            "-U",
            "-s",
            "roadmap",
            "-a",
            "https://example.test",
            "-w",
        ],
        check=False,
    )
    # 入力や秘密値を Python が取得・転送する stdin/input/env 引数は一切ない。


@pytest.mark.parametrize("platform,tty", [("linux", True), ("darwin", False)])
def test_non_macos_or_non_terminal_is_rejected(monkeypatch, platform, tty):
    monkeypatch.setattr(sys, "platform", platform)
    monkeypatch.setattr(sys, "argv", [str(SCRIPT), "https://example.test"])
    terminal = io.StringIO()
    monkeypatch.setattr(terminal, "isatty", lambda: tty)
    monkeypatch.setattr(sys, "stdin", terminal)
    run = Mock()
    monkeypatch.setattr(subprocess, "run", run)
    with pytest.raises(SystemExit):
        runpy.run_path(str(SCRIPT), run_name="__main__")
    run.assert_not_called()


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS 専用の対話タスク")
def test_fake_security_receives_hidden_input_without_echo(tmp_path):
    fake = tmp_path / "security"
    fake.write_text(
        f"#!{sys.executable}\n"
        "import getpass, os, sys\n"
        "assert sys.argv[1:] == ['add-generic-password', '-U', '-s', 'roadmap', '-a', 'https://example.test', '-w']\n"
        "value = getpass.getpass('FAKE PASSWORD: ')\n"
        "assert value == 'synthetic-hidden-value'\n"
        "assert value not in str(sys.argv) and value not in str(dict(os.environ))\n"
        "print('FAKE_SAVED')\n"
    )
    fake.chmod(0o755)
    master, slave = os.openpty()
    process = subprocess.Popen(
        [sys.executable, str(SCRIPT), "https://example.test/"],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env={**os.environ, "PATH": str(tmp_path) + os.pathsep + os.environ["PATH"]},
        start_new_session=True,
    )
    os.close(slave)
    output = b""
    pasted = False
    try:
        while select.select([master], [], [], 10)[0]:
            try:
                part = os.read(master, 4096)
            except OSError:
                break
            if not part:
                break
            output += part
            if b"FAKE PASSWORD:" in output and not pasted:
                os.write(master, b"synthetic-hidden-value\n")
                pasted = True
        assert process.wait(timeout=10) == 0
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        os.close(master)
    assert pasted and b"FAKE_SAVED" in output
    assert b"synthetic-hidden-value" not in output
