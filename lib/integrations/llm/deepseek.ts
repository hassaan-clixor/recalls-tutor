import type {RecallModel} from './claude-cli';
import {ModelUnavailableError,readProviderJson,retryAfterSeconds} from './fallback';

// DeepSeek's API is OpenAI-compatible but supports JSON mode (json_object), not strict json_schema. The schema is
// given in the system prompt and every draft is still validated in code before it is saved.
export function deepseekRecallModel(model:string,apiKey:string,fetcher:typeof fetch=fetch):RecallModel {
 return {name:`deepseek:${model}`,async complete(request) {
  let response:Response;const signal=AbortSignal.timeout(request.timeoutMs??120000);
  const system=`${request.system}\n\nRespond with a single JSON object only, matching this JSON Schema:\n${JSON.stringify(request.schema)}`;
  try {response=await fetcher('https://api.deepseek.com/chat/completions',{
   method:'POST',headers:{Authorization:`Bearer ${apiKey}`,'Content-Type':'application/json'},
   body:JSON.stringify({model,max_tokens:8192,messages:[{role:'system',content:system},{role:'user',content:request.prompt}],response_format:{type:'json_object'}}),
   signal,
  });} catch {throw new ModelUnavailableError('DeepSeek is temporarily unavailable.');}
  if(response.status===429||response.status===402||response.status>=500)throw new ModelUnavailableError('DeepSeek is temporarily unavailable.',retryAfterSeconds(response.headers.get('retry-after')));
  if(response.status===401)throw new Error('The DeepSeek API key is not valid. Ask your administrator to check DEEPSEEK_API_KEY.');
  if(!response.ok)throw new Error('The DeepSeek request was rejected. Check the model name and API configuration.');
  const body=await readProviderJson(response,'DeepSeek',signal) as {model?:string;choices?:{finish_reason?:string;message?:{content?:string}}[]};
  const choice=body.choices?.[0];
  if(choice?.finish_reason!=='stop')throw new Error('The AI response was incomplete.');
  let output:unknown;try{output=JSON.parse(choice.message?.content??'');}catch{throw new Error('The AI model returned invalid structured output.');}
  return {output,model:`deepseek:${body.model||model}`,costUsd:null};
 }};
}
