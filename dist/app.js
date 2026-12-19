import { T } from './messages.js?v=20261219-languages';
import { CenterFaceDetector } from './detector.js?v=20261219-languages';
import { FaceTracker, manualAt, putKey } from './tracker.js?v=20261219-camera';
import { analyseVideo, normalise } from './analysis.js?v=20261219-camera';
import { ExportActivity } from './export-activity.js?v=20261219-languages';
import { gaussianBlurPixels } from './pixel-blur.js?v=20261004-pixel-blur';
import {Input, Output, Mp4OutputFormat, WebMOutputFormat, BufferTarget, Conversion, ALL_FORMATS, BlobSource, VideoSampleSink} from './assets/mediabunny.mjs';
const $=id=>document.getElementById(id);
const video=$('source'),canvas=$('canvas'),ctx=canvas.getContext('2d'),scratch=document.createElement('canvas'),sc=scratch.getContext('2d');
let detector,modelPromise,fileURL,outputURL,fileName='video',masks=[],drawing=false,start=null,draft=null,busy=false,conversion=null,sourceFile=null,aborted=false,lastTime=-1,loopToken=0;
let exportInput=null,exportBlob=null;
const mobileDevice=/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
const supportsCanvasBlur='filter' in ctx;
const blurPatch=document.createElement('canvas'),blurContext=blurPatch.getContext('2d',{willReadFrequently:true});
let previewReleased=false,previewResumeTime=0,sourceDuration=0;
const exportActivity=new ExportActivity($('processing-details'));
if(mobileDevice)$('resolution').value='1920';
let completionAudio=null;
function prepareCompletionSound(){
 try{
  const Audio=window.AudioContext||window.webkitAudioContext;
  if(!Audio)return;
  if(!completionAudio||completionAudio.state==='closed')completionAudio=new Audio();
  // Unlock playback during the export button gesture, before processing starts.
  completionAudio.resume().catch(()=>{});
 }catch{}
}
function playCompletionSound(){
 try{
  if(!completionAudio||completionAudio.state!=='running')return;
  const now=completionAudio.currentTime;
  [660,880].forEach((frequency,index)=>{
   const tone=completionAudio.createOscillator(),volume=completionAudio.createGain(),start=now+index*.18;
   tone.type='sine';tone.frequency.value=frequency;
   volume.gain.setValueAtTime(0,start);volume.gain.linearRampToValueAtTime(.08,start+.015);volume.gain.exponentialRampToValueAtTime(.001,start+.22);
   tone.connect(volume);volume.connect(completionAudio.destination);tone.start(start);tone.stop(start+.24);
   tone.onended=()=>{tone.disconnect();volume.disconnect();};
  });
 }catch{}
}
const frame=document.createElement('canvas'),frameContext=frame.getContext('2d');
let renderTask=null,renderAgain=false;
const tracker=new FaceTracker(),grayCanvas=document.createElement('canvas'),grayContext=grayCanvas.getContext('2d',{willReadFrequently:true});
let maskHistory=[];
let plan=null; // Face positions for the whole current file, filled by the first export.
function syncMaskList(){const selected=$('mask-select').value;$('mask-select').replaceChildren(new Option(T.newZone,''));masks.forEach((m,i)=>$('mask-select').add(new Option(T.zoneOption(i+1,m.keys.length),String(i))));$('mask-select').value=selected;}

