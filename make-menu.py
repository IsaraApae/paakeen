"""Draw the LINE chat menu (public/menu.jpg) in the web app's style.

Run: python3 make-menu.py
It writes menu-source.svg on any system, and on macOS also renders public/menu.jpg from it (with qlmanage and sips).
Elsewhere, render the SVG's middle 2500x1686 to a JPEG under 1 MB some other way, such as a headless browser with the
Noto Sans Thai font loaded (the loopless Thai font closest to the iPhone's Sukhumvit Set).
The tile boxes below must match MENU_TILES in src/index.js; bump MENU_VERSION there after changing the image.
"""
import os
import platform
import subprocess
import tempfile

W, H = 2500, 1686
# LINE shows the menu as wide as the phone, so it is drawn in the app's own points on a 375-point-wide phone: every size
# below is the one in public/index.html, and text, icons and corners come out as large in the chat as in the app.
S = W / 375
LABEL, LABEL2, RED, RED_TEXT = "#17171A", "#6B6B73", "#FF6961", "#B03F3A"
ICON = {
    "home": "M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
    "bars": "M6 20v-6M12 20V4M18 20v-9",
    "pie": "M21 12a9 9 0 1 1-9-9v9zM15 3.5A9 9 0 0 1 20.5 9H15z",
    "list": "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
    "gear": "M4 6h10M18 6h2M4 12h2M10 12h10M4 18h8M16 18h4M16 4a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM8 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM14 16a2 2 0 1 0 0 4 2 2 0 0 0 0-4z",
    "help": "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7M12 17h.01",
    "chat": "M4 5h16v11H10l-6 4z",
    "plus": "M12 5v14M5 12h14",
    "chevron": "M9 6l6 6-6 6",
}
# Laid out like the app: its red + to record an entry, the two chat actions as rows with a red badge (like สรุป's
# รายงานประจำเดือน), and along the bottom its menu bar, with สรุป in red as when the app opens.
SIDE, GAP, EDGE = 16, 12, 14
BAR_H = 60
TOP_H = H / S - 2 * EDGE - GAP - BAR_H
ROW_H = (TOP_H - GAP) / 2
ADD_W = 150
ROW_X, ROW_W = SIDE + ADD_W + GAP, 375 - 2 * SIDE - ADD_W - GAP
BAR = (SIDE, EDGE + TOP_H + GAP, 375 - 2 * SIDE, BAR_H)
TAB_W = (BAR[2] - 8) / 5
TABS = [("sum", "home", "สรุป"), ("ana", "bars", "วิเคราะห์"), ("bud", "pie", "หมวดหมู่"), ("list", "list", "รายการ"), ("set", "gear", "ตั้งค่า")]
# key, box (x, y, w, h) in points, icon, label, subtitle lines
TILES = [
    ("add", (SIDE, EDGE, ADD_W, TOP_H), "plus", "จดรายการ", ["พิมพ์ ส่งสลิป หรือ", "ส่งเสียงในแชตก็ได้"]),
    ("sum", (ROW_X, EDGE, ROW_W, ROW_H), "chat", "สรุปในแชต", ["ยอดรอบนี้"]),
    ("help", (ROW_X, EDGE + ROW_H + GAP, ROW_W, ROW_H), "help", "วิธีใช้", ["พิมพ์อะไรได้บ้าง"]),
] + [("tab:" + key, (BAR[0] + 4 + i * TAB_W, BAR[1], TAB_W, BAR_H), ic, label, None) for i, (key, ic, label) in enumerate(TABS)]
FONT = "font-family=\"'Sukhumvit Set', 'Noto Sans Thai', Thonburi, -apple-system, sans-serif\""


def icon(name, cx, cy, size, colour, width):
    return (f'<g transform="translate({cx - size / 2:.2f} {cy - size / 2:.2f}) scale({size / 24:.4f})" fill="none" stroke="{colour}" '
            f'stroke-width="{width}" stroke-linecap="round" stroke-linejoin="round"><path d="{ICON[name]}"/></g>')


def card(x, y, w, h, r):
    return f'<rect x="{x:.2f}" y="{y:.2f}" width="{w:.2f}" height="{h:.2f}" rx="{r}" fill="#FFFFFF" filter="url(#lift)"/>'


