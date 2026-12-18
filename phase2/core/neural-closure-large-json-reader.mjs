import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';

const DEFAULT_HIGH_WATER_MARK=1024*1024;
const DEFAULT_MAX_HEADER_BYTES=32*1024*1024;

/**
 * Read a JSON object whose final top-level property is a large array.
 * Values from that array are decoded one object at a time, avoiding a
 * multi-gigabyte Buffer-to-string conversion. The source file is hashed
 * byte-for-byte while it is streamed.
 *
 * The format matches writeJsonObjectWithArrayStreaming(): metadata first,
 * followed by a final pretty-printed array property (normally "rows").
 */
export async function readJsonObjectArrayStreaming(filePath,{
  arrayKey='rows',
  highWaterMark=DEFAULT_HIGH_WATER_MARK,
  maxHeaderBytes=DEFAULT_MAX_HEADER_BYTES
}={}){
  if(typeof filePath!=='string'||!filePath.trim())
    throw new TypeError('STREAM_JSON_FILE_PATH_REQUIRED');
  if(typeof arrayKey!=='string'||!arrayKey.trim())
    throw new TypeError('STREAM_JSON_ARRAY_KEY_REQUIRED');
  if(!Number.isInteger(highWaterMark)||highWaterMark<1)
    throw new TypeError('STREAM_JSON_HIGH_WATER_MARK_INVALID');
  if(!Number.isSafeInteger(maxHeaderBytes)||maxHeaderBytes<1)
    throw new TypeError('STREAM_JSON_MAX_HEADER_BYTES_INVALID');

  const marker=','+String.fromCharCode(10)+'  '+JSON.stringify(arrayKey)+': ['+String.fromCharCode(10);
  const decoder=new StringDecoder('utf8');
  const hash=createHash('sha256');
  const rows=[];
  let headerText='';
  let headerBytes=0;
  let metadata=null;
  let phase='header';
  let rowParts=[];
  let inRow=false;
  let rowDepth=0;
  let inString=false;
  let escaped=false;
  let arrayClosed=false;
  let expectValue=true;
  let trailer='';

  const consumeRows=chunk=>{
    let segmentStart=inRow?0:-1;
    for(let index=0;index<chunk.length;index+=1){
      if(arrayClosed){
        trailer+=chunk.slice(index);
        return;
      }
      const character=chunk[index];
      if(!inRow){
        if(/\s/u.test(character))continue;
        if(character===','){
          if(expectValue)throw new Error('STREAM_JSON_UNEXPECTED_ARRAY_COMMA');
          expectValue=true;
          continue;
        }
        if(character===']'){
          if(expectValue&&rows.length>0)
            throw new Error('STREAM_JSON_TRAILING_ARRAY_COMMA');
          arrayClosed=true;
          trailer+=chunk.slice(index+1);
          return;
        }
        if(character!=='{'||!expectValue)
          throw new Error('STREAM_JSON_ARRAY_OBJECT_EXPECTED');
        inRow=true;
        rowDepth=1;
        inString=false;
        escaped=false;
        segmentStart=index;
        expectValue=false;
        continue;
      }
      if(inString){
        if(escaped)escaped=false;
        else if(character==='\\')escaped=true;
        else if(character==='"')inString=false;
        continue;
      }
      if(character==='"'){
        inString=true;
      }else if(character==='{'||character==='['){
        rowDepth+=1;
      }else if(character==='}'||character===']'){
        rowDepth-=1;
        if(rowDepth<0)throw new Error('STREAM_JSON_ROW_NESTING_INVALID');
        if(rowDepth===0){
          rowParts.push(chunk.slice(segmentStart,index+1));
          const row=JSON.parse(rowParts.join(''));
          if(!row||typeof row!=='object'||Array.isArray(row))
            throw new Error('STREAM_JSON_ROW_OBJECT_REQUIRED');
          rows.push(row);
          rowParts=[];
          inRow=false;
          segmentStart=-1;
        }
      }
    }
    if(inRow&&segmentStart>=0)rowParts.push(chunk.slice(segmentStart));
  };

  const consumeHeader=chunk=>{
    headerText+=chunk;
    headerBytes+=Buffer.byteLength(chunk,'utf8');
    if(headerBytes>maxHeaderBytes)
      throw new Error('STREAM_JSON_HEADER_EXCEEDS_LIMIT');
    const markerIndex=headerText.indexOf(marker);
    if(markerIndex<0)return;
    const metadataText=headerText.slice(0,markerIndex)+'}';
    metadata=JSON.parse(metadataText);
    if(!metadata||typeof metadata!=='object'||Array.isArray(metadata))
      throw new Error('STREAM_JSON_METADATA_OBJECT_REQUIRED');
    const rowContent=headerText.slice(markerIndex+marker.length);
    headerText='';
    phase='rows';
    consumeRows(rowContent);
  };

  for await(const buffer of createReadStream(filePath,{highWaterMark})){
    hash.update(buffer);
    const decoded=decoder.write(buffer);
    if(phase==='header')consumeHeader(decoded);
    else consumeRows(decoded);
  }
  const finalText=decoder.end();
  if(finalText){
    if(phase==='header')consumeHeader(finalText);
    else consumeRows(finalText);
  }
  if(phase!=='rows'||!metadata)
    throw new Error('STREAM_JSON_ARRAY_MARKER_NOT_FOUND');
  if(inRow||rowParts.length>0)
    throw new Error('STREAM_JSON_INCOMPLETE_ROW');
  if(!arrayClosed)throw new Error('STREAM_JSON_ARRAY_NOT_CLOSED');
  if(trailer.trim()!=='}')
    throw new Error('STREAM_JSON_OBJECT_TRAILER_INVALID');

  return {
    metadata,rows,fileSha256:hash.digest('hex'),rowCount:rows.length
  };
}
