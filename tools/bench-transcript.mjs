#!/usr/bin/env node
// Compare native description construction with the same synthetic snapshot.
// No agent, real core, session history, or model inference is used.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";

const root = path.resolve(import.meta.dirname, "..");
const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const baseline = flag("--baseline");
const sizes = (flag("--sizes") ?? "100,500,1000,5000").split(",").map(Number);
const repeats = Number(flag("--repeats") ?? 3);
if (!sizes.every(n => Number.isInteger(n) && n > 0 && n <= 10000) || !Number.isInteger(repeats) || repeats < 1 || repeats > 10)
  throw new Error("Use positive sizes <= 10000 and 1–10 repeats");

const scratch = mkdtempSync(path.join(os.tmpdir(), "swarm-acp-bench-"));
const initStart = '    cx.spawn(async (cx) => {\n      for (;;) {\n        const c = await nextCommand();';
const initEnd = '    cx.spawn(async (cx) => this.start(cx));';
function prepare(source, name, count, detail = null) {
  const dir = path.join(scratch, name);
  cpSync(path.join(source, "mods/acp"), dir, { recursive: true, filter: p => !p.endsWith("gpui-kit.d.ts") });
  const file = path.join(dir, "main.js");
  const code = readFileSync(file, "utf8");
  const i = code.indexOf(initStart), j = code.indexOf(initEnd, i);
  if (i < 0 || j < 0) throw new Error("Cannot identify the ACP init tasks in " + source);
  // One big input, mixed Markdown, long tool titles/outputs and several diffs.
  // Limit text to below the existing transcript cap, even for 10k rows.
  const fixture = `
    const transcript = [], toolCalls = {};
    for(let i=0;i<${count};i++) {
      const turn = Math.floor(i/40)+1;
      if (i===0) transcript.push({turn,role:"user",text:"Synthetic large input " + "x".repeat(200000)});
      else if(i%10===0) transcript.push({turn,role:"agent",text:"A synthetic response.\\n\\n| Item | Result |\\n|---|---|\\n| Example | Complete |"});
      else if(i%40===1) transcript.push({turn,role:"user",text:"Synthetic user question."});
      else {
        const toolCallId="synthetic-"+i;
        const title=i%3===0 ? "printf 'synthetic line'\\n".repeat(12) : "printf 'synthetic command'";
        const content=i%31===0 ? [{type:"diff",path:"example.txt",oldText:"old\\n",newText:"new\\n"}] :
          [{type:"content",content:{type:"text",text:"synthetic output\\n".repeat(20)}}];
        toolCalls[toolCallId]={toolCallId,turn,kind:i%31===0?"edit":"execute",status:"completed",title,content};
        transcript.push({turn,role:"tool",text:title,toolCallId});
      }
    }
    this.model.reset({sessionId:"synthetic",turn:Math.ceil(${count}/40),transcript,toolCalls,status:{state:"idle"},running:false});
    this.phase="connected";
    this.address=null;
    this.agent="mock";
    this.follow=true;
    if (typeof this.refreshEditors==="function") this.refreshEditors();
    ${detail ? `
      while (this.historyAnchor === null || historyWindow(this.rows(this.model.state),this.historyAnchor).start > 0) {
        const previous = this.historyAnchor;
        this.stepHistory("earlier",cx);
        if (previous === this.historyAnchor) break;
      }
      const all=this.model.turns.flatMap(t=>t.items);
      const section=${JSON.stringify(detail)};
      const item=all.find(i=>section==="large" ? i.kind==="user" && i.text.length>16384 :
        i.kind==="tool" && (section!=="diff" || this.model.state.toolCalls[i.id].content.some(c=>c.type==="diff")));
      if (!item) throw new Error("Missing synthetic detail");
      if(section==="large") this.showDetail(item.key,"message",undefined,"message",item.text,0,cx);
      else {
        const tc=this.model.state.toolCalls[item.id];
        this.showDetail(item.key,"tool",item.id,section,this.toolDetailText(tc,section),0,cx);
      }
    ` : ''}
  `;
  writeFileSync(file, code.slice(0,i) + fixture + code.slice(j+initEnd.length));
  return dir;
}
const median = xs => [...xs].sort((a,b)=>a-b)[Math.floor(xs.length/2)];
function measure(dir) {
  const t=performance.now();
  const r=spawnSync("herdr-app",["check",dir,"--print-spec"],{encoding:"utf8",maxBuffer:64*1024*1024,timeout:60000});
  const ms=Math.round((performance.now()-t)*10)/10;
  if(r.error || r.status!==0) return {ok:false,ms,error:String(r.error??r.stderr??r.status).split("\n")[0]};
  return {ok:true,ms,bytes:Buffer.byteLength(r.stdout),rows:[...r.stdout.matchAll(/:id\[Str\("acp-\d+-\d+"\)\]/g)].length};
}
try {
  const sources = [...(baseline ? [["baseline",path.resolve(baseline)]]:[]),["candidate",root]];
  for(const size of sizes) {
    const dirs=sources.map(([name,src])=>[name,prepare(src,name+"-"+size,size)]);
    const samples=new Map(dirs.map(([name])=>[name,[]]));
    for(let run=0;run<repeats;run++) {
      for(const [name,dir] of run%2 ? [...dirs].reverse():dirs) samples.get(name).push(measure(dir));
    }
    for(const [variant,runs] of samples) {
      const passed=runs.filter(r=>r.ok);
      console.log(JSON.stringify({variant,items:size,repeats,passed:passed.length,
        median_ms:passed.length?median(passed.map(r=>r.ms)):null,
        description_bytes:passed.length?median(passed.map(r=>r.bytes)):null,
        rendered_items:passed.length?median(passed.map(r=>r.rows)):null,samples:runs}));
      if(variant==="candidate" && (passed.length!==repeats || passed.some(r=>r.rows>64))) process.exitCode=1;
    }
  }
  // Also materialize an explicitly opened card with its retained editor.
  for(const detail of ["command","output","diff","large"]) {
    const expanded=measure(prepare(root,"candidate-"+detail,100,detail));
    console.log(JSON.stringify({expanded:detail,...expanded}));
    if(!expanded.ok || expanded.rows>64) process.exitCode=1;
  }
  console.log("Construction/materialization only, not FPS. A failed baseline is reported, not treated as a timing.");
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
