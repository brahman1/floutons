import { T } from './messages.js?v=20261219-languages';
// Screen protection and estimates depend on capabilities, not the device brand.
export class ExportActivity {
 constructor(element){
  this.element=element;this.active=false;this.session=0;this.lock=null;this.pending=false;
  document.addEventListener('visibilitychange',()=>{
   if(!this.active)return;
   if(document.visibilityState==='visible')this.acquire();
   this.paint();
  });
 }
 start(){
  this.active=true;this.session++;this.progress=0;this.started=null;this.lockMessage=T.lockAsking;
  this.element.hidden=false;this.paint();this.timer=setInterval(()=>this.paint(),1000);this.acquire();
 }
 beginProcessing(){this.started=performance.now();this.progress=0;this.paint();}
 update(progress){if(Number.isFinite(progress))this.progress=Math.max(this.progress,Math.min(1,Math.max(0,progress)));this.paint();}
 async acquire(){
  if(!this.active||document.visibilityState!=='visible'||this.lock||this.pending)return;
  if(!navigator.wakeLock?.request){this.lockMessage=T.lockUnavailable;this.paint();return;}
  this.pending=true;const session=this.session;
  try{
   const lock=await navigator.wakeLock.request('screen');
   if(!this.active||session!==this.session){await lock.release();return;}
   this.lock=lock;this.lockMessage=T.lockOn;
   lock.addEventListener('release',()=>{
    if(this.lock!==lock)return;
    this.lock=null;
    if(this.active){this.lockMessage=T.lockLost;this.paint();}
   });
  }catch{
   if(this.active&&session===this.session)this.lockMessage=T.lockRefused;
  }finally{
   this.pending=false;
   if(this.active&&session!==this.session)this.acquire();
   this.paint();
  }
 }
 paint(){
  if(!this.active)return;
  let timing=T.preparingExport;
  if(this.started!==null){
   const elapsed=(performance.now()-this.started)/1000;
   let remaining=T.estimating;
   if(this.progress>=.995)remaining=T.finishingStep;
   else if(elapsed>=5&&this.progress>=.005){
    const seconds=elapsed*(1-this.progress)/this.progress;
    remaining=T.remaining(formatWait(seconds));
   }
   timing=T.elapsed(formatWait(elapsed),remaining);
  }
  const screen=document.visibilityState==='visible'?this.lockMessage:T.background;
  this.element.textContent=`${timing}\n${screen}`;
 }
 async finish(){
  this.active=false;this.session++;clearInterval(this.timer);this.element.hidden=true;
  const lock=this.lock;this.lock=null;
  if(lock)await lock.release().catch(()=>{});
 }
}
function formatWait(seconds){
 if(!Number.isFinite(seconds)||seconds<0)return T.moments;
 const rounded=Math.ceil(seconds);
 if(rounded<60)return `${rounded} s`;
 const minutes=Math.floor(rounded/60),rest=rounded%60;
 return `${minutes} min${rest?` ${rest} s`:''}`;
}
