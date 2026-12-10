// Display-only metadata. Stored locally, associated with an acknowledged turn
// in the exact bridge incarnation; never guessed from older replayed messages.
/** @typedef {{name:string,kind:"image"|"file",preview?:string,clipboard?:boolean,bytes?:number,originalBytes?:number}} Attachment */
/** @typedef {{turn:number,files:Attachment[]}} SentAttachments */

export const PREVIEW_ROOT=".swarm-previews";
/** @param {unknown} id @returns {id is string} */
export function validPreview(id){return typeof id==="string" && /^preview-[A-Za-z0-9]{6}$/.test(id);}
/** @param {string} id @param {boolean} [large] */
export function previewAsset(id,large=false){return validPreview(id)?PREVIEW_ROOT+"/"+id+"/"+(large?"detail.png":"thumb.png"):null;}
/** @param {unknown} value @returns {value is Attachment[]} */
export function validAttachments(value){
  return Array.isArray(value) && value.length>0 && value.length<=8 && value.every(a=>
    a && typeof a.name==="string" && a.name.length>0 && a.name.length<=4096 &&
    ["image","file"].includes(a.kind) && (a.preview==null || validPreview(a.preview)) &&
    (a.bytes==null || (Number.isFinite(a.bytes) && a.bytes>=0)) &&
    (a.originalBytes==null || (Number.isFinite(a.originalBytes) && a.originalBytes>=0)));
}
/** @param {unknown} value @param {string} identity @returns {Map<number,Attachment[]>} */
export function readSent(value,identity){
  const out=new Map();
  if(!value || typeof value!=="object")return out;
  const data=/** @type {{identity?:unknown,records?:unknown[]}} */(value);
  if(data.identity!==identity || !Array.isArray(data.records))return out;
  for(const raw of data.records.slice(-128)){
    const r=/** @type {SentAttachments} */(raw);
    if(r && Number.isSafeInteger(r.turn) && r.turn>0 && validAttachments(r.files))out.set(r.turn,r.files);
  }
  return out;
}
/**
 * Remove only the exact machine-generated suffix for this acknowledged
 * message. Preserve user-written text and any unrecognized suffix.
 * @param {string} text @param {Attachment[]} files
 */
export function displayAttachmentText(text,files){
  const marker="Attachments:\n";
  const pos=text.lastIndexOf(marker);
  if(pos<0 || (pos!==0 && text.slice(pos-2,pos)!=="\n\n"))return text;
  const lines=text.slice(pos+marker.length).split("\n");
  if(lines.length!==files.length)return text;
  const matches=files.every((file,i)=>{
    const line="- "+(file.kind==="image"?"image":"file reference")+": "+JSON.stringify(file.name);
    return lines[i]===line || (file.kind==="image" && lines[i]===line+" (automatically reduced)");
  });
  return matches ? (pos===0?"":text.slice(0,pos-2)) : text;
}
