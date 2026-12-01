'use client';
import {useState,useTransition} from 'react';
import {useRouter} from 'next/navigation';
import {downgradeMyPlan,keepMyPlan,pauseMyPlan,resumeMyPlan,toggleAutoRenew,upgradeMyPlan} from '@/app/billing/actions';
// BILL-3: auto-renew is on by default and can be switched off at any time; access lasts to the period end.
export function AutoRenewToggle({subscriptionId,autoRenew,disabled}:{subscriptionId:string;autoRenew:boolean;disabled:boolean}) {
 const router=useRouter();const[busy,start]=useTransition();const[error,setError]=useState('');
 return <div className="plan-renew"><label><input type="checkbox" checked={autoRenew} disabled={disabled||busy} onChange={e=>{const next=e.target.checked;start(async()=>{const r=await toggleAutoRenew(subscriptionId,next);setError(r.error??'');router.refresh();});}}/>Auto-renew {busy?'(saving…)':autoRenew?'on':'off'}</label>{error&&<p className="practice-feedback practice-error" role="alert">{error}</p>}</div>;
}
// Upgrade now (unused time credited), downgrade at renewal, pause up to two months.
type Option={planId:string;months:number;priceCents:number};
const usd=(cents:number)=>`$${(cents/100).toFixed(cents%100?2:0)}`;
const label=(o:Option)=>`${o.months===1?'1 month':`${o.months} months`} · ${usd(o.priceCents)}`;
export function PlanChanges({subscriptionId,upgrades,downgrades,pending,paused,canPause,pauseReason,maxPause}:{subscriptionId:string;upgrades:Option[];downgrades:Option[];pending:{months:number}|null;paused:boolean;canPause:boolean;pauseReason:string|null;maxPause:number}) {
 const router=useRouter();const[busy,start]=useTransition();const[error,setError]=useState(''),[note,setNote]=useState('');
 const run=(task:()=>Promise<{error?:string}>,done:string)=>start(async()=>{const r=await task();setError(r.error??'');setNote(r.error?'':done);router.refresh();});
 return <div className="plan-changes">
  {paused&&<p><button type="button" className="practice-button" disabled={busy} onClick={()=>run(()=>resumeMyPlan(subscriptionId),'Plan resumed.')}>Resume now and pay for the next period</button></p>}
  {pending&&<p>Switching to {pending.months} months at your next renewal. <button type="button" className="practice-link" disabled={busy} onClick={()=>run(()=>keepMyPlan(subscriptionId),'Plan change cancelled.')}>Keep my current plan</button></p>}
  {upgrades.length>0&&<div><strong>Upgrade now</strong><span> The unused time on your current plan is credited.</span><ul>{upgrades.map(o=><li key={o.planId}><button type="button" className="practice-button" disabled={busy} onClick={()=>{if(confirm(`Upgrade to ${label(o)}? Your card is charged now, less the credit for unused time.`))run(()=>upgradeMyPlan(subscriptionId,o.planId),'Upgraded.');}}>{label(o)}</button></li>)}</ul></div>}
  {downgrades.length>0&&!pending&&<div><strong>Switch to a shorter plan</strong><span> Takes effect at your next renewal.</span><ul>{downgrades.map(o=><li key={o.planId}><button type="button" className="practice-button" disabled={busy} onClick={()=>run(()=>downgradeMyPlan(subscriptionId,o.planId),'Scheduled for your next renewal.')}>{label(o)}</button></li>)}</ul></div>}
  {canPause&&<div><strong>Pause</strong><span> Exam delayed? Keep the time you have paid for, then pause for up to {maxPause} months. You are billed when the pause ends.</span><ul>{Array.from({length:maxPause},(_,i)=>i+1).map(m=><li key={m}><button type="button" className="practice-button" disabled={busy} onClick={()=>{if(confirm(`Pause for ${m} month${m>1?'s':''}? Access stops when your current period ends and returns when you resume.`))run(()=>pauseMyPlan(subscriptionId,m),'Paused.');}}>Pause {m} month{m>1?'s':''}</button></li>)}</ul></div>}
  {!canPause&&pauseReason&&!paused&&<p className="app-sub">{pauseReason}</p>}
  {error&&<p className="practice-feedback practice-error" role="alert">{error}</p>}{note&&<p className="practice-feedback" role="status">{note}</p>}
 </div>;
}
