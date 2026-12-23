#!/usr/bin/env python3
"""生成 Worker 的 public/：hugo 构建 → 内联 CSS/JS → 改写域名。部署前运行一次。"""
import pathlib
import re
import shutil
import subprocess
import tempfile

WORKER = pathlib.Path(__file__).resolve().parent
SITE = WORKER.parents[1]
OUT = WORKER / "public"
STATIC_FILES = ["apple-touch-icon.png", "site.webmanifest", "img/avatar.png", "js/vendor/html2canvas.min.js"]
# 顺序重要：先长后短
URL_REWRITES = [
    ("https://luxi.blog/dialectics/", "https://dialectics.xiluluke.com/"),
    ("https://luxi.blog/images/og-default.svg", "https://dialectics.xiluluke.com/img/avatar.png"),
    ("https://luxi.blog/", "https://xiluluke.com/"),
]

with tempfile.TemporaryDirectory() as tmp:
    pub = pathlib.Path(tmp)
    subprocess.run(["hugo", "build", "--quiet", "-d", tmp], cwd=SITE, check=True)
    html = (pub / "dialectics/index.html").read_text(encoding="utf-8")

    css = re.search(r'<link rel="stylesheet" href="/(assets/[^"]+)"[^>]*>', html)
    html = html.replace(css[0], f"<style>\n{(pub / css[1]).read_text(encoding='utf-8')}\n</style>")
    js = re.search(r'<script src="/(js/dialectics\.[^"]+)"[^>]*>\s*</script>', html)
    html = html.replace(js[0], f"<script>\n{(pub / js[1]).read_text(encoding='utf-8')}\n</script>")
    for old, new in URL_REWRITES:
        html = html.replace(old, new)
    assert "luxi.blog" not in html, "页面里仍有 luxi.blog"

    favicons = re.findall(r'href="/(img/favicon\.[^"]+)"', html)
    for name in STATIC_FILES + favicons:
        (OUT / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(pub / name, OUT / name)
    for name in ["index.html", "dialectics/index.html"]:
        (OUT / name).parent.mkdir(parents=True, exist_ok=True)
        (OUT / name).write_text(html, encoding="utf-8")

print(f"已生成 {OUT}（{len(html)} 字符）")
