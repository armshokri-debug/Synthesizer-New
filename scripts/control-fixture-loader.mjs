// Node-only control fixture loader. Worklet asset imports are inert URLs;
// no audio or WASM success is simulated by this loader.
import {existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {stripTypeScriptTypes} from 'node:module';
export async function resolve(spec,ctx,next){
  if(spec.endsWith('?worker&url'))return {url:'data:text/javascript,export default '+encodeURIComponent(JSON.stringify(spec)),shortCircuit:true};
  if(spec.startsWith('.')&&ctx.parentURL?.startsWith('file:')){
    const u=new URL(spec,ctx.parentURL);
    for(const x of [u.href,u.href+'.ts',u.href+'/index.ts'])if(x.endsWith('.ts')&&existsSync(fileURLToPath(x)))return {url:x,shortCircuit:true};
  }
  return next(spec,ctx);
}
export async function load(url,ctx,next){
  if(url.startsWith('file:')&&url.endsWith('.ts'))return {format:'module',source:stripTypeScriptTypes(readFileSync(fileURLToPath(url),'utf8'),{mode:'transform'}),shortCircuit:true};
  return next(url,ctx);
}