const message=(text,error=false)=>{$('status').textContent=text;$('status').classList.toggle('error',error);};
const clock=t=>Number.isFinite(t)?`${Math.floor(t/60)}:${String(Math.floor(t%60)).padStart(2,'0')}`:'—:—';
const chosenMode=()=>document.querySelector('[name=mode]:checked').value;
function invalidate(){exportBlob=null;if(outputURL){URL.revokeObjectURL(outputURL);outputURL=null;}$('output').removeAttribute('src');$('result').hidden=true;$('reviewed').checked=false;$('download').removeAttribute('href');$('open-output').removeAttribute('href');}
async function loadModel(){
 if(detector)return detector;
 if(!modelPromise)modelPromise=(async()=>{message(T.loadingModel);const engine=new CenterFaceDetector();try{await engine.init();await engine.setOptions({minDetectionConfidence:Number($('sensitivity').value)/100});detector=engine;return detector;}catch(e){engine.close();throw e;}})().catch(e=>{modelPromise=null;throw e;});
 return modelPromise;
}
// Several detectors share the analysis on computers; phones keep one to save memory.
async function openDetectors(){
 const cores=navigator.hardwareConcurrency||2,wanted=mobileDevice||(navigator.deviceMemory||8)<4?1:Math.max(1,Math.min(4,Math.floor(cores/2)));
 const extra=await Promise.all(Array.from({length:wanted-1},async()=>{const engine=new CenterFaceDetector();try{await engine.init();await engine.setOptions({minDetectionConfidence:detector.threshold});return engine;}catch{engine.close();return null;}}));
 return[detector,...extra.filter(Boolean)];
}
function controls(){for(const id of ['play','seek','sensitivity','addmask','replace','export'])$(id).disabled=busy||!detector||!fileURL;for(const id of ['resolution','keep-audio','mask-select'])$(id).disabled=busy;document.querySelectorAll('[name=mode]').forEach(e=>e.disabled=busy);$('file').disabled=busy;$('undo').disabled=busy||!maskHistory.length;$('cancel').hidden=!busy;}
function resizeCanvas(){
 const limit=Number($('resolution').value),longEdge=Math.max(video.videoWidth,video.videoHeight);
 const scale=limit?Math.min(1,limit/longEdge):1;
 canvas.width=Math.max(2,Math.round(video.videoWidth*scale/2)*2);canvas.height=Math.max(2,Math.round(video.videoHeight*scale/2)*2);
 $('resolution-info').textContent=T.size(canvas.width,canvas.height);
}
async function cleanupExport(){
 await exportActivity.finish();
 exportInput?.dispose();exportInput=null;conversion=null;video.pause();
 if(previewReleased&&fileURL){
  previewReleased=false;
  try{const ready=once(video,'loadedmetadata');video.src=fileURL;video.load();await ready;video.currentTime=Math.min(previewResumeTime,video.duration);}catch{}
 }
 busy=false;controls();$('progress').hidden=true;
}
function region(r,mode){
 const x=Math.max(0,Math.floor(r.x)),y=Math.max(0,Math.floor(r.y)),w=Math.min(canvas.width-x,Math.ceil(r.w)),h=Math.min(canvas.height-y,Math.ceil(r.h));if(w<=0||h<=0)return;
 if(mode==='solid'){ctx.fillStyle='#101915';ctx.fillRect(x,y,w,h);return;}
 const sigma=Math.max(12,Math.max(w,h)*.18);
 if(!supportsCanvasBlur){pixelBlurRegion(x,y,w,h,sigma);return;}
 // Replicate the patch edges before blurring so original facial edges cannot bleed in.
 // The padding must cover the whole blur kernel (3 sigma), or the edges turn translucent and reveal the source.
 const pad=Math.ceil(sigma*3);
 scratch.width=w+2*pad;scratch.height=h+2*pad;const rx=frame.width/canvas.width,ry=frame.height/canvas.height;sc.drawImage(frame,x*rx,y*ry,w*rx,h*ry,pad,pad,w,h);sc.drawImage(scratch,pad,pad,1,h,0,pad,pad,h);sc.drawImage(scratch,w+pad-1,pad,1,h,w+pad,pad,pad,h);sc.drawImage(scratch,0,pad,w+2*pad,1,0,0,w+2*pad,pad);sc.drawImage(scratch,0,h+pad-1,w+2*pad,1,0,h+pad,w+2*pad,pad);
 ctx.save();
 try{ctx.beginPath();ctx.rect(x,y,w,h);ctx.clip();ctx.filter=`blur(${sigma}px)`;ctx.drawImage(scratch,x-pad,y-pad);}
 catch{ctx.restore();pixelBlurRegion(x,y,w,h,sigma);return;}
 ctx.restore();
}
function pixelBlurRegion(x,y,w,h,sigma){
 try{
  const scale=Math.min(1,256/Math.max(w,h));
  blurPatch.width=Math.max(1,Math.round(w*scale));blurPatch.height=Math.max(1,Math.round(h*scale));
  const rx=frame.width/canvas.width,ry=frame.height/canvas.height;
  blurContext.drawImage(frame,x*rx,y*ry,w*rx,h*ry,0,0,blurPatch.width,blurPatch.height);
  const patch=blurContext.getImageData(0,0,blurPatch.width,blurPatch.height);
  gaussianBlurPixels(patch.data,patch.width,patch.height,sigma*scale);
  blurContext.putImageData(patch,0,0);
  ctx.drawImage(blurPatch,x,y,w,h);
 }catch{
  // A failed fallback must still protect the face, and must be visible to the user.
  ctx.fillStyle='#101915';ctx.fillRect(x,y,w,h);
  const warning=$('blur-warning');warning.hidden=false;warning.textContent=T.blurFailed;
 }
}
function render(){
 renderAgain=true;
 if(!renderTask)renderTask=(async()=>{while(renderAgain){renderAgain=false;await renderFrame();}})().finally(()=>{renderTask=null;});
 return renderTask;
}
async function renderFrame(){
 if(busy||!detector||video.readyState<2)return;
 // Detect BEFORE drawing: if detection fails, no raw frame reaches the recording canvas.
 const snapshotTime=video.currentTime,snapshotURL=fileURL;
 frame.width=video.videoWidth;frame.height=video.videoHeight;frameContext.drawImage(video,0,0);
 if(plan){paintFrame(plan.at(snapshotTime),snapshotTime);return;}
 const result=await detector.detect(frame);
 if(busy||snapshotURL!==fileURL)return;
 if(video.paused&&Math.abs(video.currentTime-snapshotTime)>.1){renderAgain=true;return;}
 paintFrame(tracker.update(normalise(result,frame),readGray(),grayCanvas.width,grayCanvas.height,snapshotTime),snapshotTime);
}
function loadSample(sample){
 if(frame.width!==sample.displayWidth||frame.height!==sample.displayHeight){frame.width=sample.displayWidth;frame.height=sample.displayHeight;}
 sample.draw(frameContext,0,0);
}
function readGray(){
 const height=Math.max(1,Math.round(frame.height/frame.width*320));if(grayCanvas.width!==320||grayCanvas.height!==height){grayCanvas.width=320;grayCanvas.height=height;}
 grayContext.drawImage(frame,0,0,320,height);
 const rgba=grayContext.getImageData(0,0,320,height).data,gray=new Uint8Array(rgba.length/4);for(let i=0;i<gray.length;i++)gray[i]=(rgba[i*4]*.299+rgba[i*4+1]*.587+rgba[i*4+2]*.114)|0;
 return gray;
}
function paintFrame(tracked,snapshotTime){
 ctx.drawImage(frame,0,0,canvas.width,canvas.height);const mode=chosenMode(),held=tracked.filter(t=>t.held).length,seen=tracked.length-held;
 const zones=[];
 for(const b of tracked){const margin=b.margin??.25+(b.held?b.gap*.35:0);zones.push({x:(b.x-b.w*margin)*canvas.width,y:(b.y-b.h*(margin+.05))*canvas.height,w:b.w*(1+2*margin)*canvas.width,h:b.h*(1.1+2*margin)*canvas.height});}
 for(const m of masks){const r=manualAt(m,snapshotTime);if(r)zones.push({x:r.x*canvas.width,y:r.y*canvas.height,w:r.w*canvas.width,h:r.h*canvas.height});}
 // Each zone is blurred from the source image: draw the strongest blur last so a small zone cannot weaken a larger one.
 zones.sort((a,b)=>Math.max(a.w,a.h)-Math.max(b.w,b.h)).forEach(zone=>region(zone,mode));
 // Small proportional signature, visible in both the preview and every exported frame.
 ctx.save();
 const watermarkSize=Math.min(canvas.width*.032,Math.min(canvas.width,canvas.height)*.024),watermarkMargin=Math.min(canvas.width,canvas.height)*.018;
 ctx.font=`500 ${watermarkSize}px Arial, sans-serif`;ctx.textAlign='right';ctx.textBaseline='top';
 ctx.globalAlpha=.7;ctx.lineWidth=watermarkSize*.15;ctx.lineJoin='round';ctx.strokeStyle='rgba(0,0,0,.65)';ctx.fillStyle='#fff';
 ctx.strokeText('floutons.com',canvas.width-watermarkMargin,watermarkMargin);
 ctx.fillText('floutons.com',canvas.width-watermarkMargin,watermarkMargin);ctx.restore();
 if(draft){ctx.save();ctx.strokeStyle='#d7f67c';ctx.lineWidth=3;ctx.strokeRect(draft.x*canvas.width,draft.y*canvas.height,draft.w*canvas.width,draft.h*canvas.height);ctx.restore();}
 $('facecount').textContent=T.faceCount(seen,masks.length,held);
 $('seek').value=snapshotTime;$('time').textContent=`${clock(snapshotTime)} / ${clock(sourceDuration)}`;
}
async function safeRender(){try{await render();return true;}catch(e){video.pause();message(T.detectionFailed,true);if(busy){aborted=true;conversion?.cancel().catch(()=>{});}return false;}}
async function playbackLoop(token){if(token!==loopToken||video.paused||video.ended)return;if(video.currentTime!==lastTime){lastTime=video.currentTime;if(!await safeRender())return;}if(token!==loopToken||video.paused||video.ended)return;if(video.requestVideoFrameCallback)video.requestVideoFrameCallback(()=>playbackLoop(token));else requestAnimationFrame(()=>playbackLoop(token));}
video.addEventListener('play',()=>{lastTime=-1;$('play').textContent=T.pause;playbackLoop(++loopToken);});
video.addEventListener('pause',()=>{$('play').textContent=T.play;loopToken++;});
video.addEventListener('seeked',()=>{lastTime=-1;safeRender();});
video.addEventListener('ended',()=>safeRender());
video.addEventListener('loadedmetadata',()=>{if(Number.isFinite(video.duration))sourceDuration=video.duration;});
function once(target,event,timeout=15000){return new Promise((resolve,reject)=>{const timer=setTimeout(()=>finish(new Error('timeout')),timeout);const ok=()=>finish();const fail=()=>finish(new Error('unsupported'));function finish(error){clearTimeout(timer);target.removeEventListener(event,ok);target.removeEventListener('error',fail);error?reject(error):resolve();}target.addEventListener(event,ok,{once:true});target.addEventListener('error',fail,{once:true});});}
async function openFile(file){
 if(!file||busy)return;if(file.size>200*1024*1024){message(T.tooBig,true);return;}
 $('blur-warning').hidden=true;
 video.pause();invalidate();drawing=false;canvas.classList.remove('drawing');$('addmask').textContent=T.addZone;masks=[];maskHistory=[];plan=null;syncMaskList();tracker.reset();
 if(fileURL)URL.revokeObjectURL(fileURL);fileURL=URL.createObjectURL(file);sourceFile=file;fileName=file.name.replace(/\.[^.]+$/,'');$('filename').textContent=file.name;$('stage').hidden=true;$('dropzone').hidden=false;message(T.opening);$('export').disabled=true;
 try{const metadata=once(video,'loadedmetadata');video.src=fileURL;video.load();await metadata;if(!Number.isFinite(video.duration)||video.duration<=0||video.duration>180)throw new Error(T.tooLong);if(video.readyState<2)await once(video,'loadeddata');$('seek').max=video.duration;resizeCanvas();await loadModel();$('dropzone').hidden=true;$('stage').hidden=false;await render();message(T.ready);controls();}
 catch(e){URL.revokeObjectURL(fileURL);fileURL=null;video.removeAttribute('src');video.load();$('stage').hidden=true;$('dropzone').hidden=false;message(e.message===T.tooLong?e.message:T.cannotOpen,true);controls();}
}
$('file').addEventListener('change',e=>{openFile(e.target.files[0]);e.target.value='';});$('replace').onclick=()=>$('file').click();
const dz=$('dropzone');['dragenter','dragover'].forEach(type=>dz.addEventListener(type,e=>{e.preventDefault();dz.classList.add('dragging');}));['dragleave','drop'].forEach(type=>dz.addEventListener(type,e=>{e.preventDefault();dz.classList.remove('dragging');}));dz.addEventListener('drop',e=>openFile(e.dataTransfer.files[0]));
$('play').onclick=async()=>{if(video.paused){try{await video.play();}catch{message(T.playFailed,true);}}else video.pause();};
$('seek').oninput=()=>{video.pause();video.currentTime=Number($('seek').value);};
$('sensitivity').onchange=async()=>{video.pause();tracker.reset();plan=null;invalidate();$('sensitivity-value').textContent=Number($('sensitivity').value)<=35?T.high:T.moderate;if(detector){await detector.setOptions({minDetectionConfidence:Number($('sensitivity').value)/100});safeRender();}};
document.querySelectorAll('[name=mode]').forEach(el=>el.onchange=()=>{invalidate();$('blur-warning').hidden=true;safeRender();if(el.value==='blur'&&!supportsCanvasBlur)message(T.pixelBlur);});
$('resolution').onchange=()=>{video.pause();invalidate();if(fileURL&&video.videoWidth){resizeCanvas();safeRender();}};
$('keep-audio').onchange=()=>invalidate();
$('addmask').onclick=()=>{video.pause();drawing=!drawing;canvas.classList.toggle('drawing',drawing);$('addmask').textContent=drawing?T.finishZones:T.addZone;message(drawing?T.drawHint:T.reviewPreview);};
const point=e=>{const r=canvas.getBoundingClientRect();return{x:Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),y:Math.max(0,Math.min(1,(e.clientY-r.top)/r.height))};};
canvas.onpointerdown=e=>{if(!drawing||busy)return;start=point(e);canvas.setPointerCapture(e.pointerId);};
canvas.onpointermove=e=>{if(!start)return;const p=point(e);draft={x:Math.min(start.x,p.x),y:Math.min(start.y,p.y),w:Math.abs(p.x-start.x),h:Math.abs(p.y-start.y)};safeRender();};
canvas.onpointerup=()=>{if(draft&&draft.w>.01&&draft.h>.01){maskHistory.push(structuredClone(masks));let selected=$('mask-select').value;let mask=selected!==''?masks[Number(selected)]:null;if(!mask){mask={keys:[]};masks.push(mask);selected=String(masks.length-1);}putKey(mask,draft,video.currentTime);syncMaskList();$('mask-select').value=selected;invalidate();}start=null;draft=null;safeRender();controls();};canvas.onpointercancel=()=>{start=null;draft=null;safeRender();};
$('undo').onclick=()=>{masks=maskHistory.pop()||[];syncMaskList();invalidate();safeRender();controls();};
async function analyseFile(onProgress){
 const track=await exportInput.getPrimaryVideoTrack();
 if(!track||!await track.canDecode())throw new Error(T.codec);
 message(T.preparingSearch);
 const detectors=await openDetectors();
 try{
  exportActivity.beginProcessing();
  return await analyseVideo({samples:new VideoSampleSink(track).samples(),detectors,interval:detectors.length>2?.033:.065,threshold:detector.threshold,isCancelled:()=>aborted,
   readFrame:sample=>{loadSample(sample);const gray=readGray();return{canvas:frame,gray,width:grayCanvas.width,height:grayCanvas.height};},
   onProgress:time=>onProgress(Math.min(1,Math.max(0,time/sourceDuration)))});
 }finally{for(const engine of detectors)if(engine!==detector)engine.close();}
}
$('export').onclick=async()=>{
 if(busy)return;
 if(!window.VideoEncoder||!window.VideoDecoder){message(T.browserNeeded,true);return;}
 prepareCompletionSound();
 const keepAudio=$('keep-audio').checked;
 video.pause();invalidate();drawing=false;start=null;draft=null;canvas.classList.remove('drawing');$('addmask').textContent=T.addZone;busy=true;aborted=false;controls();$('progress').hidden=false;$('progress').value=0;
 try{
  exportActivity.start();
  await renderTask;tracker.reset();resizeCanvas();
  // Release the preview decoder before opening the export decoder (limited on iOS).
  previewResumeTime=video.currentTime;sourceDuration=video.duration;previewReleased=true;video.removeAttribute('src');video.load();
  exportInput=new Input({formats:ALL_FORMATS,source:new BlobSource(sourceFile)});
  let output,mime,extension,startOffset=0;
  for(const format of [new Mp4OutputFormat(),new WebMOutputFormat()]){
   if(aborted)break;
   output=new Output({format,target:new BufferTarget()});
   // Empty tags: never copy the source title, comments or other descriptive metadata.
   conversion=await Conversion.init({input:exportInput,output,tracks:'primary',tags:{},video:{forceTranscode:true,allowTransformationMetadata:false,processedWidth:canvas.width,processedHeight:canvas.height,process:sample=>{
    if(aborted||!plan)throw new Error('cancelled');
    loadSample(sample);paintFrame(plan.at(sample.timestamp+startOffset),sample.timestamp);return canvas;
   }},audio:{discard:!keepAudio}});
   const videoUsed=conversion.utilizedTracks.some(t=>t.type==='video');
   const lost=conversion.discardedTracks.some(t=>!['discarded_by_user','max_track_count_reached','not_primary_track'].includes(t.reason));
   if(conversion.isValid&&videoUsed&&!lost){mime=format instanceof Mp4OutputFormat?'video/mp4':'video/webm';extension=mime==='video/mp4'?'mp4':'webm';break;}
   await conversion.cancel();conversion=null;
  }
  if(aborted)throw new Error('cancelled');
  if(!conversion)throw new Error(T.cannotEncode(keepAudio));
  // The converter shifts videos that do not start at zero; the plan keeps the source times.
  startOffset=Math.max(0,await exportInput.getFirstTimestamp(conversion.utilizedTracks));
  const ready=Boolean(plan),share=ready?0:.8;
  if(!ready)plan=await analyseFile(p=>{$('progress').value=p*share;exportActivity.update(p);message(T.searching(Math.round(p*100)));});
  conversion.onProgress=p=>{$('progress').value=share+p*(1-share);exportActivity.update(p);message(T.creating(ready,Math.round(p*100)));};
  exportActivity.beginProcessing();
  await conversion.execute();
  if(aborted)throw new Error('cancelled');
  const blob=new Blob([output.target.buffer],{type:mime});if(!blob.size)throw new Error(T.emptyFile);
  exportBlob=blob;outputURL=URL.createObjectURL(blob);$('open-output').href=outputURL;$('output').src=outputURL;$('download').href=outputURL;$('download').download=`${fileName}-${T.fileSuffix}.${extension}`;
  $('result').hidden=false;message(T.created(keepAudio));playCompletionSound();$('result').scrollIntoView({behavior:'smooth',block:'start'});
 }catch(e){
  if(conversion)await conversion.cancel().catch(()=>{});
  const decoding=/decoder|decode|decoding|codec/i.test(e.message||'');
  message(aborted?T.cancelled:decoding?T.cannotDecode:T.exportFailed(e.message),!aborted);
 }
 finally{await cleanupExport();}
};
$('cancel').onclick=()=>{aborted=true;exportActivity.finish();conversion?.cancel().catch(()=>{});};
$('reviewed').onchange=()=>{const enabled=$('reviewed').checked;$('download').classList.toggle('disabled',!enabled);$('download').setAttribute('aria-disabled',String(!enabled));};$('download').onclick=async e=>{
 if(!$('reviewed').checked){e.preventDefault();message(T.reviewFirst);return;}
 if(!exportBlob){e.preventDefault();message(T.createFirst,true);return;}
 if(window.showSaveFilePicker&&window.top===window){
  e.preventDefault();
  try{const ext=exportBlob.type==='video/mp4'?'.mp4':'.webm';const handle=await window.showSaveFilePicker({suggestedName:$('download').download,types:[{description:T.fileType,accept:{[exportBlob.type]:[ext]}}]});const writable=await handle.createWritable();await writable.write(exportBlob);await writable.close();message(T.saved);}
  catch(error){if(error.name==='AbortError')return;message(T.saveBlocked,true);}
 }else message(T.downloadAsked);
};
window.addEventListener('beforeunload',()=>{if(fileURL)URL.revokeObjectURL(fileURL);if(outputURL)URL.revokeObjectURL(outputURL);detector?.close();});
if(!window.VideoEncoder||!window.VideoDecoder)message(T.browserAdvice,true);
