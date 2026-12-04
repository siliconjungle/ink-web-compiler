import {openSync,closeSync,readSync,writeSync,statSync,mkdtempSync,renameSync,existsSync,rmSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {WebDiagnostic} from '@ink/web-ir';

const limit=0x1fffffe8,chunkSize=65536,marker=Buffer.from('export const metadata = '),proto=Buffer.from('"__proto__":');
const hash=()=>createHash('sha256');
function requireValue(condition,message){if(!condition)throw new WebDiagnostic('ink-javascript-artifact',message);}
function range(fd,start,length){const out=Buffer.alloc(length);let read=0;while(read<length){const n=readSync(fd,out,read,length-read,start+read);requireValue(n>0,'Unexpected end of generated JavaScript');read+=n;}return out;}
function visit(fd,start,end,consume){const buffer=Buffer.alloc(chunkSize);for(let offset=start;offset<end;){const n=readSync(fd,buffer,0,Math.min(chunkSize,end-offset),offset);requireValue(n>0,'Generated artifact changed during packaging');consume(buffer.subarray(0,n));offset+=n;}}
function write(fd,bytes){let offset=0;while(offset<bytes.length)offset+=writeSync(fd,bytes,offset,bytes.length-offset);}
function fileHash(file){const fd=openSync(file,'r'),sum=hash();try{visit(fd,0,statSync(file).size,b=>sum.update(b));}finally{closeSync(fd);}return sum.digest('hex');}

/** Package only oversized frozen ABI-v2 metadata. Existing compiler/core and
 * executable function bodies stay unchanged; no application-library names are
 * recognized. Synchronous, bounded-memory IO preserves compileInk's API.
 */
export function packageGeneratedJavaScript(file,{moduleByteLimit=limit}={}){
  requireValue(Number.isSafeInteger(moduleByteLimit)&&moduleByteLimit>=1024&&moduleByteLimit<=limit,'Invalid JavaScript module byte limit');
  file=path.resolve(file);const before=statSync(file);if(before.size<moduleByteLimit)return null;
  const source=openSync(file,'r');let temporary=null;
  try{
    const sum=hash();let offset=0,carry=Buffer.alloc(0),begin=-1,end=-1,lastMarker=-1,markers=0,protoFound=false;
    visit(source,0,before.size,bytes=>{
      sum.update(bytes);const combined=Buffer.concat([carry,bytes]),base=offset-carry.length;
      for(let at=combined.indexOf(marker);at>=0;at=combined.indexOf(marker,at+1)){
        const absolute=base+at;if(absolute>lastMarker){markers++;lastMarker=absolute;begin=absolute+marker.length;}
      }
      if(begin>=0&&end<0){const at=combined.indexOf(10,Math.max(0,begin-base));if(at>=0)end=base+at;}
      if(begin>=0){const at=combined.indexOf(proto,Math.max(0,begin-base));if(at>=0&&(end<0||base+at<end))protoFound=true;}
      offset+=bytes.length;carry=Buffer.from(combined.subarray(Math.max(0,combined.length-80)));
    });
    const originalHash=sum.digest('hex');requireValue(markers===1&&begin>=marker.length,'Oversized output is not the supported generated metadata profile');
    requireValue(begin===marker.length||range(source,begin-marker.length-1,1)[0]===10,'Metadata declaration must be a top-level generated line');
    if(end<0)end=before.size;
    while(end>begin&&[32,9,13].includes(range(source,end-1,1)[0]))end--;
    requireValue(range(source,end-1,1)[0]===59,'Generated metadata terminator is missing');end--;
    const abi=Buffer.from('{"abi":"ink-javascript-trusted-values-v2",');
    requireValue(range(source,begin,abi.length).equals(abi)&&range(source,end-1,1)[0]===125,'Unsupported generated metadata ABI');
    requireValue(!protoFound,'Metadata with an object-literal __proto__ key requires a different backend artifact format');
    requireValue(end-begin<moduleByteLimit,'Metadata itself exceeds the module limit; further backend partitioning is required');
    const alias=Buffer.from('__ink_packaged_metadata_'+originalHash.slice(0,20));
    temporary=mkdtempSync(path.join(path.dirname(file),'.ink-js-artifact-'));
    const metadataTemporary=path.join(temporary,'metadata.json'),metadataFD=openSync(metadataTemporary,'wx'),metadataSum=hash();
    function copy(start,finish,fd,checksum){let tail=Buffer.alloc(0);visit(source,start,finish,bytes=>{requireValue(Buffer.concat([tail,bytes]).indexOf(alias)<0,'Generated output collides with the metadata import alias');tail=Buffer.from(bytes.subarray(Math.max(0,bytes.length-alias.length)));write(fd,bytes);checksum?.update(bytes);});}
    try{copy(begin,end,metadataFD,metadataSum);}finally{closeSync(metadataFD);}
    const metadataHash=metadataSum.digest('hex'),metadataName=path.basename(file)+'.metadata-'+metadataHash.slice(0,24)+'.json',metadataFile=path.join(path.dirname(file),metadataName);
    const header=Buffer.from('import '+alias+' from '+JSON.stringify('./'+metadataName)+' with { type: "json" };\n');
    const entryTemporary=path.join(temporary,'entry.mjs'),entryFD=openSync(entryTemporary,'wx'),entrySum=hash();
    try{write(entryFD,header);entrySum.update(header);copy(0,begin,entryFD,entrySum);write(entryFD,alias);entrySum.update(alias);copy(end,before.size,entryFD,entrySum);}finally{closeSync(entryFD);}
    requireValue(statSync(entryTemporary).size<moduleByteLimit,'Packaged executable still exceeds the module limit');
    const entryHash=entrySum.digest('hex'),inverse=hash(),entryRead=openSync(entryTemporary,'r'),metadataRead=openSync(metadataTemporary,'r');
    try{
      requireValue(range(entryRead,0,header.length).equals(header),'Packaged import changed');
      visit(entryRead,header.length,header.length+begin,b=>inverse.update(b));
      requireValue(range(entryRead,header.length+begin,alias.length).equals(alias),'Packaged binding changed');
      visit(metadataRead,0,end-begin,b=>inverse.update(b));
      visit(entryRead,header.length+begin+alias.length,statSync(entryTemporary).size,b=>inverse.update(b));
    }finally{closeSync(entryRead);closeSync(metadataRead);}
    requireValue(inverse.digest('hex')===originalHash,'Packaging does not reconstruct the exact compiler output');
    requireValue(statSync(file).size===before.size&&statSync(file).mtimeMs===before.mtimeMs,'Compiler output changed during packaging');
    if(existsSync(metadataFile)){requireValue(fileHash(metadataFile)===metadataHash,'Existing metadata artifact conflicts with generated output');}else renameSync(metadataTemporary,metadataFile);
    const record={format:'ink-web-javascript-json-metadata-artifact-v1',original_sha256:originalHash,original_bytes:before.size,entry_sha256:entryHash,entry_bytes:statSync(entryTemporary).size,metadata_sha256:metadataHash,metadata_bytes:end-begin,metadata_file:metadataName,expression_begin:begin,expression_end:end,imported_alias:alias.toString(),inverse_reconstruction_sha256:originalHash,
      scope:'Generated ABI-v2 pure JSON metadata packaging only. Original const/export initialization position and all non-metadata source bytes are preserved. Exact inverse reconstruction is checked. No VM/core state normalization, semantic optimization or application-library behavior.'};
    renameSync(entryTemporary,file);writeFileSync(file+'.packaging.json',JSON.stringify(record,null,2)+'\n');return record;
  }finally{closeSync(source);if(temporary)rmSync(temporary,{recursive:true,force:true});}
}
