#!/usr/bin/env python3
"""Copies sounds/*.ogg and fonts/*.ttf into the BIRDS and FONTS tables at the end of parentslop-screentime,
because updates only replace that one file. Run it after changing either, then release.sh."""
import base64
import os
import re
import textwrap
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
AGENT = os.path.join(HERE, "parentslop-screentime")


def table(name, folder, ending, pack):
    out = [f"{name} = {{\n"]
    for file in sorted(n for n in os.listdir(os.path.join(HERE, folder)) if n.endswith(ending)):
        with open(os.path.join(HERE, folder, file), "rb") as f:
            data = base64.b64encode(pack(f.read())).decode()
        out.append(f'    "{file[:-len(ending)]}": """\n' + "\n".join(textwrap.wrap(data, 118)) + '\n""",\n')
    return "".join(out) + "}\n"


if __name__ == "__main__":
    with open(AGENT, encoding="utf-8") as f:
        src = f.read()
    for args in (("BIRDS", "sounds", ".ogg", bytes), ("FONTS", "fonts", ".ttf", lambda b: zlib.compress(b, 9))):
        src, n = re.subn(rf"^{args[0]} = \{{\n.*?^\}}\n", lambda m: table(*args), src, flags=re.S | re.M)
        if n != 1:
            raise SystemExit(f"can't find the {args[0]} table")
    with open(AGENT, "w", encoding="utf-8") as f:
        f.write(src)
    print(f"embedded; the agent is now {len(src) // 1024} KB")
