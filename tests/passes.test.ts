import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {embeddedDatabase} from '../lib/db/client';
import {migrate} from '../lib/db/migrate';
import {seedCatalogue} from '../lib/db/seed';
import {checkoutStatus,listMyPasses,receiveStripeEvent,setPlanPrice,startCheckout} from '../lib/services/billing';
import {hasExamAccess} from '../lib/services/practice';
import {getExamPage} from '../lib/services/site';
import {FakeStripe} from './fake-stripe';
const DAY=86400000;
test('One-time passes: priced separately, bought once, grant access for their length, never renew, and end on refund',async()=>{
 const db=embeddedDatabase(new PGlite()),stripe=new FakeStripe();
 try {
  await migrate(db);await seedCatalogue(db);
  const user=async(role:string,mfa=false)=>{const authId=randomUUID();await db.query('INSERT INTO auth_users(id,name,email,email_verified,two_factor_enabled,created_at,updated_at) VALUES($1,$2,$3,true,$4,now(),now())',[authId,role,`${authId}@example.test`,mfa]);return (await db.query<{id:string}>('INSERT INTO app_users(auth_id,role) VALUES($1,$2) RETURNING id',[authId,role]))[0].id;};
  const admin=await user('super_admin',true),manager=await user('content_manager'),student=await user('student');
  const [exam]=await db.query<{id:string}>("SELECT id FROM exams WHERE slug='mrcog-part-1'");
  let event=0;const deliver=(type:string,id:string)=>receiveStripeEvent(db,stripe,{id:`evt_${++event}`,type,objectId:id});
  // A pass and a subscription may both exist for the same length; only a Super Admin sets them.
  await assert.rejects(setPlanPrice(db,stripe,manager,{examId:exam.id,months:3,priceCents:7000,kind:'pass'}),/Super Admin/);
  await setPlanPrice(db,stripe,admin,{examId:exam.id,months:3,priceCents:6000});
  await setPlanPrice(db,stripe,admin,{examId:exam.id,months:3,priceCents:7000,kind:'pass'});
  assert.equal(stripe.prices.size,2);assert.equal([...stripe.prices.values()].filter(p=>p.oneTime).length,1);
  const page=(await getExamPage(db,'mrcog','part-1-recalls'))!;
  assert.deepEqual(page.plans.map(p=>p.priceCents),[6000]);assert.deepEqual(page.passes.map(p=>p.priceCents),[7000]);
  const pass=(await db.query<{id:string}>("SELECT id FROM plans WHERE kind='pass' AND active"))[0].id;
  // Checkout uses payment mode and says plainly that it does not renew.
  const url=await startCheckout(db,stripe,student,{planId:pass,siteUrl:'https://rt.test',cancelPath:'/'});const sessionId=url.split('/').pop()!;
  const session=stripe.sessions.get(sessionId)!;assert.equal(session.mode,'payment');assert.match(session.submitMessage,/does not renew/);
  assert.equal(await hasExamAccess(db,student,exam.id),false);assert.equal(await checkoutStatus(db,stripe,student,sessionId),'pending');
  const paid=stripe.payPass(sessionId);
  assert.equal(await deliver('checkout.session.completed',sessionId),'processed');
  assert.equal(await hasExamAccess(db,student,exam.id),true);assert.equal(await checkoutStatus(db,stripe,student,sessionId),'active');
  assert.equal(await receiveStripeEvent(db,stripe,{id:'evt_repeat',type:'checkout.session.completed',objectId:sessionId}),'processed');// a second event for the same session adds nothing
  assert.equal((await db.query('SELECT 1 FROM pass_purchases')).length,1);assert.equal((await db.query("SELECT 1 FROM entitlements WHERE source='subscription'")).length,1);
  assert.equal((await db.query('SELECT 1 FROM subscriptions')).length,0);
  const [mine]=await listMyPasses(db,student);assert.equal(mine.months,3);assert.equal(mine.amountCents,7000);
  const days=(Date.parse(mine.accessUntil!)-Date.now())/DAY;assert.ok(days>85&&days<95,`about three months, got ${days}`);
  assert.equal((await db.query<{n:number}>("SELECT count(*)::int AS n FROM billing_payments WHERE stripe_charge_id=$1 AND amount_cents=7000",[paid.charge]))[0].n,1);
  // Buying another pass is allowed and adds to the time rather than overlapping it.
  const again=await startCheckout(db,stripe,student,{planId:pass,siteUrl:'https://rt.test',cancelPath:'/'});assert.notEqual(again,url);
  stripe.payPass(again.split('/').pop()!);await deliver('checkout.session.completed',again.split('/').pop()!);
  const second=(await listMyPasses(db,student)).map(p=>Date.parse(p.accessUntil!)).sort((a,b)=>b-a)[0];assert.ok((second-Date.now())/DAY>170);
  // A full refund of the first charge removes that pass's access.
  stripe.charges.get(paid.charge)!.refunded=7000;
  assert.equal(await deliver('charge.refunded',paid.charge),'processed');
  const passes=await listMyPasses(db,student);assert.equal(passes.filter(p=>p.refunded).length,1);
  assert.equal(await hasExamAccess(db,student,exam.id),true,'the second pass still gives access');
  // An unknown plan id is refused.
  await assert.rejects(startCheckout(db,stripe,student,{planId:randomUUID(),siteUrl:'https://rt.test',cancelPath:'/'}),/not available/);
 } finally {await db.close();}
});
