# ACP transcript rendering benchmark

Herdr App 0.1.21 on Linux, isolated Xvfb (1280×900 screen, 1280×820 app window, software rendering). Synthetic mixed histories, no live agent or personal history. The primary comparison uses upstream `72948ae` and the performance branch at `55388f4`. The latter includes the geometry-first edge check. The incremental comparison uses `6fdb6de` against `55388f4`.

![Native frame-work comparison](frame-work.png)

## Primary comparison

500 synthetic transcript items, three independent paired launches (AB/BA/AB), identical wheel-input sequence, three native HUD observations per launch. Summarize each launch by its median and then take the median across launches.

| Metric | Upstream | Candidate |
|---|---:|---:|
| HUD frame work | 104.0 ms | 6.4 ms |
| HUD P95 frame work | 120.5 ms | 8.0 ms |
| HUD memory reading | 221 MB | 100 MB |
| HUD frame interval | 126.3 ms | 35.0 ms |

The HUD P95 is a median of displayed P95 readings, not a pooled percentile of all frames. These are native work-time measurements, not presented FPS or input-to-photon latency. A frame budget of 16.7 ms is a reference for 60 Hz, not a claim that the test achieves that presentation rate.

## Incremental optimization and streaming

At 5,000 mixed items, the geometry-first check reduced the median per-run mean JavaScript time per history-edge check from 2.739 ms to 0.102 ms, without a meaningful additional difference in frame work (6.5 vs. 6.7 ms). There is no added graphics or row cache. A separate exploratory streaming launch (500 items) had 9.1 ms median HUD frame work and 11.7 ms median HUD P95; JavaScript render calls averaged 2.13 ms. This single launch does not establish a general streaming performance bound.

## Reproduction

Requires Herdr App and herdr-core (`hc`) on PATH, Python 3, Xvfb, xdotool and the source checkouts being compared. Use an isolated X display:

```sh
mkdir -p /tmp/acp-results
xvfb-run -a -s '-screen 0 1280x900x24' ./run.sh /path/to/checkout mixed upstream-1 /tmp/acp-results 500
```

Repeat on each checkout, using distinct labels and alternating the order. The driver uses a scratch HOME, app config, core socket and synthetic transcript; it does not modify the source checkout or start model inference. Use `mixed` with 5,000 items for the incremental check, or `stream` with 500 items for the exploratory streaming case. The three HUD values per launch were transcribed from the captured screenshots. The JSON file retains all those observations and the instrumented JavaScript timings. Run `python3 chart.py` with matplotlib and numpy to regenerate the graph.

The original checker-only benchmark (`tools/bench-transcript.mjs`) remains a supplementary bounded-render regression check. It measures description construction/materialization, not frame performance.

- [Raw measurements](measurements.json)
- [Primary HUD readings](primary-huds.png)
- [Incremental and streaming HUD readings](incremental-huds.png)
