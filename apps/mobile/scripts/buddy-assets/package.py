#!/usr/bin/env python3
"""Zip animations/<preset>/<anim>.gif with a preview.html grid -> buddy-animations-256px.zip"""
import os, zipfile

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
P = ["classic", "kitty", "fox", "cool", "bunny", "dragon", "wizard", "dapper", "party", "snow-day", "dj", "visor-bot", "tilak"]
A = ["idle", "busy", "needs-you", "celebrate", "uh-oh", "surprised", "love", "sleeping"]

head = "".join(f"<th>{a}</th>" for a in A)
rows = "".join(
    f"<tr><th>{p}</th>" + "".join(f'<td><img src="{p}/{a}.gif" width=160 height=160 loading=lazy></td>' for a in A) + "</tr>"
    for p in P)
html = f"""<!doctype html><meta charset=utf-8><title>Shogo buddy · 13 presets × 8 animations</title>
<style>body{{margin:0;padding:16px;font:13px system-ui;background:#fff;color:#222}}h1{{font-size:16px}}
.wrap{{overflow-x:auto}}table{{border-collapse:collapse}}th{{font-weight:600;padding:6px;text-align:center;white-space:nowrap}}
td{{padding:2px}}tbody th{{text-align:right;text-transform:capitalize}}</style>
<h1>Shogo buddy — 13 presets × 8 animations (256×256 GIF, default backdrop)</h1>
<div class=wrap><table><thead><tr><th></th>{head}</tr></thead><tbody>{rows}</tbody></table></div>"""

out = "buddy-animations-256px.zip"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("buddy-256/preview.html", html)
    for p in P:
        for a in A:
            z.write(f"animations/{p}/{a}.gif", f"buddy-256/{p}/{a}.gif")
print(out, os.path.getsize(out) // 1024, "KB")
