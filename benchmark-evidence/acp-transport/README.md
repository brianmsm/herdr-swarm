# Bridge message framing benchmark

The actual ACP Connection implementation from upstream 72948ae and the
transport fix ed462ea is exercised in Herdr App 0.1.21 using synthetic
JSON-RPC responses over localhost TCP. No model or user transcript.
The isolated Xvfb app has 64 static rows and a 16 ms timer.

Three alternating pairs (AB/BA/AB) run in one native window. A 4,023,749-byte
wire message contains a synthetic ASCII payload. The harness instruments
each socket-read processing interval and the timer's largest interval
during receipt. These are elapsed times, not display FPS or CPU profiles.

| Median | Upstream | Candidate |
| --- | ---: | ---: |
| Complete receipt | 6562.5 ms | 22.7 ms |
| JS processing | 6518.0 ms | 6.0 ms |
| Largest timer interval | 163.2 ms | 17.1 ms |
| Bytes scanned | 172,612,037 | 4,023,749 |

## Reproduce

Requires Herdr App and hc on PATH, Python 3, bash and Xvfb. Use source
checkouts of the revisions above and a separate output directory:

```sh
xvfb-run -a -s '-screen 0 1280x900x24' ./run.sh \
  /path/to/upstream /path/to/transport-fix /tmp/transport-results
```

The driver creates a scratch HOME, app profile, core socket and synthetic
echo server. It never uses an existing agent or profile. See
[measurements.json](measurements.json) for all six observations and medians.
The native watchdog behavior was separately checked with a healthy
localhost responder: the 30-second ping cycle hit the native read timeout,
whereas the 20-second cycle remained connected for the observation period.
The repository's mod-transport tests exercise the actual watchdog functions
with a deterministic clock.

Related: [rendering optimization #113](https://github.com/shakefu/herdr-swarm/pull/113),
[Herdr App socket lifetime #1915](https://github.com/herdrdev/herdr-app/issues/1915).
