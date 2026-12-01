import type {Database} from '../db/client';
import type {StripeGateway} from '../integrations/stripe';
import {requireId} from './studio';
import {syncSubscription} from './billing';
// PRD 5.2 and 7.2: upgrade now with the unused time credited, downgrade at the next renewal, and pause for up to two months.
export const MAX_PAUSE_MONTHS=2,PAUSE_COOLDOWN_DAYS=365;
export type PlanOption={planId:string;months:number;priceCents:number};
export type PlanChanges={upgrades:PlanOption[];downgrades:PlanOption[];pending:{months:number;priceCents:number}|null;paused:{until:string;accessUntil:string}|null;canPause:boolean;pauseReason:string|null};
type Row={bundle_id:string|null;id:string;exam_id:string;stripe_subscription_id:string;status:string;access_hold:string|null;cancel_at_period_end:boolean;plan_id:string;months:number;pending_plan_id:string|null;schedule_id:string|null;paused_until:string|null;paused_access_until:string|null;last_paused_at:string|null;period_end:string|null};
function gatewayOrThrow(gateway:StripeGateway|null):StripeGateway {if(!gateway)throw new Error('Billing is not available right now.');return gateway;}
async function own(db:Database,userId:string,subscriptionId:string):Promise<Row> {
 requireId(subscriptionId);
 const [row]=await db.query<Row>(`SELECT p.bundle_id,s.id,s.exam_id,s.stripe_subscription_id,s.status,s.access_hold,s.cancel_at_period_end,s.plan_id,p.months,s.pending_plan_id,s.schedule_id,s.paused_until::text,s.paused_access_until::text,s.last_paused_at::text,s.current_period_end::text AS period_end
  FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.id=$1 AND s.user_id=$2`,[subscriptionId,userId]);
 if(!row)throw new Error('Plan not found.');
 return row;
}
const live=(r:Row)=>!r.access_hold&&['active','trialing'].includes(r.status);
const isPaused=(r:Row)=>Boolean(r.paused_until&&new Date(r.paused_until).getTime()>Date.now());
async function audit(db:Database,userId:string,entityId:string,action:string,after:unknown) {
 await db.query('INSERT INTO audit_log(actor_id,entity_id,action,after_json) VALUES($1,$2,$3,$4::jsonb)',[userId,entityId,action,JSON.stringify(after)]);
}
export async function planChangeOptions(db:Database,userId:string,subscriptionId:string):Promise<PlanChanges> {
 const sub=await own(db,userId,subscriptionId);
 const plans=await db.query<{id:string;months:number;price_cents:number}>('SELECT id,months,price_cents FROM plans WHERE exam_id=$1 AND kind=\'subscription\' AND bundle_id IS NOT DISTINCT FROM $3 AND active AND stripe_price_id IS NOT NULL AND id<>$2 ORDER BY months',[sub.exam_id,sub.plan_id,sub.bundle_id]);
 const option=(p:{id:string;months:number;price_cents:number}):PlanOption=>({planId:p.id,months:p.months,priceCents:p.price_cents});
 const paused=isPaused(sub);
 const [pending]=sub.pending_plan_id?await db.query<{months:number;price_cents:number}>('SELECT months,price_cents FROM plans WHERE id=$1',[sub.pending_plan_id]):[];
 let pauseReason:string|null=null;
 if(!live(sub)||paused)pauseReason=paused?'This plan is already paused.':'Only an active plan can be paused.';
 else if(sub.last_paused_at&&Date.now()-new Date(sub.last_paused_at).getTime()<PAUSE_COOLDOWN_DAYS*86400000)pauseReason='A plan can be paused once a year.';
 return {upgrades:live(sub)&&!paused?plans.filter(p=>p.months>sub.months).map(option):[],downgrades:live(sub)&&!paused?plans.filter(p=>p.months<sub.months).map(option):[],
  pending:pending?{months:pending.months,priceCents:pending.price_cents}:null,paused:paused?{until:sub.paused_until!,accessUntil:sub.paused_access_until!}:null,canPause:pauseReason===null,pauseReason};
}
async function targetPlan(db:Database,sub:Row,planId:string) {
 requireId(planId);
 const [plan]=await db.query<{id:string;months:number;stripe_price_id:string}>('SELECT id,months,stripe_price_id FROM plans WHERE id=$1 AND exam_id=$2 AND kind=\'subscription\' AND bundle_id IS NOT DISTINCT FROM $3 AND active AND stripe_price_id IS NOT NULL',[planId,sub.exam_id,sub.bundle_id]);
 if(!plan)throw new Error('That plan is not available.');
 return plan;
}
function mustBeChangeable(sub:Row) {
 if(!live(sub))throw new Error('Only an active plan can be changed.');
 if(isPaused(sub))throw new Error('Resume your plan before changing it.');
}
// Immediate: Stripe restarts the cycle on the longer plan and credits the unused time. Access follows the webhook and a direct sync.
export async function upgradePlan(db:Database,gateway:StripeGateway|null,userId:string,subscriptionId:string,planId:string) {
 const stripe=gatewayOrThrow(gateway),sub=await own(db,userId,subscriptionId);mustBeChangeable(sub);
 const plan=await targetPlan(db,sub,planId);
 if(plan.months<=sub.months)throw new Error('Choose a longer plan to upgrade. A shorter plan starts at your next renewal.');
 if(sub.schedule_id)await stripe.releaseSchedule(sub.schedule_id);
 try{await stripe.changePlan(sub.stripe_subscription_id,plan.stripe_price_id);}
 catch{throw new Error('We could not charge your card for the upgrade. Update your card under Manage billing and try again.');}
 await db.query('UPDATE subscriptions SET pending_plan_id=NULL,schedule_id=NULL WHERE id=$1',[sub.id]);
 await syncSubscription(db,stripe,sub.stripe_subscription_id);
 await audit(db,userId,sub.id,'subscription.upgraded',{fromPlan:sub.plan_id,toPlan:plan.id});
}
// At the next renewal: nothing changes until the current period ends, then the shorter plan starts.
export async function scheduleDowngrade(db:Database,gateway:StripeGateway|null,userId:string,subscriptionId:string,planId:string) {
 const stripe=gatewayOrThrow(gateway),sub=await own(db,userId,subscriptionId);mustBeChangeable(sub);
 const plan=await targetPlan(db,sub,planId);
 if(plan.months>=sub.months)throw new Error('Choose a shorter plan to downgrade.');
 if(sub.cancel_at_period_end)throw new Error('Turn auto-renew back on before choosing a different plan for the next period.');
 const scheduleId=await stripe.scheduleChange(sub.stripe_subscription_id,plan.stripe_price_id);
 await db.query('UPDATE subscriptions SET pending_plan_id=$2,schedule_id=$3 WHERE id=$1',[sub.id,plan.id,scheduleId]);
 await audit(db,userId,sub.id,'subscription.downgrade_scheduled',{fromPlan:sub.plan_id,toPlan:plan.id});
}
export async function cancelDowngrade(db:Database,gateway:StripeGateway|null,userId:string,subscriptionId:string) {
 const stripe=gatewayOrThrow(gateway),sub=await own(db,userId,subscriptionId);
 if(!sub.pending_plan_id)throw new Error('There is no plan change scheduled.');
 if(sub.schedule_id)await stripe.releaseSchedule(sub.schedule_id);
 await db.query('UPDATE subscriptions SET pending_plan_id=NULL,schedule_id=NULL WHERE id=$1',[sub.id]);
 await syncSubscription(db,stripe,sub.stripe_subscription_id);
 await audit(db,userId,sub.id,'subscription.downgrade_cancelled',{plan:sub.pending_plan_id});
}
// Pause: access stays to the end of the period already paid, then stops. The next charge moves out by the pause length and bills when it ends.
export async function pauseSubscription(db:Database,gateway:StripeGateway|null,userId:string,subscriptionId:string,months:number) {
 const stripe=gatewayOrThrow(gateway),sub=await own(db,userId,subscriptionId);
 if(!Number.isInteger(months)||months<1||months>MAX_PAUSE_MONTHS)throw new Error(`You can pause for 1 to ${MAX_PAUSE_MONTHS} months.`);
 const options=await planChangeOptions(db,userId,subscriptionId);
 if(!options.canPause)throw new Error(options.pauseReason??'This plan cannot be paused.');
 if(sub.cancel_at_period_end)throw new Error('Turn auto-renew back on before pausing. A plan that is ending cannot be paused.');
 if(sub.schedule_id)throw new Error('Cancel the scheduled plan change before pausing.');
 const current=await stripe.retrieveSubscription(sub.stripe_subscription_id);
 const resumesAt=new Date(current.currentPeriodEnd*1000);resumesAt.setUTCMonth(resumesAt.getUTCMonth()+months);
 // The pause is recorded first so the webhook triggered by the change is already read as a pause.
 await db.query('UPDATE subscriptions SET paused_until=$2,paused_access_until=$3,last_paused_at=now() WHERE id=$1',[sub.id,resumesAt.toISOString(),new Date(current.currentPeriodEnd*1000).toISOString()]);
 try{await stripe.setTrialEnd(sub.stripe_subscription_id,Math.floor(resumesAt.getTime()/1000));}
 catch(error){await db.query('UPDATE subscriptions SET paused_until=NULL,paused_access_until=NULL,last_paused_at=$2 WHERE id=$1',[sub.id,sub.last_paused_at]);throw error;}
 await syncSubscription(db,stripe,sub.stripe_subscription_id);
 await audit(db,userId,sub.id,'subscription.paused',{months,resumesAt:resumesAt.toISOString()});
}
// Resuming early bills the renewal now and restarts the period.
export async function resumeSubscription(db:Database,gateway:StripeGateway|null,userId:string,subscriptionId:string) {
 const stripe=gatewayOrThrow(gateway),sub=await own(db,userId,subscriptionId);
 if(!isPaused(sub))throw new Error('This plan is not paused.');
 try{await stripe.setTrialEnd(sub.stripe_subscription_id,'now');}
 catch{throw new Error('We could not resume your plan. Check your card under Manage billing and try again.');}
 await db.query('UPDATE subscriptions SET paused_until=NULL,paused_access_until=NULL WHERE id=$1',[sub.id]);
 await syncSubscription(db,stripe,sub.stripe_subscription_id);
 await audit(db,userId,sub.id,'subscription.resumed',{});
}
