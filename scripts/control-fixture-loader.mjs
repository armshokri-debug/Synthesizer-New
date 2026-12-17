// Node-only control fixture loader. Worklet asset imports are inert URLs;
// no audio or WASM success is simulated by this loader.
import {existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
const ts=(await import(process.env.SY1_TYPESCRIPT_PATH || 'typescript')).default;
export async function resolve(spec,ctx,next){
  if(spec.endsWith('?worker&url'))return {url:'data:text/javascript,export default '+encodeURIComponent(JSON.stringify(spec)),shortCircuit:true};
  if(spec.startsWith('.')&&ctx.parentURL?.startsWith('file:')){
    const u=new URL(spec,ctx.parentURL);
    for(const x of [u.href,u.href+'.ts',u.href+'/index.ts'])if(x.endsWith('.ts')&&existsSync(fileURLToPath(x)))return {url:x,shortCircuit:true};
  }
  return next(spec,ctx);
}
export async function load(url,ctx,next){
  if(url.startsWith('file:')&&url.endsWith('.ts')){
    const source=ts.transpileModule(readFileSync(fileURLToPath(url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
    // Only explicitly enabled candidate fixtures emulate the Vite build flag.
    const env=process.env.VITE_SY1_NATIVE_STUDIO_CANDIDATE==='1'
      ?'import.meta.env = Object.freeze({VITE_SY1_NATIVE_STUDIO_CANDIDATE:"1"});\n':'';
    return {format:'module',source:env+source,shortCircuit:true};
  }
  return next(url,ctx);
}
