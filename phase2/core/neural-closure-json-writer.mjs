import {open,rename,unlink} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';

/**
 * Write a JSON object containing one large array without serializing the full
 * document or array into a single JavaScript string.
 *
 * The output is staged beside the destination and atomically renamed only after
 * every row has serialized, the file has been flushed, and its handle closed.
 * A failed write removes the staging file and never exposes a partial dataset.
 */
export async function writeJsonObjectWithArrayStreaming(
  outputPath,document,arrayKey='rows',rowsOverride
){
  if(typeof outputPath!=='string'||!outputPath.trim())
    throw new TypeError('NEURAL_STREAM_OUTPUT_PATH_REQUIRED');
  if(!document||typeof document!=='object'||Array.isArray(document))
    throw new TypeError('NEURAL_STREAM_DOCUMENT_INVALID');
  if(typeof arrayKey!=='string'||!arrayKey)
    throw new TypeError('NEURAL_STREAM_ARRAY_KEY_INVALID');
  const rows=rowsOverride??document[arrayKey];
  if(!Array.isArray(rows))
    throw new TypeError('NEURAL_STREAM_ROWS_REQUIRED');
  const metadata={...document};
  delete metadata[arrayKey];
  const header=JSON.stringify(metadata,null,2);
  if(typeof header!=='string'||!header.startsWith('{')||!header.endsWith('}'))
    throw new TypeError('NEURAL_STREAM_METADATA_NOT_JSON_OBJECT');
  const temporaryPath=outputPath+'.tmp-'+process.pid+'-'+randomUUID();
  const handle=await open(temporaryPath,'wx');
  let closed=false;
  try{
    await handle.writeFile(
      header.slice(0,-1)+',\n  '+JSON.stringify(arrayKey)+': [\n',
      'utf8'
    );
    let batch='';
    const maximumBatchCharacters=1024*1024;
    for(let index=0;index<rows.length;index++){
      const serialized=JSON.stringify(rows[index]);
      if(typeof serialized!=='string')
        throw new TypeError('NEURAL_STREAM_ROW_NOT_SERIALIZABLE:'+index);
      const fragment=(index===0?'':',\n')+'    '+serialized;
      if(batch.length>0&&batch.length+fragment.length>maximumBatchCharacters){
        await handle.writeFile(batch,'utf8');
        batch='';
      }
      batch+=fragment;
      if(batch.length>=maximumBatchCharacters){
        await handle.writeFile(batch,'utf8');
        batch='';
      }
    }
    if(batch)await handle.writeFile(batch,'utf8');
    await handle.writeFile('\n  ]\n}\n','utf8');
    await handle.sync();
    await handle.close();
    closed=true;
    await rename(temporaryPath,outputPath);
    return {path:outputPath,row_count:rows.length,atomic:true,streamed:true};
  }catch(error){
    if(!closed){
      await handle.close().catch(()=>{});
      closed=true;
    }
    await unlink(temporaryPath).catch(()=>{});
    throw error;
  }
}


/**
 * Read a JSON object whose final property is one streamed array. The metadata
 * header is parsed once, then each compact array row is parsed independently.
 * This avoids V8's maximum single-string limit for large research datasets.
 */
export async function readJsonObjectArrayStreaming(inputPath,arrayKey='rows'){
  if(typeof inputPath!=='string'||!inputPath.trim())
    throw new TypeError('NEURAL_STREAM_INPUT_PATH_REQUIRED');
  if(typeof arrayKey!=='string'||!arrayKey)
    throw new TypeError('NEURAL_STREAM_ARRAY_KEY_INVALID');
  const stream=createReadStream(inputPath);
  const decoder=new StringDecoder('utf8');
  const hash=createHash('sha256');
  const rows=[];
  let header='',pending='',metadata=null,inArray=false,arrayClosed=false;
  const consumeLine=line=>{
    const normalized=line.endsWith('\\r')?line.slice(0,-1):line;
    if(!inArray){
      if(normalized===`  "${arrayKey}": [`){
        const metadataText=header.trimEnd().replace(/,\\s*$/,'')+'\\n}';
        metadata=JSON.parse(metadataText);
        inArray=true;
      }else{
        header+=normalized+'\\n';
      }
      return;
    }
    if(arrayClosed)return;
    const trimmed=normalized.trim();
    if(!trimmed)return;
    if(trimmed===']'){
      arrayClosed=true;
      return;
    }
    if(trimmed===',')return;
    let rowText=trimmed;
    if(rowText.startsWith(','))rowText=rowText.slice(1).trimStart();
    if(rowText.endsWith(','))rowText=rowText.slice(0,-1).trimEnd();
    if(rowText)rows.push(JSON.parse(rowText));
  };
  try{
    for await(const bytes of stream){
      hash.update(bytes);
      pending+=decoder.write(bytes);
      let newline;
      while((newline=pending.indexOf('\\n'))!==-1){
        const line=pending.slice(0,newline);
        pending=pending.slice(newline+1);
        consumeLine(line);
      }
    }
    pending+=decoder.end();
    if(pending)consumeLine(pending);
  }catch(error){
    stream.destroy();
    throw error;
  }
  if(!metadata||!inArray)
    throw new Error('NEURAL_STREAM_ARRAY_HEADER_NOT_FOUND:'+arrayKey);
  if(!arrayClosed)
    throw new Error('NEURAL_STREAM_ARRAY_NOT_CLOSED:'+arrayKey);
  return {metadata,rows,inputFileSha256:hash.digest('hex'),streamed:true};
}
