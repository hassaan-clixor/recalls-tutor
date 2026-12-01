import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {embeddedDatabase} from '../lib/db/client';
import {migrate} from '../lib/db/migrate';
import {seedCatalogue} from '../lib/db/seed';
import {listMyPlans,receiveStripeEvent,setPlanPrice,startCheckout} from '../lib/services/billing';
import {createBundle,listBundleOffers} from '../lib/services/bundles';
import {hasExamAccess} from '../lib/services/practice';
import {getExamPage} from '../lib/services/site';
import {FakeStripe} from './fake-stripe';
const DAY=86400,now=()=>Math.floor(Date.now()/1000);
test('Bundles: one subscription grants every exam in it, shows once, and ends together',async()=>{
 const db=embeddedDatabase(new PGlite()),stripe=new FakeStripe();
 try {
  await migrate(db);await seedCatalogue(db);
  const user=async(role:string,mfa=false)=>{const authId=randomUUID();await db.query('INSERT INTO auth_users(id,name,email,email_verified,two_factor_enabled,created_at,updated_at) VALUES($1,$2,$3,true,$4,now(),now())',[authId,role,`${authId}@example.test`,mfa]);return (await db.query<{id:string}>('INSERT INTO app_users(auth_id,role) VALUES($1,$2) RETURNING id',[authId,role]))[0].id;};
  const admin=await user('super_admin',true),manager=await user('content_manager'),student=await user('student');
  const exams=await db.query<{id:string;slug:string}>("SELECT id,slug FROM exams WHERE slug IN ('mrcog-part-1','mrcog-part-2') ORDER BY slug");
  const [p1,p2]=exams;
  await assert.rejects(createBundle(db,manager,{name:'MRCOG both parts',examIds:[p1.id,p2.id]}),/Super Admin/);
  await assert.rejects(createBundle(db,admin,{name:'MRCOG both parts',examIds:[p1.id]}),/2 to 4/);
  const bundle=await createBundle(db,admin,{name:'MRCOG both parts',examIds:[p1.id,p2.id]});
  await assert.rejects(createBundle(db,admin,{name:'MRCOG both parts',examIds:[p1.id,p2.id]}),/already exists/);
  // The bundle price and the exam's own price of the same length coexist.
  await setPlanPrice(db,stripe,admin,{examId:p1.id,months:6,priceCents:9000});
  await setPlanPrice(db,stripe,admin,{examId:p1.id,months:6,priceCents:15000,bundleId:bundle});
  assert.equal(stripe.products.size,2,'one Stripe product for the exam and one for the bundle');
  assert.deepEqual((await getExamPage(db,'mrcog','part-1-recalls'))!.plans.map(p=>p.priceCents),[9000],'the exam page lists only its own plans');
  const offers=await listBundleOffers(db);assert.equal(offers.length,1);assert.deepEqual(offers[0].exams.map(e=>e.id),[p1.id,p2.id]);assert.equal(offers[0].plans[0].priceCents,15000);
  assert.equal((await listBundleOffers(db,p2.id)).length,1);
  const plan=(await db.query<{id:string}>('SELECT id FROM plans WHERE bundle_id=$1 AND active',[bundle]))[0].id;
  let event=0;const deliver=(type:string,id:string)=>receiveStripeEvent(db,stripe,{id:`evt_${++event}`,type,objectId:id});
  const url=await startCheckout(db,stripe,student,{planId:plan,siteUrl:'https://rt.test',cancelPath:'/'});const sessionId=url.split('/').pop()!;
  assert.equal(await hasExamAccess(db,student,p1.id),false);assert.equal(await hasExamAccess(db,student,p2.id),false);
  const paid=stripe.pay(sessionId,now(),now()+182*DAY);
  assert.equal(await deliver('checkout.session.completed',sessionId),'processed');
  assert.equal(await hasExamAccess(db,student,p1.id),true);assert.equal(await hasExamAccess(db,student,p2.id),true,'the second exam comes with the bundle');
  assert.equal((await db.query('SELECT 1 FROM subscriptions')).length,1);assert.equal((await db.query("SELECT 1 FROM entitlements WHERE source='subscription'")).length,2);
  assert.equal((await listMyPlans(db,student))[0].examName,'MRCOG both parts');
  // Neither exam's own plan can be bought on top of the bundle.
  const single=(await db.query<{id:string}>('SELECT id FROM plans WHERE bundle_id IS NULL AND exam_id=$1 AND active',[p1.id]))[0].id;
  await assert.rejects(startCheckout(db,stripe,student,{planId:single,siteUrl:'https://rt.test',cancelPath:'/'}),/already have a plan/);
  await setPlanPrice(db,stripe,admin,{examId:p2.id,months:3,priceCents:6000});
  const p2plan=(await db.query<{id:string}>('SELECT id FROM plans WHERE bundle_id IS NULL AND exam_id=$1 AND active',[p2.id]))[0].id;
  await assert.rejects(startCheckout(db,stripe,student,{planId:p2plan,siteUrl:'https://rt.test',cancelPath:'/'}),/already have a plan/);
  // A full refund ends access to both exams.
  stripe.charges.get([...stripe.invoices.values()][0].charge)!.refunded=15000;
  assert.equal(await deliver('charge.refunded',[...stripe.invoices.values()][0].charge),'processed');
  assert.equal(await hasExamAccess(db,student,p1.id),false);assert.equal(await hasExamAccess(db,student,p2.id),false);
  assert.ok(paid.sub);
 } finally {await db.close();}
});
