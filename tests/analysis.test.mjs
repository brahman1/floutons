import test from 'node:test';
import assert from 'node:assert/strict';
import {MaskPlanner, analyseVideo} from '../dist/analysis.js';
import {FaceTracker} from '../dist/tracker.js';

const W=320,H=180,FPS=30;
const noise=(x,y,seed)=>{const n=Math.sin(x*12.9898+y*78.233+seed*37.7)*43758.5453;return n-Math.floor(n);};
// Textured background and faces: each face is {w,h,at(time)->[x,y]} in image fractions.
const boxAt=(face,time)=>{const [x,y]=face.at(time);return{x,y,w:face.w,h:face.h};};
function draw(faces,time){
 const gray=new Uint8Array(W*H);
 for(let y=0;y<H;y++)for(let x=0;x<W;x++)gray[y*W+x]=70+noise(x>>2,y>>2,1)*60;
 faces.forEach((face,k)=>{const b=boxAt(face,time),x0=Math.round(b.x*W),y0=Math.round(b.y*H),w=Math.round(b.w*W),h=Math.round(b.h*H);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++)if(x0+x>=0&&x0+x<W&&y0+y>=0&&y0+y<H)gray[(y0+y)*W+x0+x]=120+noise(x>>1,y>>1,k+2)*120;});
 return gray;
}
// Share of the face covered by one mask, with the margins used by app.js.
const covered=(face,boxes)=>Math.max(0,...boxes.map(b=>{const m=b.margin??.25+(b.held?b.gap*.35:0),l=b.x-b.w*m,t=b.y-b.h*(m+.05),r=l+b.w*(1+2*m),d=t+b.h*(1.1+2*m);
 return Math.max(0,Math.min(r,face.x+face.w)-Math.max(l,face.x))*Math.max(0,Math.min(d,face.y+face.h)-Math.max(t,face.y))/(face.w*face.h);}));
// seen(faceIndex,time) says whether the detector finds that face.
function run(faces,seconds,seen){
 const frames=Math.round(seconds*FPS),planner=new MaskPlanner(),live=new FaceTracker(),before=[];
 for(let i=0;i<frames;i++){
  const time=i/FPS,gray=draw(faces,time),found=faces.filter((_,k)=>seen(k,time)).map(f=>boxAt(f,time));
  before.push(live.update(found,gray,W,H,time));
  planner.add(time,gray,W,H,i%3===0||i===frames-1?found:null);
 }
 const plan=planner.finish();let oldMisses=0,misses=0;
 for(let i=0;i<frames;i++)for(const face of faces){const b=boxAt(face,i/FPS);if(covered(b,before[i])<.95)oldMisses++;if(covered(b,plan.at(i/FPS))<.95)misses++;}
 return{oldMisses,misses,plan};
}
const face=(at,w=.06,h=.14)=>({w,h,at});

