import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {embeddedDatabase} from '../lib/db/client';
import {migrate} from '../lib/db/migrate';
import {seedCatalogue} from '../lib/db/seed';
import {listMyPlans,receiveStripeEvent,setPlanPrice,startCheckout} from '../lib/services/billing';
import {cancelDowngrade,pauseSubscription,planChangeOptions,resumeSubscription,scheduleDowngrade,upgradePlan} from '../lib/services/plan-changes';
import {hasExamAccess} from '../lib/services/practice';
import {FakeStripe} from './fake-stripe';
const DAY=86400,now=()=>Math.floor(Date.now()/1000);
async function setup(months:number) {
 const db=embeddedDatabase(new PGlite()),stripe=new FakeStripe();
 await migrate(db);await seedCatalogue(db);
 const user=async(role:string,mfa=false)=>{const authId=randomUUID();await db.query('INSERT INTO auth_users(id,name,email,email_verified,two_factor_enabled,created_at,updated_at) VALUES($1,$2,$3,true,$4,now(),now())',[authId,role,`${authId}@example.test`,mfa]);return (await db.query<{id:string}>('INSERT INTO app_users(auth_id,role) VALUES($1,$2) RETURNING id',[authId,role]))[0].id;};
 const admin=await user('super_admin',true),student=await user('student'),other=await user('student');
 const [exam]=await db.query<{id:string}>("SELECT id FROM exams WHERE slug='mrcog-part-1'");
 for(const [m,c] of [[3,6000],[6,9000],[12,14400]])await setPlanPrice(db,stripe,admin,{examId:exam.id,months:m,priceCents:c});
 const plan=async(m:number)=>(await db.query<{id:string}>('SELECT id FROM plans WHERE months=$1 AND active',[m]))[0].id;
 let event=0;const deliver=(type:string,id:string|null)=>receiveStripeEvent(db,stripe,{id:`evt_${++event}`,type,objectId:id});
 const url=await startCheckout(db,stripe,student,{planId:await plan(months),siteUrl:'https://rt.test',cancelPath:'/'});
 const paid=stripe.pay(url.split('/').pop()!,now(),now()+months*30*DAY);
 await deliver('customer.subscription.updated',paid.sub);
 const [mine]=await listMyPlans(db,student);
 return {db,stripe,admin,student,other,exam,plan,deliver,sub:paid.sub,subId:mine.id};
}
test('Upgrade is immediate with the unused time credited; only longer plans of the same exam are allowed',async()=>{
 const {db,stripe,student,other,plan,subId,sub}=await setup(3);
 try {
  const options=await planChangeOptions(db,student,subId);
  assert.deepEqual(options.upgrades.map(o=>o.months),[6,12]);assert.deepEqual(options.downgrades,[]);
  await assert.rejects(planChangeOptions(db,other,subId),/not found/);
  await assert.rejects(upgradePlan(db,stripe,other,subId,await plan(12)),/not found/);
  await assert.rejects(upgradePlan(db,stripe,student,subId,await plan(3)),/not available|longer/);
  await upgradePlan(db,stripe,student,subId,await plan(12));
  const [mine]=await listMyPlans(db,student);
  assert.equal(mine.months,12);assert.equal(stripe.subs.get(sub)!.priceId,(await db.query<{p:string}>('SELECT stripe_price_id AS p FROM plans WHERE months=12 AND active'))[0].p);
  assert.ok(stripe.lastCredit>5000,'the unused part of the 3-month plan is credited');
  assert.ok(mine.accessUntil&&Date.parse(mine.accessUntil)>Date.now()+300*DAY*1000);
  // A declined card leaves the plan as it was.
  const second=await setup(3);
  try{second.stripe.failUpgrade=true;await assert.rejects(upgradePlan(second.db,second.stripe,second.student,second.subId,await second.plan(6)),/could not charge/);assert.equal((await listMyPlans(second.db,second.student))[0].months,3);}finally{await second.db.close();}
 } finally {await db.close();}
});
test('Downgrade waits for the renewal, can be cancelled, and the old plan keeps full access until then',async()=>{
 const {db,stripe,student,exam,plan,subId,sub,deliver}=await setup(12);
 try {
  assert.deepEqual((await planChangeOptions(db,student,subId)).downgrades.map(o=>o.months),[3,6]);
  await assert.rejects(scheduleDowngrade(db,stripe,student,subId,await plan(12)),/not available|shorter/);
  await scheduleDowngrade(db,stripe,student,subId,await plan(3));
  let options=await planChangeOptions(db,student,subId);
  assert.equal(options.pending?.months,3);assert.equal((await listMyPlans(db,student))[0].months,12,'still on the 12-month plan');
  assert.equal(await hasExamAccess(db,student,exam.id),true);
  // A sync before renewal keeps the pending change.
  await deliver('customer.subscription.updated',sub);assert.equal((await planChangeOptions(db,student,subId)).pending?.months,3);
  // Renewal: Stripe applies the scheduled price and the pending marker clears.
  const invoice=stripe.renew(sub,now(),now()+90*DAY);await deliver('invoice.paid',invoice);
  assert.equal((await listMyPlans(db,student))[0].months,3);assert.equal((await planChangeOptions(db,student,subId)).pending,null);
  // Cancelling a scheduled change releases the schedule.
  await scheduleDowngrade(db,stripe,student,subId,await plan(3)).catch(()=>{});
  const again=await setup(12);
  try{await scheduleDowngrade(again.db,again.stripe,again.student,again.subId,await again.plan(6));await cancelDowngrade(again.db,again.stripe,again.student,again.subId);
   assert.equal((await planChangeOptions(again.db,again.student,again.subId)).pending,null);assert.equal(again.stripe.scheduled.size,0);await assert.rejects(cancelDowngrade(again.db,again.stripe,again.student,again.subId),/no plan change/);}finally{await again.db.close();}
 } finally {await db.close();}
});
test('Pause keeps the paid time, stops access after it, bills when resumed, and is limited to once a year',async()=>{
 const {db,stripe,student,exam,subId,sub}=await setup(3);
 try {
  assert.equal((await planChangeOptions(db,student,subId)).canPause,true);
  await assert.rejects(pauseSubscription(db,stripe,student,subId,3),/1 to 2 months/);
  await pauseSubscription(db,stripe,student,subId,2);
  const paused=(await planChangeOptions(db,student,subId));
  assert.ok(paused.paused);assert.equal(paused.canPause,false);assert.equal(paused.upgrades.length,0);
  const [mine]=await listMyPlans(db,student);
  // Access runs to the end of the period already paid, not to the end of the pause.
  assert.ok(mine.accessUntil&&Math.abs(Date.parse(mine.accessUntil)-Date.parse(paused.paused!.accessUntil))<2000);
  assert.ok(Date.parse(paused.paused!.until)>Date.parse(paused.paused!.accessUntil)+50*DAY*1000);
  await assert.rejects(pauseSubscription(db,stripe,student,subId,1),/already paused/);
  await assert.rejects(upgradePlan(db,stripe,student,subId,(await db.query<{id:string}>('SELECT id FROM plans WHERE months=12 AND active'))[0].id),/Resume/);
  // Resuming bills the renewal now and access returns for the new period.
  await resumeSubscription(db,stripe,student,subId);
  const [after]=await listMyPlans(db,student);assert.equal(after.status,'active');assert.ok(after.accessUntil&&Date.parse(after.accessUntil)>Date.now()+80*DAY*1000);
  assert.equal(await hasExamAccess(db,student,exam.id),true);
  assert.equal((await planChangeOptions(db,student,subId)).canPause,false,'once a year');
  await assert.rejects(resumeSubscription(db,stripe,student,subId),/not paused/);
  assert.ok(stripe.subs.get(sub)!.trialEnd===null);
 } finally {await db.close();}
});
