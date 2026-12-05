import { readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';

// [[workforcio-file:/path]] attaches any file Workforcio accepts; [[workforcio-image:/path]] is the older name for an image.
const marker=/\[\[workforcio-(?:image|file):([^\]\r\n]+)\]\]/g;
const contentTypes={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.pdf':'application/pdf','.txt':'text/plain','.md':'text/markdown','.csv':'text/csv','.json':'application/json','.zip':'application/zip','.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document','.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','.pptx':'application/vnd.openxmlformats-officedocument.presentationml.presentation','.mp3':'audio/mpeg','.wav':'audio/wav'};

export function parseAgentOutput(output){
  const paths=[];
  const reply=String(output).replace(marker,(_match,path)=>{paths.push(path.trim());return''}).trim();
  return{reply,attachmentPaths:[...new Set(paths)].slice(0,4)};
}

export async function readAttachment(path){
  if(!isAbsolute(path))throw Object.assign(new Error('ATTACHMENT_PATH_MUST_BE_ABSOLUTE'),{code:'ATTACHMENT_INVALID',retryable:false});
  const contentType=contentTypes[extname(path).toLowerCase()];
  if(!contentType)throw Object.assign(new Error('ATTACHMENT_TYPE_NOT_ALLOWED'),{code:'ATTACHMENT_INVALID',retryable:false});
  const info=await stat(path);
  if(!info.isFile()||info.size>4_000_000)throw Object.assign(new Error('ATTACHMENT_TOO_LARGE'),{code:'ATTACHMENT_INVALID',retryable:false});
  return{name:basename(path),contentType,data:await readFile(path)};
}
