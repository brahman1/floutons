// First export pass: look at the whole video, then decide where the masks go.
// Faces are detected on every image (every other one on phones) and followed by image matching in between.
// In a crowd the detector hesitates from one image to the next: weak detections extend a face, but a face
// that was never detected clearly gets no mask.
// Knowing the future lets a mask start before the first detection and cover temporary losses.
import { matchPatch } from './tracker.js?v=20261219-two-pass';
const LEAD=.5;         // mask kept before the first detection of a face
const HOLD=.8;         // mask kept after its last detection
const BRIDGE=2;        // longest loss filled when the same face is found again
const GATE=.7;         // furthest match, in face sizes; beyond it, both masks are kept
const SCENE_CHANGE=42; // mean grey difference that forces a detection
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const inside=(v,size)=>clamp(v,0,Math.max(0,1-size));

export class MaskPlanner{
 constructor(strong=0){this.strong=strong;this.tracks=[];this.finished=[];this.history=[];this.time=-Infinity;}
 // detections is null on frames that were only followed, not analysed.
 add(time,gray,width,height,detections){
  if(time<=this.time)return;
  const previous=this.history.at(-1),dt=previous?time-previous.time:0;
  for(const track of this.tracks){
   const box=track.box,shift=previous?matchPatch(previous.gray,gray,width,height,box,track.vx*dt,track.vy*dt):null;
   const drift=time-track.lastSeen<=HOLD?1:0;
   track.box={...box,x:inside(box.x+(shift?shift.x:track.vx*dt*drift),box.w),y:inside(box.y+(shift?shift.y:track.vy*dt*drift),box.h)};
   track.pending.push({time,...track.box,gap:time-track.lastSeen});
  }
  if(detections){
   const pairs=[];
   for(const track of this.tracks)for(const box of detections){
    const dx=(box.x+box.w/2-track.box.x-track.box.w/2)/Math.max(track.box.w,box.w),dy=(box.y+box.h/2-track.box.y-track.box.h/2)/Math.max(track.box.h,box.h);
    const cost=Math.hypot(dx,dy)+Math.abs(Math.log(box.w/track.box.w))*.3;
    if(cost<GATE)pairs.push({cost,track,box});
   }
   // Closest pairs first, so a lost face does not steal the detection of its neighbour.
   pairs.sort((a,b)=>a.cost-b.cost);
   const usedTracks=new Set(),usedBoxes=new Set();
   for(const {track,box} of pairs){if(usedTracks.has(track)||usedBoxes.has(box))continue;usedTracks.add(track);usedBoxes.add(box);this.confirm(track,box,time);}
   for(const box of detections)if(!usedBoxes.has(box))this.tracks.push(this.create(box,time,gray,width,height));
  }
  this.tracks=this.tracks.filter(track=>{if(time-track.lastSeen<=BRIDGE)return true;this.close(track);return false;});
  this.history.push({time,gray});
  while(time-this.history[0].time>LEAD)this.history.shift();
  this.time=time;
 }
 create(box,time,gray,width,height){
  const records=[{time,...box,gap:0}];let current=box,later=gray;
  for(let i=this.history.length-1;i>=0;i--){
   const earlier=this.history[i];if(time-earlier.time>LEAD)break;
   const shift=matchPatch(later,earlier.gray,width,height,current,0,0);
   if(shift)current={...current,x:inside(current.x+shift.x,current.w),y:inside(current.y+shift.y,current.h)};
   records.push({time:earlier.time,...current,gap:time-earlier.time});later=earlier.gray;
  }
  return{clear:!(box.score<this.strong),records:records.reverse(),pending:[],box,anchor:box,lastSeen:time,vx:0,vy:0};
 }
 confirm(track,box,time){
  if(!(box.score<this.strong))track.clear=true;
  const guess=track.box,span=time-track.lastSeen;
  const ex=box.x+box.w/2-guess.x-guess.w/2,ey=box.y+box.h/2-guess.y-guess.h/2;
  // Spread the matching error over the frames since the previous detection.
  for(const p of track.pending){
   const f=(p.time-track.lastSeen)/span,w=track.anchor.w+(box.w-track.anchor.w)*f,h=track.anchor.h+(box.h-track.anchor.h)*f;
   track.records.push({time:p.time,x:p.x+p.w/2+ex*f-w/2,y:p.y+p.h/2+ey*f-h/2,w,h,gap:Math.min(p.gap,time-p.time)});
  }
  track.vx=clamp((box.x+box.w/2-track.anchor.x-track.anchor.w/2)/span,-2,2);track.vy=clamp((box.y+box.h/2-track.anchor.y-track.anchor.h/2)/span,-2,2);
  track.pending=[];track.box=track.anchor=box;track.lastSeen=time;
 }
 close(track){if(track.clear)this.finished.push(track.records.concat(track.pending.filter(p=>p.gap<=HOLD)));}
 finish(){this.tracks.forEach(track=>this.close(track));this.tracks=[];this.history=[];return new MaskPlan(this.finished);}
}