def text(x, y, size, weight, colour, words, more=""):
    return f'<text x="{x:.2f}" y="{y:.2f}" {FONT} font-weight="{weight}" font-size="{size}" fill="{colour}"{more}>{words}</text>'


def svg():
    # qlmanage renders a square thumbnail, so draw on a square canvas and crop the middle afterwards
    out = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{W}" viewBox="0 0 {W} {W}">', """<defs>
  <linearGradient id="btn" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FF6961"/><stop offset="1" stop-color="#C24A44"/></linearGradient>
  <filter id="lift" x="-10%" y="-20%" width="120%" height="150%"><feDropShadow dx="0" dy="5" stdDeviation="6" flood-color="#000" flood-opacity=".06"/><feDropShadow dx="0" dy=".5" stdDeviation=".8" flood-color="#000" flood-opacity=".04"/></filter>
  <filter id="glow" x="-40%" y="-40%" width="180%" height="200%"><feDropShadow dx="0" dy="4" stdDeviation="4" flood-color="#C24A44" flood-opacity=".3"/></filter>
</defs>""", f'<rect width="{W}" height="{W}" fill="#F5F5F7"/>', f'<g transform="translate(0 {(W - H) // 2}) scale({S:.5f})">']
    out.append(card(*BAR, BAR_H / 2))  # the tabs share one capsule, as in the app
    for key, (x, y, w, h), ic, label, sub in TILES:
        if key == "add":  # the app's + button: the red gradient with its soft red ring
            out.append(card(x, y, w, h, 24))
            cx, cy = x + 14 + 34, y + 13 + 34
            out.append(f'<circle cx="{cx}" cy="{cy}" r="34" fill="{RED}" fill-opacity=".15"/>')
            out.append(f'<circle cx="{cx}" cy="{cy}" r="29" fill="url(#btn)" filter="url(#glow)"/>')
            out.append(icon(ic, cx, cy, 26, "#FFFFFF", 2.2))
            out.append(text(x + 16, y + h - 44, 22, 800, LABEL, label, ' letter-spacing="-.4"'))
            for i, line in enumerate(sub):
                out.append(text(x + 16, y + h - 26 + i * 16, 12, 400, LABEL2, line))
        elif sub:  # สรุปในแชต and วิธีใช้: a row of the app, with its badge, name, grey line and arrow
            mid = y + h / 2
            out.append(card(x, y, w, h, 24))
            out.append(f'<rect x="{x + 14}" y="{mid - 19:.2f}" width="38" height="38" rx="12" fill="{RED}" fill-opacity=".15"/>')
            out.append(icon(ic, x + 33, mid, 20, RED_TEXT, 2))
            out.append(text(x + 62, mid - 2, 16, 600, LABEL, label))
            out.append(text(x + 62, mid + 17, 12.5, 400, LABEL2, sub[0]))
            out.append(f'<g opacity=".55">{icon("chevron", x + w - 18, mid, 15, LABEL2, 2)}</g>')
        else:  # a tab of the bar: the icon over its name
            cx, on = x + w / 2, key == "tab:sum"
            out.append(icon(ic, cx, y + 22, 24, RED_TEXT if on else LABEL, 1.8))
            out.append(text(cx, y + 48.5, 11.5, 600 if on else 500, RED_TEXT if on else LABEL, label, ' text-anchor="middle"'))
    out += ["</g>", "</svg>"]
    return "\n".join(out)


if __name__ == "__main__":
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, "menu-source.svg"), "w", encoding="utf-8", newline="\n") as f:
        f.write(svg() + "\n")
    if platform.system() == "Darwin":
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run(["qlmanage", "-t", "-s", str(W), "-o", tmp, os.path.join(here, "menu-source.svg")], check=True, capture_output=True)
            png = os.path.join(tmp, "menu-source.svg.png")
            subprocess.run(["sips", "-c", str(H), str(W), png, "--out", png], check=True, capture_output=True)
            subprocess.run(["sips", "-s", "format", "jpeg", "-s", "formatOptions", "92", png, "--out", os.path.join(here, "public", "menu.jpg")], check=True, capture_output=True)
    else:
        print(f"wrote menu-source.svg; render its middle {W}x{H} to public/menu.jpg (see the note at the top)")
    print("tiles for MENU_TILES:", [[*(round(n * S) for n in box), key] for key, box, *_ in TILES])