test('a face is masked before its first detection',t=>{
 const r=run([face(s=>[.2+s*.1,.4])],3,(_,s)=>s>=.45);t.diagnostic(`frames exposed: ${r.oldMisses} before, ${r.misses} now`);
 assert.ok(r.oldMisses>=13);assert.equal(r.misses,0);
});
test('a loss of 1.5 seconds is covered',t=>{
 const r=run([face(s=>[.2+s*.08,.4+.05*Math.sin(s*3)])],5,(_,s)=>s<1.5||s>3);t.diagnostic(`frames exposed: ${r.oldMisses} before, ${r.misses} now`);
 assert.ok(r.oldMisses>10);assert.equal(r.misses,0);
});
test('a shaking camera is followed between detections',t=>{
 const r=run([face(s=>[.4+.03*Math.sin(s*31),.4+.04*Math.sin(s*27)],.04,.1)],4,()=>true);t.diagnostic(`frames exposed: ${r.misses}`);
 assert.equal(r.misses,0);
});
test('a face too plain to match follows the camera',()=>{
 // Nothing but the background moves visibly: the flat face can only be followed through the camera movement.
 const at=i=>[.3+i*4/W,.4],shot=i=>{const g=new Uint8Array(W*H);for(let y=0;y<H;y++)for(let x=0;x<W;x++){const u=x-i*4;g[y*W+x]=x>=96+i*4-26&&x<96+i*4+45&&y>=52&&y<117?100:70+noise(u>>2,y>>2,1)*60;}return g;};
 const planner=new MaskPlanner();for(let i=0;i<30;i++)planner.add(i/FPS,shot(i),W,H,i<3?[{x:at(i)[0],y:at(i)[1],w:.06,h:.14}]:[]);
 const plan=planner.finish();for(const i of [5,12,20])assert.ok(covered({x:at(i)[0],y:at(i)[1],w:.06,h:.14},plan.at(i/FPS))>=.95,`frame ${i}`);
});
test('a face seen too small keeps the size found just after',()=>{
 const f=face(()=>[.4,.4]),planner=new MaskPlanner();
 for(let i=0;i<30;i++)planner.add(i/FPS,draw([f],i/FPS),W,H,[i<10?{x:.42,y:.45,w:.04,h:.08}:boxAt(f,0)]);
 const plan=planner.finish();for(const i of [0,5,9])assert.ok(covered(boxAt(f,0),plan.at(i/FPS))>=.99,`frame ${i}`);
});
test('a small crowd with irregular detections stays masked',t=>{
 const crowd=Array.from({length:8},(_,k)=>face(s=>[.04+k*.11+.02*Math.sin(s*2+k),.3+(k%3)*.18+.02*Math.cos(s*3+k)],.05,.12));
 const r=run(crowd,6,(k,s)=>noise(Math.floor(s*5),k,9)>.4);t.diagnostic(`frames exposed out of ${8*6*FPS}: ${r.oldMisses} before, ${r.misses} now`);
 assert.ok(r.misses<=r.oldMisses);assert.ok(r.misses<=8*6*FPS*.01);
});
test('a lost face keeps its mask when a neighbour is detected',()=>{
 const pair=[face(()=>[.3,.4]),face(()=>[.38,.4])];
 const {plan}=run(pair,2,(k,s)=>k===0?s<.9:s>=1);
 assert.ok(covered(boxAt(pair[0],1.3),plan.at(1.3))>=.95);assert.ok(covered(boxAt(pair[1],1.3),plan.at(1.3))>=.95);
});
test('masks end after the face has gone',()=>{
 const {plan}=run([face(()=>[.4,.4])],4,(_,s)=>s<1);
 assert.equal(plan.at(1.5).length,1);assert.equal(plan.at(2.2).length,0);
});

test('weak detections extend a clear face but never create one',()=>{
 const f=face(()=>[.4,.4]),build=score=>{const p=new MaskPlanner(.3);for(let i=0;i<90;i++)p.add(i/FPS,draw([f],i/FPS),W,H,[{...boxAt(f,0),score:score(i)}]);return p.finish();};
 assert.equal(build(()=>.2).at(1).length,0);
 const plan=build(i=>i===45?.5:.2);assert.equal(plan.at(0).length,1);assert.equal(plan.at(2.9).length,1);
});

const gray=new Uint8Array(W*H).map((_,i)=>i%200);
const source=(count,closed)=>(async function*(){for(let i=0;i<count;i++)yield{timestamp:i/FPS,close(){closed.push(i);}};})();
const readFrame=()=>({canvas:{width:100,height:100},gray,width:W,height:H});
test('detectors never receive two images at once and every frame is released',async()=>{
 let calls=0;const closed=[],make=()=>{let busy=false;return{async detect(){assert.equal(busy,false);busy=true;calls++;await new Promise(r=>setTimeout(r,Math.random()*4));busy=false;return{detections:[{boundingBox:{originX:40,originY:40,width:10,height:20}}]};}};};
 const plan=await analyseVideo({samples:source(60,closed),detectors:[make(),make(),make()],interval:.1,threshold:.3,readFrame,isCancelled:()=>false,onProgress(){}});
 assert.equal(calls,21);// every third image, plus the last one
 assert.equal(closed.length,60);assert.equal(plan.at(1).length,1);
});
test('a failed detection stops the analysis',async()=>{
 const closed=[];await assert.rejects(analyseVideo({samples:source(30,closed),detectors:[{detect:async()=>{throw new Error('broken');}}],interval:.1,threshold:.3,readFrame,isCancelled:()=>false,onProgress(){}}),/broken/);
});
test('cancelling stops the analysis',async()=>{
 const closed=[];let cancelled=false;
 await assert.rejects(analyseVideo({samples:source(90,closed),detectors:[{detect:async()=>({detections:[]})}],interval:.1,threshold:.3,readFrame,isCancelled:()=>cancelled,onProgress(time){if(time>1)cancelled=true;}}),/cancelled/);
 assert.ok(closed.length<90);
});
