"""Writes shaders/ui.metal: the Metal shaders of Blood's `ui`, with a plain blur under what floats.

    python3 tools/blur.py <folder of the ui package>

`ui` spaces the samples of its blur so far apart that text leaves a woven pattern. It also bends the blur at its edges.
The shaders have to fit the version of `ui` that the app is built with, so run this again when that changes.
"""
import re
import sys
from pathlib import Path

BLUR = """    // Samples half as far apart as `texel_step`, up to the same distance. Wider gaps let the lines of a text through.
    float4 acc = src.sample(s, in.uv);
    float sum = 1.0f;
    for (uint i = 1u; i <= 8u; i++) {
        float t = float(i) * 0.5f;
        float w = exp(-t * t / 5.92f);
        acc += (src.sample(s, in.uv + texel_step * t) + src.sample(s, in.uv - texel_step * t)) * w;
        sum += 2.0f * w;
    }
    return acc / sum;
}"""

FROST = "    float4 b = blurred.sample(s, pt / max(f.viewport_pt, float2(1.0f)));"


def swap(text, start, end, new):
    found = re.findall(re.escape(start) + ".*?" + re.escape(end), text, re.S)
    if len(found) != 1:
        sys.exit(f"ui has changed: {start!r} is there {len(found)} times")
    return text.replace(found[0], new)


mac = Path(sys.argv[1]) / "mac"
shaders = (mac / "shaders.metal.inc").read_text()
shaders = swap(shaders, "    float4 acc = src.sample(s, in.uv) * BLUR_WEIGHTS[0];", "\n}", BLUR)
shaders = swap(shaders, "constant float BLUR_WEIGHTS", "\n\n", "")
shaders = swap(shaders, "    float edge = exp(-max(-d, 0.0f) / 5.0f);", "(edge * 3.0f);\n", "")
shaders = swap(shaders, "    float4 b = blurred.sample(", ";", FROST)
shaders = swap(shaders, "// The blur under the panel, bent", "keeps its chroma.\n", "// The blur under the panel, as it is.\n")
shaders = swap(shaders, "// - Frosted backdrop: a 9-tap", "light of its own.\n", "// - Backdrop: a 17-tap separable Gaussian ping-pong at half-point resolution, laid inside the\n//   rounded rect of each QUAD_FROST overlay quad.\n")
shaders = swap(shaders, "// Frosted backdrop. vs_fullscreen", "taps are texel_step apart,", "// Backdrop. vs_fullscreen covers the target with one triangle; fs_blur is one direction of a\n// 17-tap separable Gaussian whose taps are half a texel_step apart,")
(Path(__file__).parent.parent / "shaders" / "ui.metal").write_text((mac / "ui_types.metal.inc").read_text() + shaders)
