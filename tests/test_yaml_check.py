import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/check_yaml.py"


@pytest.mark.parametrize(
    "filename,content,success",
    [
        ("pnpm-lock.yaml", "---\nvalue: 1\n---\nvalue: 2\n", True),
        ("other.yaml", "---\nvalue: 1\n---\nvalue: 2\n", False),
        ("pnpm-lock.yaml", "---\nvalue: 1\n---\nvalue: [\n", False),
    ],
)
def test_only_pnpm_lockfile_allows_multiple_yaml_documents(tmp_path, filename, content, success):
    (tmp_path / filename).write_text(content, encoding="utf-8")
    result = subprocess.run(
        [sys.executable, str(SCRIPT), filename], cwd=tmp_path, capture_output=True, timeout=30
    )
    assert (result.returncode == 0) is success
    if not success:
        assert b"expected" in result.stdout + result.stderr
