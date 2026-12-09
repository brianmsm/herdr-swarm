#!/bin/bash
set -eu
realhome="$HOME"
src="$1"
profile="$2"
label="$3"
audit="$4"
count="$5"
app_bin=$(command -v herdr-app)
core_bin=$(command -v hc)
case "$label" in ""|*[!a-zA-Z0-9._-]*) exit 2;; esac
test -d "$audit" && test ! -e "$audit/$label"
# Invoke only under xvfb-run, with its private DISPLAY and a fresh profile.
test -n "${DISPLAY:-}"
scratch=$(mktemp -d /tmp/hsma.XXXXXX)
mkdir -p "$scratch"/{home,app/mods,config,data,state,runtime}
chmod 700 "$scratch/runtime"
printf '{"frame.welcomed":"skipped"}\n' > "$scratch/app/shared.json"
cp -r "$src/mods/acp" "$scratch/app/mods/acp"
export SCROLL_PROBE_ROOT="$scratch"
python3 - "$scratch/app/mods/acp/main.js" "$profile" "$count" <<'PY'
from pathlib import Path
import sys
p=Path(sys.argv[1]);s=p.read_text()
i=s.index('    cx.spawn(async (cx) => {\n      for (;;) {\n        const c = await nextCommand();')
m='    cx.spawn(async (cx) => this.start(cx));'
j=s.index(m,i)+len(m)
profile=sys.argv[2]
assert profile in ('mixed','stream')
count=int(sys.argv[3]); assert 0 < count <= 10000
fixture = r"""
    const transcript = [], toolCalls = {};
    for(let i=0;i<COUNT;i++){
      const turn=Math.floor(i/40)+1;
      if(i%10===0){
        transcript.push({turn,role:"agent",text:"Synthetic response "+i+"\n\n| Item | Result |\n|---|---|\n| Example | Complete |\n\n"+(i%7===0?"More text. ".repeat(110):"Short explanatory paragraph.")});
      }else if(i%40===1) transcript.push({turn,role:"user",text:"Synthetic question "+i});
      else {
        const toolCallId="synthetic-"+i;
        const title=i%3===0?"printf 'synthetic line'\n".repeat(12):"printf 'synthetic command'";
        const content=i%31===0?[{type:"diff",path:"example.txt",oldText:"old\n",newText:"new\n"}]:[{type:"content",content:{type:"text",text:"synthetic output\n".repeat(20)}}];
        toolCalls[toolCallId]={toolCallId,turn,kind:i%31===0?"edit":"execute",status:"completed",title,content};
        transcript.push({turn,role:"tool",text:title,toolCallId});
      }
    }
    const now=()=>typeof performance!=="undefined"&&typeof performance.now==="function"?performance.now():Date.now();
    const metrics={};
    for (const name of ["render","rows","checkHistoryEdge"]) {
      if(typeof this[name]!=="function") continue;
      const original=this[name].bind(this);
      metrics[name]={calls:0,total:0,max:0};
      this[name]=(...args)=>{
        const t=now();
        try{return original(...args);}
        finally{const ms=now()-t, m=metrics[name];m.calls++;m.total+=ms;m.max=Math.max(m.max,ms);}
      };
    }
    this.model.reset({sessionId:"metric-probe",turn:Math.ceil(COUNT/40),transcript,toolCalls,status:{state:"idle"},running:false});
    this.phase="connected";this.address=null;this.agent="mock";this.follow=true;
    if(typeof this.refreshEditors==="function")this.refreshEditors();
    const renderWithMetrics=this.render.bind(this);
    this.render=(...args)=>div().size_full().relative().child(renderWithMetrics(...args)).child(fps_monitor().anchor("top_right").frame_budget(16.67));
    console.log("METRIC_CLOCK "+(typeof performance!=="undefined"&&typeof performance.now==="function"?"performance.now":"Date.now"));
    let streamUpdates=0;
    if(PROFILE==="stream"){
      cx.timer.after(1800,cx=>{
        const turn=this.model.state.turn+1;
        this.model.apply("turn.start",{turn,text:"Synthetic streaming request"});
        const task=cx.timer.every(25,cx=>{
          if(streamUpdates>=140){task.cancel();this.model.apply("turn.end",{turn,stopReason:"end_turn"});cx.notify();return;}
          streamUpdates++;
          this.model.apply("update",{update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"A short synthetic response chunk. "}}});
          cx.notify();
        });
      });
    }
    cx.timer.every(1000,cx=>{
      console.log("METRIC_SAMPLE "+JSON.stringify({metrics,streamUpdates,offset:this.scroll.offset().y,content:this.scroll.content_size().height,viewport:this.scroll.viewport_size().height}));
      for(const m of Object.values(metrics)){m.calls=0;m.total=0;m.max=0;}
    });
"""
fixture=fixture.replace('PROFILE',repr(profile)).replace('COUNT',str(count))
s=s[:i]+fixture+s[j:]
s='import { fps_monitor } from "gpui-fps";\n'+s