export class MaskPlan{
 constructor(tracks){this.tracks=tracks;}
 at(time){
  const boxes=[];
  for(const records of this.tracks){
   if(time<records[0].time-.02||time>records.at(-1).time+.02)continue;
   let low=0,high=records.length-1;
   while(high-low>1){const middle=(low+high)>>1;if(records[middle].time<=time)low=middle;else high=middle;}
   const a=records[low],b=records[high],f=b.time>a.time?clamp((time-a.time)/(b.time-a.time),0,1):0;
   const mix=key=>a[key]+(b[key]-a[key])*f,gap=mix('gap');
   boxes.push({x:mix('x'),y:mix('y'),w:mix('w'),h:mix('h'),gap,held:gap>.1});
  }
  return boxes;
 }
}

// readFrame(sample) returns {canvas,gray,width,height}; each detector works on one image at a time.
// interval is the time between two detections, threshold the score of a clear one.
export async function analyseVideo({samples,detectors,interval,threshold,readFrame,isCancelled,onProgress}){
 const planner=new MaskPlanner(threshold),queue=[];let running=0,launched=0,lastDetection=-Infinity,previousGray=null,canvas=null;
 const settle=async()=>{
  const item=queue.shift();let boxes=null;
  if(item.detection){boxes=await item.detection;running--;}
  planner.add(item.time,item.gray,item.width,item.height,boxes);onProgress(item.time);
 };
 // detect() copies the image before returning, so the canvas can be reused at once.
 const launch=async()=>{
  while(running>=detectors.length)await settle();
  if(isCancelled())throw new Error('cancelled');
  const detection=detectors[launched++%detectors.length].detect(canvas,threshold/2).then(result=>normalise(result,canvas));
  detection.catch(()=>{});running++;return{detection};
 };
 for await(const sample of samples){
  let time,view;
  try{if(isCancelled())throw new Error('cancelled');time=sample.timestamp;view=readFrame(sample);canvas=view.canvas;}finally{sample.close();}
  let detection=null;
  if(time-lastDetection>=interval-.005||sceneChanged(previousGray,view.gray)){
   ({detection}=await launch());lastDetection=time;
  }
  queue.push({time,gray:view.gray,width:view.width,height:view.height,detection});previousGray=view.gray;
  // Keep the latest image: if it turns out to be the last one, it must be analysed too.
  while(queue.length>1&&!queue[0].detection)await settle();
 }
 const last=queue.at(-1);if(last&&!last.detection)({detection:last.detection}=await launch());
 while(queue.length)await settle();
 if(isCancelled())throw new Error('cancelled');
 return planner.finish();
}
export const normalise=(result,size)=>result.detections.map(d=>({x:d.boundingBox.originX/size.width,y:d.boundingBox.originY/size.height,w:d.boundingBox.width/size.width,h:d.boundingBox.height/size.height,score:d.score}));
function sceneChanged(before,after){
 if(before?.length!==after.length)return true;
 let change=0,count=0;for(let i=0;i<after.length;i+=37){change+=Math.abs(after[i]-before[i]);count++;}
 return change/count>SCENE_CHANGE;
}
