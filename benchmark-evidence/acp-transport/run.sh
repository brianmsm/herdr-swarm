#!/bin/bash
set -eu
baseline=$(realpath "$1")
candidate=$(realpath "$2")
mkdir -p "$3"
output=$(realpath "$3")
test ! -e "$output/app.log"
script_dir=$(cd "$(dirname "$0")" && pwd)
app_bin=$(command -v herdr-app)
core_bin=$(command -v hc)
# Invoke under xvfb-run, never on a user's real display/profile.
test -n "${DISPLAY:-}"
scratch=$(mktemp -d /tmp/hcpa.XXXXXX)
mkdir -p "$scratch"/{home,app/mods/parser-audit,config,data,state,runtime}
chmod 700 "$scratch/runtime"
printf '{"frame.welcomed":"skipped"}\n' > "$scratch/app/shared.json"
printf '{"place":"none","title":"Parser audit"}\n' > "$scratch/app/mods/parser-audit/mod.json"
app_pid="";server_pid=""
cleanup() {
 if [ -n "$app_pid" ]; then kill "$app_pid" 2>/dev/null || true; wait "$app_pid" 2>/dev/null || true; fi
 if [ -n "$server_pid" ]; then kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true; fi
 if [ -S "$HC_SOCKET" ]; then timeout 5s "$core_bin" server stop >/dev/null 2>&1 || true; fi
 cp "$scratch/app.log" "$output/app.log" || true
 rm -rf "$scratch"
}
export HOME="$scratch/home" XDG_CONFIG_HOME="$scratch/config" XDG_DATA_HOME="$scratch/data" XDG_STATE_HOME="$scratch/state" XDG_CACHE_HOME="$scratch/cache" XDG_RUNTIME_DIR="$scratch/runtime"
export HERDR_APP_HOME="$scratch/app" HC_SESSION="parser-audit-$$" HC_SOCKET="$scratch/core.sock"
export PATH="$(dirname "$app_bin"):$(dirname "$core_bin"):/usr/bin:/bin"
unset WAYLAND_DISPLAY HYPRLAND_INSTANCE_SIGNATURE DBUS_SESSION_BUS_ADDRESS
export LIBGL_ALWAYS_SOFTWARE=1 HERDR_APP_NO_UPDATE=1 DO_NOT_TRACK=1
trap cleanup EXIT
python3 "$script_dir/server.py" "$scratch/port" >"$scratch/server.log" 2>&1 &
server_pid=$!
for i in $(seq 1 50);do test ! -s "$scratch/port" || break; sleep .1;done
test -s "$scratch/port"
python3 - "$baseline/mods/acp/bridge.js" "$scratch/app/mods/parser-audit" "$(cat "$scratch/port")" "$candidate/mods/acp/bridge.js" <<'PY'
from pathlib import Path
import sys
src=Path(sys.argv[1]).read_text();d=Path(sys.argv[2]);port=int(sys.argv[3])
# Instrument the exact installed parser, measuring CPU work after the native read.
a='''    if (bytes === null) return null;
    this.heard++;'''
b='''    if (bytes === null) return null;
    const began=performance.now();
    this.heard++;
    this.auditBytes=(this.auditBytes??0)+bytes.length;'''
assert src.count(a)==1;old=src.replace(a,b)
a='''    let start = 0;
    for (let i = 0; i < all.length; i++) {'''
b='''    let start = 0;
    this.auditScan=(this.auditScan??0)+all.length;
    for (let i = 0; i < all.length; i++) {'''
assert old.count(a)==1;old=old.replace(a,b)
a='''    return notes;
  }

  close(reason'''
b='''    const elapsed=performance.now()-began;
    this.auditMs=(this.auditMs??0)+elapsed;
    this.auditMax=Math.max(this.auditMax??0,elapsed);
    return notes;
  }

  close(reason'''
