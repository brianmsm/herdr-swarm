import { writeFile } from "node:fs/promises";
import { readClipboard } from "./x11-reader.mjs";
try {
  const result=await readClipboard({maxBytes:16*1024*1024,timeoutMs:5000,
    preferredTypes:["text/uri-list","x-special/gnome-copied-files","image/png","image/jpeg","image/gif","image/webp"]});
  if(!result.mimeType.startsWith("image/") && result.bytes.length>256*1024)throw Object.assign(new Error("File list too large"),{code:"TOO_LARGE"});
  await writeFile(process.argv[2],result.bytes,{flag:"wx",mode:0o600});
  console.log(JSON.stringify({ok:true,mimeType:result.mimeType,bytes:result.bytes.length}));
}catch(error){console.log(JSON.stringify({ok:false,code:String(error.code??"read_failed").toLowerCase()}));}
