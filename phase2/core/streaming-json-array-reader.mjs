import {createReadStream} from 'node:fs';
import {StringDecoder} from 'node:string_decoder';
import {createHash} from 'node:crypto';

const isWhitespace=character=>character!==null&&/[\\t\\n\\r ]/.test(character);
const isValueDelimiter=character=>character===null||character===','||
  character==='}'||character===']'||isWhitespace(character);

/**
 * Read a JSON document whose one top-level property is a large array, parsing
 * that array one element at a time. This avoids Node's ~512 MiB maximum string
 * length when a research cohort contains many long temporal sequences.
 *
 * The file SHA-256 is computed from the original bytes during the same pass.
 * Non-array top-level properties are parsed normally and should remain small.
 */
export async function readJsonObjectWithStreamingArray(filePath,{
  arrayKey='rows',
  highWaterMark=64*1024,
  maximumArrayItems=1_000_000
}={}) {
  if(typeof filePath!=='string'||!filePath)
    throw new TypeError('STREAMING_JSON_FILE_PATH_REQUIRED');
  if(typeof arrayKey!=='string'||!arrayKey)
    throw new TypeError('STREAMING_JSON_ARRAY_KEY_REQUIRED');
  if(!Number.isInteger(highWaterMark)||highWaterMark<1)
    throw new TypeError('STREAMING_JSON_HIGH_WATER_MARK_INVALID');
  if(!Number.isSafeInteger(maximumArrayItems)||maximumArrayItems<0)
    throw new TypeError('STREAMING_JSON_MAXIMUM_ARRAY_ITEMS_INVALID');

  const stream=createReadStream(filePath,{highWaterMark});
  const iterator=stream[Symbol.asyncIterator]();
  const decoder=new StringDecoder('utf8');
  const digest=createHash('sha256');
  let text='';
  let offset=0;
  let ended=false;

  async function fill() {
    while(offset>=text.length&&!ended) {
      const next=await iterator.next();
      if(next.done) {
        text=decoder.end();
        offset=0;
        ended=true;
      } else {
        digest.update(next.value);
        text=decoder.write(next.value);
        offset=0;
      }
      if(text.length>0)return;
    }
  }
  async function peek() {
    await fill();
    return offset<text.length?text[offset]:null;
  }
  async function take() {
    const character=await peek();
    if(character!==null)offset++;
    return character;
  }
  async function skipWhitespace() {
    while(isWhitespace(await peek()))await take();
  }
  async function expect(expected,code='STREAMING_JSON_UNEXPECTED_TOKEN') {
    await skipWhitespace();
    const actual=await take();
    if(actual!==expected)
      throw new SyntaxError(code+':EXPECTED_'+JSON.stringify(expected)+
        '_GOT_'+JSON.stringify(actual));
  }
  async function readStringRaw() {
    let raw=await take();
    if(raw!=='"')throw new SyntaxError('STREAMING_JSON_STRING_EXPECTED');
    let escaped=false;
    while(true) {
      const character=await take();
      if(character===null)throw new SyntaxError('STREAMING_JSON_UNTERMINATED_STRING');
      raw+=character;
      if(escaped)escaped=false;
      else if(character==='\\')escaped=true;
      else if(character==='"')return raw;
    }
  }
  async function readRawValue() {
    await skipWhitespace();
    const first=await peek();
    if(first===null)throw new SyntaxError('STREAMING_JSON_VALUE_MISSING');
    if(first==='"')return readStringRaw();

    let raw=await take();
    const closing=first==='{'?'}':first==='['?']':null;
    if(closing===null) {
      while(!isValueDelimiter(await peek()))raw+=await take();
      return raw;
    }

    const stack=[closing];
    let inString=false;
    let escaped=false;
    while(stack.length) {
      const character=await take();
      if(character===null)throw new SyntaxError('STREAMING_JSON_UNTERMINATED_COMPOSITE_VALUE');
      raw+=character;
      if(inString) {
        if(escaped)escaped=false;
        else if(character==='\\')escaped=true;
        else if(character==='"')inString=false;
        continue;
      }
      if(character==='"') {
        inString=true;
        continue;
      }
      if(character==='{')stack.push('}');
      else if(character==='[')stack.push(']');
      else if(character===stack.at(-1))stack.pop();
      else if(character==='}'||character===']')
        throw new SyntaxError('STREAMING_JSON_MISMATCHED_COMPOSITE_DELIMITER');
    }
    return raw;
  }

  async function readArray() {
    await expect('[','STREAMING_JSON_ARRAY_OPEN_EXPECTED');
    const values=[];
    await skipWhitespace();
    if(await peek()===']') {
      await take();
      return values;
    }
    while(true) {
      if(values.length>=maximumArrayItems)
        throw new RangeError('STREAMING_JSON_ARRAY_ITEM_LIMIT_EXCEEDED');
      const raw=await readRawValue();
      const value=JSON.parse(raw);
      if(value===null||typeof value!=='object'||Array.isArray(value))
        throw new TypeError('STREAMING_JSON_ROW_OBJECT_REQUIRED');
      values.push(value);
      await skipWhitespace();
      const separator=await take();
      if(separator===']')return values;
      if(separator!==',')
        throw new SyntaxError('STREAMING_JSON_ARRAY_SEPARATOR_INVALID');
      await skipWhitespace();
      if(await peek()===']')
        throw new SyntaxError('STREAMING_JSON_TRAILING_ARRAY_COMMA');
    }
  }

  await expect('{','STREAMING_JSON_ROOT_OBJECT_REQUIRED');
  const document={};
  let arrayFound=false;
  await skipWhitespace();
  if(await peek()==='}') {
    await take();
  } else {
    while(true) {
      const key=JSON.parse(await readStringRaw());
      if(Object.prototype.hasOwnProperty.call(document,key))
        throw new SyntaxError('STREAMING_JSON_DUPLICATE_TOP_LEVEL_KEY:'+key);
      await expect(':','STREAMING_JSON_PROPERTY_COLON_EXPECTED');
      if(key===arrayKey) {
        if(arrayFound)throw new SyntaxError('STREAMING_JSON_TARGET_ARRAY_DUPLICATED');
        document[key]=await readArray();
        arrayFound=true;
      } else {
        document[key]=JSON.parse(await readRawValue());
      }
      await skipWhitespace();
      const separator=await take();
      if(separator==='}')break;
      if(separator!==',')
        throw new SyntaxError('STREAMING_JSON_ROOT_SEPARATOR_INVALID');
      await skipWhitespace();
      if(await peek()==='}')
        throw new SyntaxError('STREAMING_JSON_TRAILING_OBJECT_COMMA');
    }
  }
  await skipWhitespace();
  if(await peek()!==null)
    throw new SyntaxError('STREAMING_JSON_TRAILING_CONTENT');
  if(!arrayFound)
    throw new TypeError('STREAMING_JSON_TARGET_ARRAY_MISSING:'+arrayKey);
  return {document,sha256:digest.digest('hex')};
}
