// Runs in a short-lived Node FFI worker, not the UI or bridge.
// Only PNG and JPEG are reduced; animated formats must not silently lose frames.
import ffi from "node:ffi";
import { statSync, unlinkSync } from "node:fs";
import path from "node:path";

const [input, directory, rawBudget, mode] = process.argv.slice(2);
const preview = mode === "preview";
const budget = Number(rawBudget);
if (!input || !directory || !Number.isInteger(budget) || budget < 1 || budget > 4194304) throw new Error("Invalid image budget");
const { functions: g } = ffi.dlopen("libgdk_pixbuf-2.0.so.0", {
  gdk_pixbuf_get_file_info: { arguments: ["pointer", "buffer", "buffer"], return: "pointer" },
  gdk_pixbuf_new_from_file_at_scale: { arguments: ["pointer", "i32", "i32", "i32", "buffer"], return: "pointer" },
  gdk_pixbuf_apply_embedded_orientation: { arguments: ["pointer"], return: "pointer" },
  gdk_pixbuf_get_width: { arguments: ["pointer"], return: "i32" },
  gdk_pixbuf_get_height: { arguments: ["pointer"], return: "i32" },
  gdk_pixbuf_get_has_alpha: { arguments: ["pointer"], return: "i32" },
  gdk_pixbuf_scale_simple: { arguments: ["pointer", "i32", "i32", "i32"], return: "pointer" },
  gdk_pixbuf_savev: { arguments: ["pointer", "pointer", "pointer", "pointer", "pointer", "buffer"], return: "i32" },
});
const { functions: object } = ffi.dlopen("libgobject-2.0.so.0", {
  g_object_unref: { arguments: ["pointer"], return: "void" },
});
const { functions: glib } = ffi.dlopen("libglib-2.0.so.0", {
  g_error_free: { arguments: ["pointer"], return: "void" },
});
const error = Buffer.alloc(8);
function fail(message) {
  const err = error.readBigUInt64LE();
  if (err) glib.g_error_free(err);
  error.fill(0);
  throw new Error(message);
}
// Keep buffers live throughout the call. The native API does not retain them.
const str = value => Buffer.from(value+"\0");
const ptr = value => ffi.getRawPointer(value);
if (!statSync(input).isFile() || statSync(input).size>16*1024*1024) fail("Image input exceeds 16 MiB");
const source = str(input);
const width = Buffer.alloc(4), height = Buffer.alloc(4);
if (!g.gdk_pixbuf_get_file_info(ptr(source),width,height)) fail("Cannot decode image header");
const w = width.readInt32LE(), h = height.readInt32LE();
if (w<1 || h<1 || w>16384 || h>16384 || w*h>40_000_000) fail("Image pixel limit exceeded");

const factor=Math.min(1,(preview?1280:2048)/Math.max(w,h));
let pix=g.gdk_pixbuf_new_from_file_at_scale(ptr(source),Math.max(1,Math.round(w*factor)),Math.max(1,Math.round(h*factor)),1,error);
if(!pix)fail("Cannot decode image");
try {
  const rotated=g.gdk_pixbuf_apply_embedded_orientation(pix);
  if(!rotated)fail("Cannot orient image");
  object.g_object_unref(pix);pix=rotated;
  const ow=g.gdk_pixbuf_get_width(pix),oh=g.gdk_pixbuf_get_height(pix);
  const alpha=Boolean(g.gdk_pixbuf_get_has_alpha(pix));
  function encode(image,format,quality,name="normalized",limit=budget) {
    const file=path.join(directory,name+"."+ (format==="png"?"png":"jpg"));
    const filename=str(file), type=str(format);
    const key=str(format==="png"?"compression":"quality");
    const value=str(format==="png"?"6":String(quality));
    const keys=Buffer.alloc(16),values=Buffer.alloc(16);
    keys.writeBigUInt64LE(ptr(key));values.writeBigUInt64LE(ptr(value));
    error.fill(0);
    if(!g.gdk_pixbuf_savev(image,ptr(filename),ptr(type),ptr(keys),ptr(values),error))fail("Cannot encode image");
    const bytes=statSync(file).size;
    if(bytes<=limit) return {file,mimeType:format==="png"?"image/png":"image/jpeg",bytes,width:g.gdk_pixbuf_get_width(image),height:g.gdk_pixbuf_get_height(image),originalWidth:w,originalHeight:h};
    unlinkSync(file);
    return null;
  }
  // Preview copies are always static PNGs, including animated sources.
  // Never send this representation to the agent in place of its image.
  function thumbnail(name,dimension,limit) {
    const initial=Math.min(1,dimension/Math.max(ow,oh));
    for (const factor of [1,0.8,0.64,0.5,0.35,0.25,0.125]) {
      const scale=initial*factor;
      const img=scale===1?pix:g.gdk_pixbuf_scale_simple(pix,Math.max(1,Math.round(ow*scale)),Math.max(1,Math.round(oh*scale)),2);
      if(!img)fail("Cannot resize preview");
      try {const result=encode(img,"png",0,name,limit);if(result)return result;}
      finally{if(img!==pix)object.g_object_unref(img);}
    }
    fail("Cannot fit preview");
  }
  if(preview) {
    thumbnail("detail",1280,1048576);
    thumbnail("thumb",320,196608);
    console.log(JSON.stringify({ok:true}));
  }else{
  let result=null;
  for(const scale of [1,0.8,0.64,0.5,0.35,0.25]) {
    const img=scale===1?pix:g.gdk_pixbuf_scale_simple(pix,Math.max(1,Math.round(ow*scale)),Math.max(1,Math.round(oh*scale)),2);
    if(!img)fail("Cannot resize image");
    try {
      // Prefer lossless screenshots. Preserve alpha, and avoid re-encoding
      // small originals (the parent only invokes this worker above budget).
      result=encode(img,"png",0);
      if(!result && !alpha)for(const quality of [92,82,72]){result=encode(img,"jpeg",quality);if(result)break;}
      if(result)break;
    }finally{if(img!==pix)object.g_object_unref(img);}
  }
  if(!result)fail("Image cannot be reduced to the attachment budget");
  console.log(JSON.stringify(result));
  }
}finally{object.g_object_unref(pix);}
