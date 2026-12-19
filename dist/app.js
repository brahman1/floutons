import { CenterFaceDetector } from './detector.js?v=20261219-two-pass';
import { FaceTracker, manualAt, putKey } from './tracker.js?v=20261219-camera';
import { analyseVideo, normalise } from './analysis.js?v=20261219-camera';
import { ExportActivity } from './export-activity.js?v=20261219-two-pass';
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
function syncMaskList(){const selected=$('mask-select').value;$('mask-select').replaceChildren(new Option('Nouvelle zone',''));masks.forEach((m,i)=>$('mask-select').add(new Option(`Zone ${i+1} · ${m.keys.length} position${m.keys.length>1?'s':''}`,String(i))));$('mask-select').value=selected;}

const message=(text,error=false)=>{$('status').textContent=text;$('status').classList.toggle('error',error);};
const clock=t=>Number.isFinite(t)?`${Math.floor(t/60)}:${String(Math.floor(t%60)).padStart(2,'0')}`:'—:—';
const chosenMode=()=>document.querySelector('[name=mode]:checked').value;
function invalidate(){exportBlob=null;if(outputURL){URL.revokeObjectURL(outputURL);outputURL=null;}$('output').removeAttribute('src');$('result').hidden=true;$('reviewed').checked=false;$('download').removeAttribute('href');$('open-output').removeAttribute('href');}
async function loadModel(){
 if(detector)return detector;
 if(!modelPromise)modelPromise=(async()=>{message('Préparation du détecteur sur votre appareil…');const engine=new CenterFaceDetector();try{await engine.init();await engine.setOptions({minDetectionConfidence:Number($('sensitivity').value)/100});detector=engine;return detector;}catch(e){engine.close();throw e;}})().catch(e=>{modelPromise=null;throw e;});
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
 $('resolution-info').textContent=`${canvas.width} × ${canvas.height} pixels · aucun agrandissement de la source`;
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
  const warning=$('blur-warning');warning.hidden=false;warning.textContent='Le calcul du flou a échoué sur certaines zones. Un masque opaque les protège à la place. Vérifiez la vidéo avant de la partager.';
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
 $('facecount').textContent=`${seen} visage${seen>1?'s':''} détecté${seen>1?'s':''} · ${masks.length} zone${masks.length>1?'s':''} manuelle${masks.length>1?'s':''} · ${held} masque${held>1?'s':''} maintenu${held>1?'s':''}`;
 $('seek').value=snapshotTime;$('time').textContent=`${clock(snapshotTime)} / ${clock(sourceDuration)}`;
}
async function safeRender(){try{await render();return true;}catch(e){video.pause();message('La détection a échoué. Aucun export valide n’a été conservé. Rechargez la vidéo pour réessayer.',true);if(busy){aborted=true;conversion?.cancel().catch(()=>{});}return false;}}
async function playbackLoop(token){if(token!==loopToken||video.paused||video.ended)return;if(video.currentTime!==lastTime){lastTime=video.currentTime;if(!await safeRender())return;}if(token!==loopToken||video.paused||video.ended)return;if(video.requestVideoFrameCallback)video.requestVideoFrameCallback(()=>playbackLoop(token));else requestAnimationFrame(()=>playbackLoop(token));}
video.addEventListener('play',()=>{lastTime=-1;$('play').textContent='Pause';playbackLoop(++loopToken);});
video.addEventListener('pause',()=>{$('play').textContent='Lire';loopToken++;});
video.addEventListener('seeked',()=>{lastTime=-1;safeRender();});
video.addEventListener('ended',()=>safeRender());
video.addEventListener('loadedmetadata',()=>{if(Number.isFinite(video.duration))sourceDuration=video.duration;});
function once(target,event,timeout=15000){return new Promise((resolve,reject)=>{const timer=setTimeout(()=>finish(new Error('Délai dépassé')),timeout);const ok=()=>finish();const fail=()=>finish(new Error('Format vidéo non pris en charge'));function finish(error){clearTimeout(timer);target.removeEventListener(event,ok);target.removeEventListener('error',fail);error?reject(error):resolve();}target.addEventListener(event,ok,{once:true});target.addEventListener('error',fail,{once:true});});}
async function openFile(file){
 if(!file||busy)return;if(file.size>200*1024*1024){message('Cette version accepte des fichiers de 200 Mo maximum.',true);return;}
 $('blur-warning').hidden=true;
 video.pause();invalidate();drawing=false;canvas.classList.remove('drawing');$('addmask').textContent='Ajouter une zone à masquer';masks=[];maskHistory=[];plan=null;syncMaskList();tracker.reset();
 if(fileURL)URL.revokeObjectURL(fileURL);fileURL=URL.createObjectURL(file);sourceFile=file;fileName=file.name.replace(/\.[^.]+$/,'');$('filename').textContent=file.name;$('stage').hidden=true;$('dropzone').hidden=false;message('Ouverture de la vidéo…');$('export').disabled=true;
 try{const metadata=once(video,'loadedmetadata');video.src=fileURL;video.load();await metadata;if(!Number.isFinite(video.duration)||video.duration<=0||video.duration>180)throw new Error('Choisissez une vidéo de 3 minutes maximum.');if(video.readyState<2)await once(video,'loadeddata');$('seek').max=video.duration;resizeCanvas();await loadModel();$('dropzone').hidden=true;$('stage').hidden=false;await render();message('Vidéo prête. Relisez l’aperçu et ajoutez des zones si nécessaire.');controls();}
 catch(e){URL.revokeObjectURL(fileURL);fileURL=null;video.removeAttribute('src');video.load();$('stage').hidden=true;$('dropzone').hidden=false;message(e.message==='Choisissez une vidéo de 3 minutes maximum.'?e.message:'Impossible de préparer cette vidéo. Essayez un MP4 dans Chrome ou Edge récent.',true);controls();}
}
$('file').addEventListener('change',e=>{openFile(e.target.files[0]);e.target.value='';});$('replace').onclick=()=>$('file').click();
const dz=$('dropzone');['dragenter','dragover'].forEach(type=>dz.addEventListener(type,e=>{e.preventDefault();dz.classList.add('dragging');}));['dragleave','drop'].forEach(type=>dz.addEventListener(type,e=>{e.preventDefault();dz.classList.remove('dragging');}));dz.addEventListener('drop',e=>openFile(e.dataTransfer.files[0]));
$('play').onclick=async()=>{if(video.paused){try{await video.play();}catch{message('La lecture n’a pas démarré. Réessayez.',true);}}else video.pause();};
$('seek').oninput=()=>{video.pause();video.currentTime=Number($('seek').value);};
$('sensitivity').onchange=async()=>{video.pause();tracker.reset();plan=null;invalidate();$('sensitivity-value').textContent=Number($('sensitivity').value)<=35?'Élevée':'Modérée';if(detector){await detector.setOptions({minDetectionConfidence:Number($('sensitivity').value)/100});safeRender();}};
document.querySelectorAll('[name=mode]').forEach(el=>el.onchange=()=>{invalidate();$('blur-warning').hidden=true;safeRender();if(el.value==='blur'&&!supportsCanvasBlur)message('Le flou est calculé directement sur les pixels pour ce navigateur.');});
$('resolution').onchange=()=>{video.pause();invalidate();if(fileURL&&video.videoWidth){resizeCanvas();safeRender();}};
$('keep-audio').onchange=()=>invalidate();
$('addmask').onclick=()=>{video.pause();drawing=!drawing;canvas.classList.toggle('drawing',drawing);$('addmask').textContent=drawing?'Terminer l’ajout de zones':'Ajouter une zone à masquer';message(drawing?'Tracez une zone. Pour la déplacer ensuite, changez la position dans la vidéo puis retracez cette même zone.':'Relisez l’aperçu avant de créer la vidéo.');};
const point=e=>{const r=canvas.getBoundingClientRect();return{x:Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),y:Math.max(0,Math.min(1,(e.clientY-r.top)/r.height))};};
canvas.onpointerdown=e=>{if(!drawing||busy)return;start=point(e);canvas.setPointerCapture(e.pointerId);};
canvas.onpointermove=e=>{if(!start)return;const p=point(e);draft={x:Math.min(start.x,p.x),y:Math.min(start.y,p.y),w:Math.abs(p.x-start.x),h:Math.abs(p.y-start.y)};safeRender();};
canvas.onpointerup=()=>{if(draft&&draft.w>.01&&draft.h>.01){maskHistory.push(structuredClone(masks));let selected=$('mask-select').value;let mask=selected!==''?masks[Number(selected)]:null;if(!mask){mask={keys:[]};masks.push(mask);selected=String(masks.length-1);}putKey(mask,draft,video.currentTime);syncMaskList();$('mask-select').value=selected;invalidate();}start=null;draft=null;safeRender();controls();};canvas.onpointercancel=()=>{start=null;draft=null;safeRender();};
$('undo').onclick=()=>{masks=maskHistory.pop()||[];syncMaskList();invalidate();safeRender();controls();};
async function analyseFile(onProgress){
 const track=await exportInput.getPrimaryVideoTrack();
 if(!track||!await track.canDecode())throw new Error('Codec vidéo non pris en charge.');
 message('Étape 1 sur 2 · Préparation de la recherche des visages…');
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
 if(!window.VideoEncoder||!window.VideoDecoder){message('L’export nécessite Chrome ou Edge récent.',true);return;}
 prepareCompletionSound();
 const keepAudio=$('keep-audio').checked;
 video.pause();invalidate();drawing=false;start=null;draft=null;canvas.classList.remove('drawing');$('addmask').textContent='Ajouter une zone à masquer';busy=true;aborted=false;controls();$('progress').hidden=false;$('progress').value=0;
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
  if(!conversion)throw new Error('Ce navigateur ne peut pas encoder cette vidéo avec les options choisies. '+(keepAudio?'Décochez le son et réessayez, ou utilisez':'Essayez')+' Chrome ou Edge récent.');
  // The converter shifts videos that do not start at zero; the plan keeps the source times.
  startOffset=Math.max(0,await exportInput.getFirstTimestamp(conversion.utilizedTracks));
  const ready=Boolean(plan),share=ready?0:.8;
  if(!ready)plan=await analyseFile(p=>{$('progress').value=p*share;exportActivity.update(p);message(`Étape 1 sur 2 · Recherche des visages dans toute la vidéo : ${Math.round(p*100)} %`);});
  conversion.onProgress=p=>{$('progress').value=share+p*(1-share);exportActivity.update(p);message(`${ready?'Visages déjà repérés':'Étape 2 sur 2'} · Création de la vidéo masquée : ${Math.round(p*100)} %`);};
  exportActivity.beginProcessing();
  await conversion.execute();
  if(aborted)throw new Error('cancelled');
  const blob=new Blob([output.target.buffer],{type:mime});if(!blob.size)throw new Error('Le fichier créé est vide.');
  exportBlob=blob;outputURL=URL.createObjectURL(blob);$('open-output').href=outputURL;$('output').src=outputURL;$('download').href=outputURL;$('download').download=`${fileName}-masquee.${extension}`;
  $('result').hidden=false;message(`Vidéo créée ${keepAudio?'avec le son':'sans son'}, à la cadence d’origine. Vérifiez le résultat avant de télécharger. Si un visage manque, ajoutez une zone et recréez la vidéo : ce sera plus rapide, l’analyse est déjà faite.`);playCompletionSound();$('result').scrollIntoView({behavior:'smooth',block:'start'});
 }catch(e){
  if(conversion)await conversion.cancel().catch(()=>{});
  const decoding=/decoder|decode|decoding|codec/i.test(e.message||'');
  message(aborted?'Traitement interrompu. Vous pouvez recommencer.':decoding?'Le navigateur n’a pas pu décoder cette vidéo. Sur iPhone, gardez Safari au premier plan et réessayez. Si l’erreur revient, utilisez une copie MP4 encodée en H.264 ; le format HEVC/HDR de certaines vidéos peut ne pas être pris en charge.':`L’export a échoué. ${e.message}`,!aborted);
 }
 finally{await cleanupExport();}
};
$('cancel').onclick=()=>{aborted=true;exportActivity.finish();conversion?.cancel().catch(()=>{});};
$('reviewed').onchange=()=>{const enabled=$('reviewed').checked;$('download').classList.toggle('disabled',!enabled);$('download').setAttribute('aria-disabled',String(!enabled));};$('download').onclick=async e=>{
 if(!$('reviewed').checked){e.preventDefault();message('Cochez « J’ai vérifié la vidéo » pour activer le téléchargement.');return;}
 if(!exportBlob){e.preventDefault();message('Créez d’abord la vidéo masquée.',true);return;}
 if(window.showSaveFilePicker&&window.top===window){
  e.preventDefault();
  try{const ext=exportBlob.type==='video/mp4'?'.mp4':'.webm';const handle=await window.showSaveFilePicker({suggestedName:$('download').download,types:[{description:'Vidéo masquée',accept:{[exportBlob.type]:[ext]}}]});const writable=await handle.createWritable();await writable.write(exportBlob);await writable.close();message('Vidéo enregistrée sur votre appareil.');}
  catch(error){if(error.name==='AbortError')return;message('Le navigateur a bloqué l’enregistrement. Utilisez « Ouvrir la vidéo » puis le menu du lecteur pour l’enregistrer.',true);}
 }else message('Téléchargement demandé. S’il ne démarre pas, utilisez « Ouvrir la vidéo » puis le menu du lecteur pour l’enregistrer.');
};
window.addEventListener('beforeunload',()=>{if(fileURL)URL.revokeObjectURL(fileURL);if(outputURL)URL.revokeObjectURL(outputURL);detector?.close();});
if(!window.VideoEncoder||!window.VideoDecoder)message('Pour l’export vidéo, utilisez de préférence Chrome ou Edge récent.',true);
