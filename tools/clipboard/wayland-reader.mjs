// One-shot Linux clipboard reader. Runs only in the bounded local worker.
// Direct data-control selection transfer; no helper clipboard executable.
import ffi from "node:ffi";
import { closeSync, readSync, writeFileSync } from "node:fs";

if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) throw new Error("Unsupported platform");
const output = process.argv[2];
if (!output) throw new Error("An output file is required");
const start = performance.now();
const { lib, functions: wl } = ffi.dlopen("libwayland-client.so.0", {
  wl_display_connect: { arguments: ["pointer"], return: "pointer" },
  wl_display_disconnect: { arguments: ["pointer"], return: "void" },
  wl_display_roundtrip: { arguments: ["pointer"], return: "i32" },
  wl_display_flush: { arguments: ["pointer"], return: "i32" },
  wl_proxy_get_version: { arguments: ["pointer"], return: "u32" },
  wl_proxy_marshal_array_flags: { arguments: ["pointer","u32","pointer","u32","u32","pointer"], return: "pointer" },
  wl_proxy_add_listener: { arguments: ["pointer","pointer","pointer"], return: "i32" },
});
const { lib: clib, functions: c } = ffi.dlopen("libc.so.6", {
  pipe2: { arguments: ["buffer","i32"], return: "i32" },
  poll: { arguments: ["buffer","u64","i32"], return: "i32" },
});
const keep = [];
let callbackError = null;
function checkCallbackError() { if (callbackError) throw callbackError; }
const pin = (value) => { keep.push(value); return value; };
const ptr = (value) => typeof value === "bigint" ? value : ffi.getRawPointer(pin(value));
const str = (value) => ptr(Buffer.from(value + "\0"));
const core = (name) => lib.getSymbol(name + "_interface");
function listener(proxy, signatures, handlers) {
  const table = pin(Buffer.alloc(signatures.length * 8));
  for (let i=0; i<signatures.length; i++) {
    const callback = lib.registerCallback({arguments: ["pointer","pointer",...signatures[i]],return:"void"},(...args) => {
      try { handlers[i](...args); } catch (error) { callbackError ??= error; }
    });
    table.writeBigUInt64LE(callback, i*8);
  }
  if (wl.wl_proxy_add_listener(proxy, ptr(table), null) !== 0) throw new Error("Cannot attach native listener");
}
function iface(name, version) {
  const b=pin(Buffer.alloc(40)); b.writeBigUInt64LE(str(name),0); b.writeInt32LE(version,8);
  return { b, p:ptr(b), version };
}
function describe(iface, offset, definitions) {
  const table=pin(Buffer.alloc(definitions.length*24));
  for(let i=0;i<definitions.length;i++) {
    const [name,signature,types=[]]=definitions[i];
    table.writeBigUInt64LE(str(name),i*24); table.writeBigUInt64LE(str(signature),i*24+8);
    if(types.length) {
      const entries=pin(Buffer.alloc(types.length*8));
      types.forEach((v,j)=>entries.writeBigUInt64LE(v?.p ?? v ?? 0n,j*8));
      table.writeBigUInt64LE(ptr(entries),i*24+16);
    }
  }
  iface.b.writeInt32LE(definitions.length,offset);
  iface.b.writeBigUInt64LE(ptr(table),offset===12?16:32);
}
function marshal(proxy,opcode,result,values=[]) {
  const args=pin(Buffer.alloc(values.length*8));
  values.forEach((value,i)=> {
    if(typeof value === "string") args.writeBigUInt64LE(str(value),i*8);
    else if(typeof value === "bigint") args.writeBigUInt64LE(value,i*8);
    else args.writeUInt32LE(value ?? 0,i*8);
  });
  return wl.wl_proxy_marshal_array_flags(proxy,opcode,result?.p ?? result ?? null,result?.version ?? wl.wl_proxy_get_version(proxy),0,args.length?ptr(args):null);
}
const display=wl.wl_display_connect(null);
if(!display) throw new Error("Cannot connect to the Wayland compositor");
function roundtrip() { const result=wl.wl_display_roundtrip(display); checkCallbackError(); if(result<0) throw new Error("Wayland roundtrip failed"); }
try {
  const globals=[];
  const registry=marshal(display,1,core("wl_registry"),[0]);
  listener(registry,[["u32","pointer","u32"],["u32"]],[(_d,_p,name,interfacePtr,version)=>globals.push({name,interface:ffi.toString(interfacePtr),version}),()=>{}]);
  roundtrip();
  const global=globals.find(g=>g.interface==="ext_data_control_manager_v1") ?? globals.find(g=>g.interface==="zwlr_data_control_manager_v1");
  const seatGlobal=globals.find(g=>g.interface==="wl_seat");
  if(!global || !seatGlobal) {
    console.log(JSON.stringify({ok:false,code:"no_data_control",ms:performance.now()-start}));

  } else {
    const prefix=global.interface.startsWith("ext_")?"ext":"zwlr";
    const version=prefix==="ext"?1:Math.min(global.version,2);
    const managerI=iface(`${prefix}_data_control_manager_v1`,version);
    const deviceI=iface(`${prefix}_data_control_device_v1`,version);
    const sourceI=iface(`${prefix}_data_control_source_v1`,1);
    const offerI=iface(`${prefix}_data_control_offer_v1`,1);
    describe(managerI,12,[["create_data_source","n",[sourceI]],["get_data_device","no",[deviceI,core("wl_seat")]],["destroy",""]]);
    describe(deviceI,12,[["set_selection","?o",[sourceI]],["destroy",""],["set_primary_selection",prefix==="ext"?"?o":"2?o",[sourceI]]]);
    describe(deviceI,24,[["data_offer","n",[offerI]],["selection","?o",[offerI]],["finished",""],["primary_selection",prefix==="ext"?"?o":"2?o",[offerI]]]);
    describe(sourceI,12,[["offer","s",[null]],["destroy",""]]);
    describe(sourceI,24,[["send","sh",[null,null]],["cancelled",""]]);
    describe(offerI,12,[["receive","sh",[null,null]],["destroy",""]]);
    describe(offerI,24,[["offer","s",[null]]]);
    const manager=marshal(registry,0,managerI,[global.name,global.interface,version,0]);
    const seat=marshal(registry,0,{p:core("wl_seat"),version:1},[seatGlobal.name,"wl_seat",1,0]);
    listener(seat,[["u32"]],[()=>{}]);
    const device=marshal(manager,1,deviceI,[0,seat]);
    const offers=new Map();let selection=null;let finished=false;
    listener(device,[["pointer"],["pointer"],[],["pointer"]],[(_d,_p,offer)=> {
      const formats=[];offers.set(offer,formats);
      listener(offer,[["pointer"]],[(_d,_p,mime)=>formats.push(ffi.toString(mime))]);
    },(_d,_p,offer)=>{selection=offer;},()=>{finished=true;},()=>{}]);
    roundtrip();
    if(finished) throw new Error("Compositor ended the data-control session");
      const preferences=["text/uri-list","x-special/gnome-copied-files","image/png","image/jpeg","image/gif","image/webp"];
      const formats=offers.get(selection) ?? [];
      const mime=preferences.find(type=>formats.includes(type));
      const originalSelection=selection;
      if(!mime) {
        console.log(JSON.stringify({ok:false,code:"no_matching_selection",protocol:global.interface,ms:performance.now()-start}));
      } else {
        const fds=Buffer.alloc(8);if(c.pipe2(fds,0)!==0)throw new Error("Cannot allocate clipboard pipe");
        const readFd=fds.readInt32LE(0);const writeFd=fds.readInt32LE(4);
        let writeOpen=true;
        try {
          marshal(selection,0,null,[mime,writeFd]);
          if(wl.wl_display_flush(display)<0)throw new Error("Cannot flush clipboard request");
          closeSync(writeFd);writeOpen=false;
          const chunks=[];let total=0;const limit=mime.startsWith("image/")?16*1024*1024:256*1024;const deadline=Date.now()+5000;
          while(true) {
            const poll=Buffer.alloc(8);poll.writeInt32LE(readFd,0);poll.writeInt16LE(1,4);
            const wait=Math.max(0,deadline-Date.now());
            if(!wait || c.poll(poll,1n,wait)<=0)throw Object.assign(new Error("Clipboard transfer timed out"),{code:"timeout"});
            const b=Buffer.alloc(Math.min(65536,limit+1-total));const n=readSync(readFd,b,0,b.length,null);
            if(!n)break;total+=n;if(total>limit)throw Object.assign(new Error("Clipboard exceeds input limit"),{code:"too_large"});chunks.push(b.subarray(0,n));
          }
          const bytes=Buffer.concat(chunks,total);if(!bytes.length)throw new Error("Empty clipboard transfer");
          roundtrip();
          if(selection!==originalSelection)throw Object.assign(new Error("Clipboard changed"),{code:"changed"});
          writeFileSync(output,bytes,{flag:"wx",mode:0o600});
          console.log(JSON.stringify({ok:true,protocol:global.interface,mimeType:mime,bytes:total,ms:performance.now()-start}));
        } finally { if(writeOpen)closeSync(writeFd);closeSync(readFd); }
      }
  }
} catch(error) {
  console.log(JSON.stringify({ok:false,code:error.code??"read_failed"}));

} finally { wl.wl_display_disconnect(display); }
// Native callbacks remain pinned until process exit, after the display disconnect.
void keep;void lib;void clib;