assert old.count(a)==1;old=old.replace(a,b)
(d/'old.js').write_text(old)
# Candidate is copied verbatim from the independent transport worktree,
# except for the same measurement counters used in the control.
new=Path(sys.argv[4]).read_text()
a="""    this.heard++;
    /** @type {Note[]} */"""
b="""    this.heard++;
    const began=performance.now();
    this.auditBytes=(this.auditBytes??0)+bytes.length;
    this.auditScan=(this.auditScan??0)+bytes.length;
    /** @type {Note[]} */"""
assert new.count(a)==1;new=new.replace(a,b)
a="""    return notes;
  }

  close(reason"""
b="""    const elapsed=performance.now()-began;
    this.auditMs=(this.auditMs??0)+elapsed;
    this.auditMax=Math.max(this.auditMax??0,elapsed);
    return notes;
  }

  close(reason"""
assert new.count(a)==1;new=new.replace(a,b)
(d/'linear.js').write_text(new)
fixture=r'''
import { View, div } from "gpui-kit";
import {v_flex} from "gpui-base";
import {Connection as Old} from "./old.js";
import {Connection as Linear} from "./linear.js";
export default class Probe extends View {
 init(_p,cx){
  this.label="starting";this.gap=0;this.last=performance.now();
  cx.timer.every(16,()=>{const t=performance.now();this.gap=Math.max(this.gap,t-this.last);this.last=t;});
  cx.spawn(async cx=>{
   await cx.sleep(1800);
   for(const [kind,n] of [["old",4023700],["linear",4023700],["linear",4023700],["old",4023700],["old",4023700],["linear",4023700]]){
    const c=new (kind==="old"?Old:Linear)();
    this.label=kind+" "+n;cx.notify();
    await cx.sleep(200);
    this.gap=0;this.last=performance.now();
    const started=performance.now();
    await c.open(PORT);
    let result=null,done=false,error=null;
    c.request("hello",{bytes:n}).then(r=>{result=r;done=true;},e=>{error=String(e);done=true;});
    try{
     while(!done){
      if(await c.read()===null)throw new Error("unexpected EOF");
     }
     if(error)throw new Error(error);
     if(result?.payload?.length!==n)throw new Error("invalid response");
     const end=performance.now();
     await cx.sleep(100);
     console.log("PARSER_RESULT "+JSON.stringify({kind,n,elapsed_ms:end-started,parse_ms:c.auditMs,largest_chunk_ms:c.auditMax,reads:c.heard,bytes:c.auditBytes,scanned_bytes:c.auditScan,max_timer_gap_ms:this.gap}));
    }finally{c.close();}
    await cx.sleep(250);
   }
   console.log("PARSER_DONE");this.label="done";cx.notify();
  });
 }
 render(){return v_flex().size_full().p(12).child(div().child(this.label)).children(Array.from({length:64},(_,i)=>div().h(28).child("Synthetic tool "+i)));}
}
'''
(d/'main.js').write_text(fixture.replace('PORT',str(port)))
PY
"$app_bin" >"$scratch/app.log" 2>&1 &
app_pid=$!
for i in $(seq 1 50);do
 kill -0 "$app_pid" || exit 1
 if timeout 1 "$app_bin" status >/dev/null 2>&1;then break;fi
 sleep .2
done
"$app_bin" do overlay.close '{"id":"frame-welcome"}' >/dev/null || true
"$app_bin" do space.new --name "Isolated parser test" --folder "$HOME" >/dev/null
"$app_bin" do tab.new '{"name":"Parser test","mod":"parser-audit","props":{}}' >/dev/null
for i in $(seq 1 110);do
 if grep -q PARSER_DONE "$scratch/app.log";then break;fi
 if ! kill -0 "$app_pid" 2>/dev/null;then exit 1;fi
 sleep .5
done
grep -E 'PARSER_RESULT|PARSER_DONE|error in script task|unhandled rejection|interrupted' "$scratch/app.log" | tail -15
grep -q PARSER_DONE "$scratch/app.log"
"$app_bin" status
