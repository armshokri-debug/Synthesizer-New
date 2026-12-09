// Experimental source-owned sample identity, separate from browser clock labels.
// Marker channels are never audible. A 32-bit ordinal is split into two
// exactly representable, nonzero Float32 values. No modulo wrap is accepted.
const WORD=65536, LIMIT=WORD*WORD;
export function encodeOrdinal(n){
 if(!Number.isSafeInteger(n)||n<0||n>=LIMIT)throw Error('Invalid render ordinal');
 return [(n%WORD+1)/WORD,(Math.floor(n/WORD)+1)/WORD];
}
export function decodeOrdinal(l,h){
 const low=l*WORD-1,high=h*WORD-1;
 if(!Number.isInteger(low)||!Number.isInteger(high)||low<0||high<0||low>=WORD||high>=WORD)
  throw Error('Invalid render sequence marker');
 return high*WORD+low;
}
export class RendererSequenceWriter {
 constructor(start,end){
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<=start||end>=LIMIT)throw Error('Invalid capture window');
  this.start=start;this.end=end;this.ordinal=0;this.count=0;
  this.left=new Float32Array(end-start);this.right=new Float32Array(end-start);
 }
 write(marker,l,r){
  const [lo,hi]=marker??[];
  if(!lo||!hi||lo.length!==l.length||hi.length!==l.length||r.length!==l.length||this.ordinal+l.length>LIMIT)
   throw Error('Invalid source quantum');
  for(let i=0;i<l.length;i++){
   const n=this.ordinal+i;
   lo[i]=(n%WORD+1)/WORD;hi[i]=(Math.floor(n/WORD)+1)/WORD;
   if(n>=this.start&&n<this.end){
    if(!Number.isFinite(l[i])||!Number.isFinite(r[i]))throw Error('Non-finite source PCM');
    const at=n-this.start;
    this.left[at]=l[i];this.right[at]=r[i];this.count++;
   }
  }
  this.ordinal+=l.length;
 }
 get complete(){return this.count===this.end-this.start;}
}
export class RendererSequenceCapture {
 constructor(start,end){
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<=start||end>=LIMIT)throw Error('Invalid capture window');
  this.start=start;this.end=end;this.next=null;this.count=0;this.failed=false;
  this.left=new Float32Array(end-start);this.right=new Float32Array(end-start);
 }
 append(audio,marker){
  if(this.failed)throw Error('Capture is terminal');
  try{
   const [l,r]=audio??[],[lo,hi]=marker??[];
   if(!l||!r||!lo||!hi||!l.length||l.length!==r.length||lo.length!==l.length||hi.length!==l.length)
    throw Error('Invalid capture quantum');
   for(let i=0;i<l.length;i++){
    const n=decodeOrdinal(lo[i],hi[i]);
    if(this.next===null&&n>this.start)throw Error('Missed capture start');
    if(this.next!==null&&n!==this.next)throw Error('Render ordinal discontinuity: expected '+this.next+' actual '+n);
    this.next=n+1;
    if(n>=this.start&&n<this.end){
     if(!Number.isFinite(l[i])||!Number.isFinite(r[i]))throw Error('Non-finite captured PCM');
     const at=n-this.start;
     if(at!==this.count)throw Error('Capture chunk discontinuity');
     this.left[at]=l[i];this.right[at]=r[i];this.count++;
    }
   }
  }catch(error){this.failed=true;throw error;}
 }
 get complete(){return !this.failed&&this.count===this.end-this.start;}
}
