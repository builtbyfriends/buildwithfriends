"""Makes the font for formulas from STIX Two Math, and the measures of its signs as Blood code.

`ui` draws letters by their code point, and the large brackets and the parts that long ones are made of have none. Here
each of them gets one in the private area. So do marks such as the hat, which a text engine wouldn't draw alone.

    pip install fonttools
    python3 math_font.py STIXTwoMath-Regular.ttf <math/tex of Blood> ../fonts ../markdown/signs.blood
"""

import re
import sys
from pathlib import Path
from fontTools import subset
from fontTools.ttLib import TTFont

src, tex, out, code = sys.argv[1:5]

f = TTFont(src)
cmap = f.getBestCmap()
table = f["MATH"].table
info = table.MathGlyphInfo
grows = table.MathVariants

# What the parser knows by name, and what is typed as it is.
wanted = set(range(0x20, 0x7F)) | set(range(0xA0, 0x180)) | set(range(0x370, 0x400)) | set(range(0x1D400, 0x1D800))
for path in Path(tex).rglob("*.blood"):
    if not path.name.endswith("_tests.blood"):
        wanted |= {int(x, 16) for x in re.findall(r"0x([0-9A-Fa-f]{2,5})", path.read_text())}
wanted |= set(range(0x2190, 0x2300))
wanted = {u for u in wanted if u in cmap}


def alone(u):
    """The place of a mark that goes on another letter."""
    if 0x300 <= u < 0x370:
        return 0xF700 + u - 0x300
    if 0x20D0 <= u < 0x2100:
        return 0xF800 + u - 0x20D0
    return u


letters = {alone(u): cmap[u] for u in wanted}
place = {}
for u, g in sorted(letters.items()):
    place.setdefault(g, u)
following = 0xE000


def place_of(glyph):
    global following
    if glyph not in place:
        place[glyph] = following
        letters[following] = glyph
        following += 1
    return place[glyph]


def values(coverage, records):
    return {g: r.Value for g, r in zip(coverage.glyphs, records)}


italics = values(info.MathItalicsCorrectionInfo.Coverage, info.MathItalicsCorrectionInfo.ItalicsCorrection)
tops = values(info.MathTopAccentAttachment.TopAccentCoverage, info.MathTopAccentAttachment.TopAccentAttachment)
glyf, hmtx = f["glyf"], f["hmtx"]

sizes, parts, growing = [], [], []
for across, coverage, found in ((0, grows.VertGlyphCoverage, grows.VertGlyphConstruction), (1, grows.HorizGlyphCoverage, grows.HorizGlyphConstruction)):
    for base, how in zip(coverage.glyphs, found):
        if base not in place:
            continue
        first_size, first_part, lean = len(sizes), len(parts), 0
        for x in how.MathGlyphVariantRecord:
            sizes.append((place_of(x.VariantGlyph), x.AdvanceMeasurement))
        if how.GlyphAssembly:
            lean = how.GlyphAssembly.ItalicsCorrection.Value
            for x in how.GlyphAssembly.PartRecords:
                parts.append((place_of(x.glyph), x.StartConnectorLength, x.EndConnectorLength, x.FullAdvance, x.PartFlags & 1))
        growing.append((place[base], across, first_size, len(sizes) - first_size, first_part, len(parts) - first_part, lean))
assert following < 0xF700

signs = []
for u, g in sorted(letters.items()):
    glyph = glyf[g]
    up, down = (glyph.yMax, -glyph.yMin) if glyph.numberOfContours else (0, 0)
    wide = hmtx[g][0]
    signs.append((u, wide, up, down, italics.get(g, 0), tops.get(g, round(wide / 2))))


def rows(name, comment, found):
    n = len(found[0])
    lines, line = [], ""
    for row in found:
        text = ", ".join(str(x) for x in row) + ", "
        if len(line) + len(text) > 150:
            lines.append(line.rstrip())
            line = ""
        line += text
    lines.append(line.rstrip())
    body = "\n".join("    " + x for x in lines)
    return f"/// {comment}\nconst {name}: [i32; {n * len(found)}] = [\n{body}\n]\n"


Path(code).write_text(
    "/// The measures of the font for formulas, in thousandths of its size. `tools/math_font.py` writes this file.\nnamespace seven\n\n"
    + rows("SIGNS", "Six for each sign: its code point, how wide it is, how far it goes up and down, how far it leans out at its top, and where a mark on it goes.", signs)
    + "\n"
    + rows("GROWING", "Seven for each sign that grows: its code point, 1 if it grows sideways, the first of its sizes and how many, the first of its parts and how many, and how far it leans out when it is made of parts.", sorted(growing))
    + "\n"
    + rows("SIZES", "Two for each larger sign: its code point and its size.", sizes)
    + "\n"
    + rows("PARTS", "Five for each part of a long sign: its code point, how much of its start and of its end may lie under the next one, its size, and 1 if it repeats.", parts)
)

order = f.getGlyphOrder()
for t in f["cmap"].tables:
    if t.isUnicode():
        t.cmap = {u: g for u, g in letters.items() if t.format == 12 or u < 0x10000}
o = subset.Options()
o.layout_features = []
o.name_IDs = ["*"]
o.notdef_outline = True
o.hinting = False
o.drop_tables += ["MATH", "DSIG", "GSUB", "GPOS", "GDEF"]
s = subset.Subsetter(o)
s.populate(unicodes=list(letters))
s.subset(f)
for r in f["name"].names:
    if r.nameID in (1, 4, 16):
        r.string = "Seven Math"
    if r.nameID == 6:
        r.string = "SevenMath-Regular"
f.save(f"{out}/STIXTwoMath-Signs.ttf")
print(len(signs), "signs,", len(growing), "grow,", following - 0xE000, "new places")