p.write_text(s)
PY
# The app's own isolated paths and a distinct core session/socket.
export HOME="$scratch/home" XDG_CONFIG_HOME="$scratch/config" XDG_DATA_HOME="$scratch/data" XDG_STATE_HOME="$scratch/state" XDG_CACHE_HOME="$scratch/cache" XDG_RUNTIME_DIR="$scratch/runtime"
export HERDR_APP_HOME="$scratch/app" HC_SESSION="scroll-probe-$$" HC_SOCKET="$scratch/core.sock"
export PATH="$(dirname "$app_bin"):$(dirname "$core_bin"):/usr/bin:/bin"
unset WAYLAND_DISPLAY HYPRLAND_INSTANCE_SIGNATURE DBUS_SESSION_BUS_ADDRESS
export LIBGL_ALWAYS_SOFTWARE=1
app_pid=""
cleanup() {
  if [ -n "$app_pid" ]; then kill "$app_pid" 2>/dev/null || true; wait "$app_pid" 2>/dev/null || true; fi
  # Only stop the explicitly isolated socket/session.
  if [ -S "$HC_SOCKET" ]; then timeout 5s "$core_bin" server stop >/dev/null 2>&1 || true; fi
  mv "$scratch" "$audit/$label"; echo "Probe logs: $audit/$label"
}
trap cleanup EXIT
"$app_bin" >"$scratch/app.log" 2>&1 &
app_pid=$!
for i in $(seq 1 50); do
  if ! kill -0 "$app_pid" 2>/dev/null; then echo "App exited"; tail -40 "$scratch/app.log"; exit 1; fi
  if timeout 1 "$app_bin" status >"$scratch/status.json" 2>/dev/null; then break; fi
  sleep .2
done
printf '=== isolated status ===\n'; cat "$scratch/status.json"
printf '\n=== window ===\n'; xdotool search --onlyvisible --pid "$app_pid" || true
"$app_bin" do overlay.close '{"id":"frame-welcome"}' || true
"$app_bin" do space.new --name "Isolated scroll test" --folder "$HOME"
"$app_bin" do tab.new '{"name":"Synthetic scroll","mod":"acp","props":{}}'
sleep 1
"$app_bin" do overlay.close || true
sleep .4
"$app_bin" status
printf '\n=== fixture log ===\n'; tail -15 "$scratch/app.log"
printf '\n=== X11 window geometry ===\n'
win=$(xdotool search --onlyvisible --pid "$app_pid" | tail -1)
xdotool getwindowgeometry "$win"
xdotool mousemove --window "$win" 600 400
# Take readings during repeated wheel input, away from empty idle periods.
# Input pacing is fixed for all variants; do not infer FPS from click frequency.
"$app_bin" shot "$scratch/idle.png" >/dev/null
if [ "$profile" = stream ]; then
  sleep 4 &
else
  (
    for cycle in 1 2 3 4; do
      xdotool click --repeat 18 --delay 25 4
      xdotool click --repeat 18 --delay 25 5
    done
  ) &
fi
input_pid=$!
sleep 1.1
"$app_bin" shot "$scratch/scroll-1.png" >/dev/null
sleep 1.1
"$app_bin" shot "$scratch/scroll-2.png" >/dev/null
sleep 1.1
"$app_bin" shot "$scratch/scroll-3.png" >/dev/null
wait "$input_pid"
sleep .3
"$app_bin" status | tee "$scratch/final-status.json"
python3 -c 'import json,sys; assert not json.load(open(sys.argv[1]))["errors"]' "$scratch/final-status.json"
grep -aq METRIC_SAMPLE "$scratch/app.log"
grep -aE 'METRIC_CLOCK|METRIC_SAMPLE' "$scratch/app.log" | tail -12
printf 'RESULT_DIR=%s\n' "$scratch"
