"""工程バッジの実際の CSS で、小さい文字のコントラストを確かめる。"""

import json
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
CSS = (ROOT / "web/roadmap.css").read_text()
PHASES = json.loads((ROOT / "schema/roadmap.schema.json").read_text())["$defs"]["phase"]["enum"]


def luminance(hex_color):
    rgb = hex_color.removeprefix("#")
    if len(rgb) == 3:
        rgb = "".join(c * 2 for c in rgb)
    channels = [int(rgb[i : i + 2], 16) / 255 for i in (0, 2, 4)]
    linear = [s / 12.92 if s <= 0.04045 else ((s + 0.055) / 1.055) ** 2.4 for s in channels]
    return sum(c * w for c, w in zip(linear, (0.2126, 0.7152, 0.0722), strict=True))


def contrast(a, b):
    low, high = sorted((luminance(a), luminance(b)))
    return (high + 0.05) / (low + 0.05)


@pytest.mark.parametrize("index,phase", list(enumerate(PHASES)))
def test_phase_badge_contrast_in_both_themes(index, phase):
    foreground = re.search(r"\.ph\{[^}]*color:(#[\da-f]+)", CSS)[1]
    background = re.search(rf"\.ph\.ph-{index}\{{background:(#[\da-f]{{6}})\}}", CSS)[1]
    # 白文字とテーマ共通の不透明背景なので、周囲のライト・ダークの背景色に依存しない。
    assert foreground == "#fff"
    assert contrast(foreground, background) >= 4.5, phase


def test_unset_phase_contrast_in_both_themes():
    themes = re.findall(r":root\{([^}]+)\}", CSS)
    assert len(themes) == 2
    for variables in themes:
        foreground = re.search(r"--fg:(#[\da-f]+)", variables)[1]
        background = re.search(r"--line:(#[\da-f]+)", variables)[1]
        assert contrast(foreground, background) >= 4.5
