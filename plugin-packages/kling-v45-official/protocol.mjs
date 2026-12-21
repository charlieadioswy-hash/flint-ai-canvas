// https://klingai.com/document-api/api/video/4-5-preview/text-to-video
export function klingV45Spec({ref, omit, coalesce, addNumbers, multiply, map, filter, eq, ne, gt, gte, lte, and, len, trim, conditional, first, sorted}) {
  const id = 'kling-v45-official', model = 'kling-4.5-preview';
  const ratios = ['16:9','9:16','21:9','4:3','3:4','1:1','adaptive'];
  const resolutions = ['480p','1080p'];
  const req = key => ref('request.' + key);
  const oneOf = (value, values) => ({$in:[value,values]});
  const or = (...values) => ({$or:values});
  const check = (assert,message)=>({assert,message:'可灵 4.5 · '+message});
  const text = 'text_to_video', frame = 'image_to_video';
  const images = sorted(req('images')), role = ref('media.role');
  const imageParts = map(images,'media',{
    type: conditional(oneOf(role,['','reference','reference_image']),conditional(eq(ref('mediaIndex'),0),'first_frame','last_frame'),role),
    url:ref('media.url'), id:{$concat:['Image',addNumbers(ref('mediaIndex'),1)]},
  });
  const parts=ref('bindings.frames');
  const framesOf = type=>filter(parts,'part',eq(ref('part.type'),type));
  const starts=framesOf('first_frame'), ends=framesOf('last_frame');
  const img=gt(len(images),0), op=req('operation');
  const prompt=req('prompt'), duration=req('output.duration'), resolution=req('output.resolution'), ratio=req('output.aspectRatio');
  const nonAscii={$countMatches:[prompt,'[^\\x00-\\x7f]']};
  const w=ref('media.metadata.width'),h=ref('media.metadata.height'),bytes=ref('media.metadata.bytes');
  const validImage=and({$publicHttpsUrl:ref('media.url')},oneOf(ref('media.mimeType'),['image/jpeg','image/png']),gte(w,300),gte(h,300),lte(multiply(2,w),multiply(5,h)),lte(multiply(2,h),multiply(5,w)),gt(bytes,0),lte(bytes,30000000));
  const validations=[
    check(eq(req('model'),model),'仅支持 kling-4.5-preview。'),
    check(and(gt(len(trim(prompt)),0),lte(addNumbers(multiply(11,len(prompt)),multiply(15,nonAscii)),572000)),'提示词必填，英文最多 52000 字符，非英文最多 22000 字符，混合输入按比例折算。'),
    check(or(eq(op,null),eq(op,''),eq(op,conditional(img,frame,text))),'请核对文生视频或图生视频与素材是否匹配。'),
    check(and(eq(len(req('videos')),0),eq(len(req('audios')),0),eq(len(req('inputs')),len(images))),'只支持文本及首尾帧图片。'),
    check(or(eq(req('output.count'),null),eq(req('output.count'),1)),'每次只生成一个视频。'),
    check(or(eq(duration,null),and(gte(duration,3),lte(duration,45))),'时长须为 3–45 秒。'),
    check(or(eq(resolution,null),oneOf(resolution,resolutions)),'只支持 480p 或 1080p。'),
    check(or(img,eq(ratio,null),eq(ratio,''),oneOf(ratio,ratios)),'不支持此画面比例。'),
    check(or(eq(len(images),0),and(eq(len(starts),1),lte(len(ends),1),eq(addNumbers(len(starts),len(ends)),len(images)))),'需要一张首帧，可选一张尾帧。'),
    check(eq(len(filter(images,'media',validImage)),len(images)),'请使用 HTTPS 的 JPG/PNG 图片，最大 30 MB，短边至少 300px，宽高比 2:5 至 5:2。'),
  ];
  const task=conditional(ref('taskId'),first(filter(ref('response.data'),'entry',eq(ref('entry.id'),ref('taskId')))),ref('response.data'));
  const onTask=value=>first(map([coalesce(task,{missing:true})],'task',value));
  const url=conditional(req('output.watermark'),ref('output.watermark_url'),ref('output.url'));
  const outputs=filter(ref('task.outputs'),'output',and(eq(ref('output.type'),'video'),{$publicHttpsUrl:url}));
  const status=ref('task.status'),tid=ref('task.id');
  const valid=and(eq(ref('response.code'),0),eq(tid,{$toString:tid}),gt(len(trim(tid)),0),oneOf(status,['submitted','processing','succeeded','failed']),or(ne(status,'succeeded'),gt(len(outputs),0)));
  return {
    id,providerId:id,name:'Kling 4.5 Preview 官方视频',vendor:'FLINTWALK',capability:'video',version:'1.0.1',baseUrl:'',
    requiresPublicMediaUrls:true,detachedPolling:true,auth:{type:'bearer',field:'apiKey'},requestBindings:[{name:'operation',value:conditional(img,frame,text)},{name:'frames',value:imageParts}],validations,
    videoModes:{[model]:{[text]:{maxImages:0,inputRoles:[],ratios},[frame]:{maxImages:2,inputRoles:['first_frame','last_frame'],ratios:[]}}},
    videoOutputs:{[model]:{resolutions,minSeconds:3,maxSeconds:45,generateAudio:false}},
    params:[['model','string',true,'URL path',model],['prompt','string',true,'prompt / contents[].text','导演模式。'],['images','media[]',false,'contents','首帧、可选尾帧。'],['duration','integer',false,'settings.duration','3–45 秒。'],['resolution','string',false,'settings.resolution','480p / 1080p。'],['aspectRatio','string',false,'settings.aspect_ratio','仅文生。'],['watermark','boolean',false,'options.watermark_info.enabled','水印。']],
    create:{method:'POST',path:'/text-to-video/'+model,originPath:true,contentType:'application/json',pathTemplate:conditional(img,'/image-to-video/'+model,'/text-to-video/'+model),body:{
      prompt:conditional({$not:img},prompt),contents:conditional(img,{$concatArrays:[[{type:'prompt',text:prompt}],starts,ends]}),
      settings:omit({duration:coalesce(duration,5),resolution:coalesce(resolution,'480p'),aspect_ratio:conditional({$not:img},ratio),prompt_mode:'director'}),options:{watermark_info:{enabled:coalesce(req('output.watermark'),false)}}}},
    poll:{method:'GET',path:'/tasks',originPath:true,query:{task_ids:ref('taskId')}},
    response:{taskId:onTask(tid),status:onTask(conditional(valid,conditional(eq(status,'submitted'),'pending',status),'failed')),message:onTask(coalesce(ref('task.message'),ref('response.message'),'可灵 4.5 任务异常')),videos:onTask(conditional(and(valid,eq(status,'succeeded')),map(outputs,'output',{url,id:ref('output.id')}))),usage:onTask(ref('task.usage')),errorPaths:['code'],resultEphemeral:true},
    readmeIntro:'中国区使用 https://api-beijing.klingai.com 和新版 API Key。仅文生与首尾帧图生，不启用全能参考或样片转正。',notes:'https://klingai.com/document-api/api/video/4-5-preview/text-to-video · 通过 data.id 查询 /tasks，输出视频 ID 与任务 ID 不可混用。',
  };
}
