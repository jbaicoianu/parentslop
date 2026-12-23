#!/usr/bin/env python3
"""Copies the .ogg files in this folder into the BIRDS table at the end of ../parentslop-screentime."""
import base64
import os
import re
import textwrap

HERE = os.path.dirname(os.path.abspath(__file__))
AGENT = os.path.join(HERE, "..", "parentslop-screentime")


def table():
    out = ["BIRDS = {\n"]
    for name in sorted(n for n in os.listdir(HERE) if n.endswith(".ogg")):
        with open(os.path.join(HERE, name), "rb") as f:
            data = base64.b64encode(f.read()).decode()
        out.append(f'    "{name[:-4]}": """\n' + "\n".join(textwrap.wrap(data, 118)) + '\n""",\n')
    return "".join(out) + "}\n"


if __name__ == "__main__":
    with open(AGENT, encoding="utf-8") as f:
        src = f.read()
    new, n = re.subn(r"^BIRDS = \{\n.*?^\}\n", lambda m: table(), src, flags=re.S | re.M)
    if n != 1:
        raise SystemExit("can't find the BIRDS table")
    with open(AGENT, "w", encoding="utf-8") as f:
        f.write(new)
    print(f"embedded; the agent is now {len(new) // 1024} KB")
