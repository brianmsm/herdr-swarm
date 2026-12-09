"""Reproduce the chart from manually transcribed native HUD samples."""
import json
from pathlib import Path
import matplotlib.pyplot as plt
import numpy as np
root = Path(__file__).parent
d = json.loads((root / "measurements.json").read_text())["summary"]
keys = ("frame_work_ms", "hud_p95_ms")
before = [d["mixed-500-original-"]["median_of_run_hud_medians"][k] for k in keys]
after = [d["mixed-500-gate-"]["median_of_run_hud_medians"][k] for k in keys]
fig, ax = plt.subplots(figsize=(8, 3.8))
y = np.arange(2)
bars = [
    ax.barh(y - 0.17, before, height=0.28, label="Upstream"),
    ax.barh(y + 0.17, after, height=0.28, label="PR #113"),
]
for series in bars:
    ax.bar_label(series, fmt="%.1f ms", padding=4, fontsize=11)
ax.axvline(1000/60, linestyle="--", linewidth=1.2, color="0.45", label="60 Hz work budget (16.7 ms)")
ax.set_yticks(y, ["Frame work", "HUD P95"])
ax.invert_yaxis()
ax.set_xlim(0, 150)
ax.set_xlabel("Milliseconds (lower is better)")
ax.set_title("ACP transcript scrolling · 500 synthetic items", loc="left", fontweight="bold")
ax.spines[["top", "right", "left"]].set_visible(False)
ax.grid(axis="x", alpha=0.18)
ax.set_axisbelow(True)
ax.legend(loc="upper center", bbox_to_anchor=(0.5,-0.27), ncol=3, fontsize=9, frameon=False)
fig.text(.01,.012,"3 paired launches · 3 native HUD readings/run · Xvfb, software rendering · not display FPS",fontsize=9)
fig.tight_layout(rect=(0.01,.07,0.99,.99))
fig.savefig(root / "frame-work.png", dpi=160, facecolor="white", bbox_inches="tight", pad_inches=.18)
