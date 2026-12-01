import type {Database} from '../db/client';
import type {StripeCheckoutSession,StripeGateway,StripeSubscription} from '../integrations/stripe';
import {requireId} from './studio';
import {usableCoupon} from './coupons';
import {convertReferral} from './referrals';
// BILL-3: 7-day grace after a failed renewal (PRD). The renewal buffer covers the minutes between a
// period ending and Stripe's renewal webhook arriving; it is a technical value, not a business rule.
export const GRACE_DAYS=7;
const RENEWAL_BUFFER_MS=24*60*60*1000,DAY_MS=24*60*60*1000;
const MONTHS=[1,3,6,12];// BILL-8: 1 month is optional
export async function requireSuperAdmin(db:Database,actorId:string) {
 const [actor]=await db.query(`SELECT 1 FROM app_users a JOIN auth_users u ON u.id=a.auth_id WHERE a.id=$1 AND a.role='super_admin' AND a.status='active' AND u.email_verified=true AND u.two_factor_enabled=true`,[actorId]);
 if(!actor)throw new Error('Only a Super Admin can manage billing.');
}
async function audit(db:Database,actorId:string,entityId:string,action:string,after:unknown) {
 await db.query('INSERT INTO audit_log(actor_id,entity_id,action,after_json) VALUES($1,$2,$3,$4::jsonb)',[actorId,entityId,action,JSON.stringify(after)]);
}
function requireGateway(gateway:StripeGateway|null):StripeGateway {if(!gateway)throw new Error('Stripe is not configured. Add STRIPE_SECRET_KEY to enable billing.');return gateway;}

// ---- BILL-1: plans and prices ----
export async function setPlanPrice(db:Database,gateway:StripeGateway|null,actorId:string,input:{examId:string;months:number;priceCents:number|null;kind?:'subscription'|'pass';bundleId?:string|null}) {
 const kind=input.kind==='pass'?'pass':'subscription',bundleId=input.bundleId??null;
 if(bundleId){requireId(bundleId);if(kind==='pass')throw new Error('Bundles are sold as subscriptions.');}else requireId(input.examId);
 if(!MONTHS.includes(input.months))throw new Error('Plans are 1, 3, 6 or 12 months.');
 if(input.priceCents!==null&&(!Number.isInteger(input.priceCents)||input.priceCents<100||input.priceCents>1000000))throw new Error('Enter a price between $1 and $10,000.');
 const change=await db.transaction(async tx=>{
  await requireSuperAdmin(tx,actorId);
  // A bundle plan is stored against the bundle's first exam; the subscription then grants every exam in the bundle.
  let examId=input.examId;
  if(bundleId){const [first]=await tx.query<{exam_id:string}>('SELECT be.exam_id FROM bundle_exams be JOIN bundles b ON b.id=be.bundle_id WHERE b.id=$1 AND b.active ORDER BY be.position LIMIT 1',[bundleId]);if(!first)throw new Error('Bundle not found.');examId=first.exam_id;}
  if(!(await tx.query('SELECT 1 FROM exams WHERE id=$1',[examId])).length)throw new Error('Exam not found.');
  const [old]=await tx.query<{id:string;stripe_price_id:string|null;price_cents:number}>('UPDATE plans SET active=false WHERE exam_id=$1 AND months=$2 AND kind=$3 AND bundle_id IS NOT DISTINCT FROM $4 AND active RETURNING id,stripe_price_id,price_cents',[examId,input.months,kind,bundleId]);
  let planId:string|null=null;
  // A new row (and later a new Stripe Price) per change: existing subscribers keep the price they signed up on.
  if(input.priceCents!==null)planId=(await tx.query<{id:string}>('INSERT INTO plans(exam_id,months,price_cents,active,kind,bundle_id) VALUES($1,$2,$3,true,$4,$5) RETURNING id',[examId,input.months,input.priceCents,kind,bundleId]))[0].id;
  await audit(tx,actorId,planId??old?.id??examId,input.priceCents===null?'plan.withdrawn':'plan.price_set',{examId,bundleId,months:input.months,kind,priceCents:input.priceCents,previousCents:old?.price_cents??null});
  return {planId,oldPriceId:old?.stripe_price_id??null};
 });
 if(!gateway)return {synced:false};
 if(change.oldPriceId)await gateway.archivePrice(change.oldPriceId).catch(()=>{});
 return {synced:change.planId?await pushPlanToStripe(db,gateway,change.planId).then(()=>true,()=>false):true};
}
async function pushPlanToStripe(db:Database,gateway:StripeGateway,planId:string) {
 const [plan]=await db.query<{id:string;exam_id:string;months:number;price_cents:number;stripe_price_id:string|null;product:string|null;name:string;kind:string;bundle_id:string|null;bundle_product:string|null;bundle_name:string|null}>('SELECT p.id,p.exam_id,p.months,p.price_cents,p.stripe_price_id,p.kind,p.bundle_id,e.stripe_product_id AS product,e.name,b.stripe_product_id AS bundle_product,b.name AS bundle_name FROM plans p JOIN exams e ON e.id=p.exam_id LEFT JOIN bundles b ON b.id=p.bundle_id WHERE p.id=$1',[planId]);
 if(!plan||plan.stripe_price_id)return;
 let product=plan.bundle_id?plan.bundle_product:plan.product;
 if(!product&&plan.bundle_id){product=(await gateway.createProduct({name:`${plan.bundle_name} bundle`,examId:plan.bundle_id})).id;await db.query('UPDATE bundles SET stripe_product_id=$2 WHERE id=$1 AND stripe_product_id IS NULL',[plan.bundle_id,product]);}
 else if(!product){product=(await gateway.createProduct({name:`${plan.name} recall question bank`,examId:plan.exam_id})).id;await db.query('UPDATE exams SET stripe_product_id=$2 WHERE id=$1 AND stripe_product_id IS NULL',[plan.exam_id,product]);}
 const price=await gateway.createPrice({product,unitAmount:plan.price_cents,months:plan.months,planId:plan.id,oneTime:plan.kind==='pass'});
 await db.query('UPDATE plans SET stripe_price_id=$2 WHERE id=$1',[plan.id,price.id]);
}
export async function syncPlansToStripe(db:Database,gateway:StripeGateway|null,actorId:string) {
 await requireSuperAdmin(db,actorId);const stripe=requireGateway(gateway);
 const pending=await db.query<{id:string}>('SELECT id FROM plans WHERE active AND stripe_price_id IS NULL');
 for(const p of pending)await pushPlanToStripe(db,stripe,p.id);
 return pending.length;
}

// ---- BILL-2: checkout (access is never granted here) ----
export async function startCheckout(db:Database,gateway:StripeGateway|null,userId:string,input:{planId:string;siteUrl:string;cancelPath:string;promoCode?:string;fromSitting?:string}) {
 requireId(input.planId);const stripe=requireGateway(gateway);
 const [user]=await db.query<{email:string;name:string;verified:boolean;status:string}>('SELECT u.email,u.name,u.email_verified AS verified,a.status FROM app_users a JOIN auth_users u ON u.id=a.auth_id WHERE a.id=$1',[userId]);
 if(!user||user.status!=='active')throw new Error('This account cannot make purchases.');
 if(!user.verified)throw new Error('Verify your email address before buying a plan.');// AUTH-1
 const [plan]=await db.query<{exam_id:string;stripe_price_id:string|null;kind:string;months:number;bundle_id:string|null}>('SELECT exam_id,stripe_price_id,kind,months,bundle_id FROM plans WHERE id=$1 AND active',[input.planId]);
 if(!plan?.stripe_price_id)throw new Error('This plan is not available to buy yet.');
 const examIds=plan.bundle_id?(await db.query<{exam_id:string}>('SELECT exam_id FROM bundle_exams WHERE bundle_id=$1',[plan.bundle_id])).map(r=>r.exam_id):[plan.exam_id];
 const alreadyCovered=async(q:Database)=>(await q.query(`SELECT 1 FROM entitlements WHERE user_id=$1 AND exam_id=ANY($2::uuid[]) AND subscription_id IS NOT NULL AND revoked_at IS NULL AND ends_at>now()`,[userId,examIds])).length>0;
 if((await db.query(`SELECT 1 FROM subscriptions WHERE user_id=$1 AND exam_id=$2 AND status IN ('active','trialing','past_due') AND access_hold IS NULL`,[userId,plan.exam_id])).length||await alreadyCovered(db))throw new Error('You already have a plan for this exam. Manage it in My plans.');
 // BILL-6: a code from our site or an emailed link is checked here; Stripe checks it again at payment.
 const coupon=input.promoCode?.trim()?await usableCoupon(db,userId,plan.exam_id,input.promoCode):null;
 // Revenue by sitting: remember which sitting page the purchase started from.
 const [sitting]=input.fromSitting&&/^[a-z0-9-]{1,80}$/.test(input.fromSitting)?await db.query<{id:string}>('SELECT id FROM sittings WHERE exam_id=$1 AND slug=$2 AND published',[plan.exam_id,input.fromSitting]):[];
 let [customer]=await db.query<{id:string}>('SELECT stripe_customer_id AS id FROM billing_customers WHERE user_id=$1',[userId]);
 if(!customer){const created=await stripe.createCustomer({email:user.email,name:user.name,userId});await db.query('INSERT INTO billing_customers(user_id,stripe_customer_id) VALUES($1,$2) ON CONFLICT(user_id) DO NOTHING',[userId,created.id]);[customer]=await db.query<{id:string}>('SELECT stripe_customer_id AS id FROM billing_customers WHERE user_id=$1',[userId]);}
 const checkoutInput={customer:customer.id,price:plan.stripe_price_id,userId,planId:input.planId,promotionCode:coupon?.promotionCode??null,sittingId:sitting?.id??null,
  successUrl:`${input.siteUrl}/billing/confirm?session_id={CHECKOUT_SESSION_ID}`,cancelUrl:`${input.siteUrl}${input.cancelPath}`,mode:plan.kind==='pass'?'payment' as const:'subscription' as const,
  submitMessage:plan.kind==='pass'?`One-time pass: ${plan.months} months of access, paid once. It does not renew. Refund policy: ${input.siteUrl}/refund-policy`:`Plans renew automatically until you turn auto-renew off in My plans. Refund policy: ${input.siteUrl}/refund-policy`};// BILL-5: refund policy shown at checkout
 // Persist the idempotency key and exact request before contacting Stripe. A retry after a lost
 // response uses the same key and parameters rather than creating another payable session.
 for(let attempt=0;attempt<2;attempt++){
  await db.query(`INSERT INTO checkout_reservations(user_id,exam_id,checkout_input) VALUES($1,$2,$3::jsonb) ON CONFLICT(user_id,exam_id) DO NOTHING`,[userId,plan.exam_id,JSON.stringify(checkoutInput)]);
  const result=await db.transaction(async tx=>{
   const [reservation]=await tx.query<{attempt_id:string;session_id:string|null;checkout_input:typeof checkoutInput;too_old:boolean}>(`SELECT attempt_id,session_id,checkout_input,created_at<now()-interval '23 hours' AS too_old FROM checkout_reservations WHERE user_id=$1 AND exam_id=$2 FOR UPDATE`,[userId,plan.exam_id]);
   // Another request may remove an expired reservation between our insert and row lock.
   if(!reservation)return null;
   if((await tx.query(`SELECT 1 FROM subscriptions WHERE user_id=$1 AND exam_id=$2 AND status IN ('active','trialing','past_due') AND access_hold IS NULL`,[userId,plan.exam_id])).length||await alreadyCovered(tx))throw new Error('You already have a plan for this exam. Manage it in My plans.');
   if(reservation.session_id){
    const session=await stripe.retrieveCheckoutSession(reservation.session_id);
    if(session.customer!==customer.id||session.clientReferenceId!==userId)throw new Error('Your checkout could not be verified. Contact support.');
    if(session.status==='expired'){await tx.query('DELETE FROM checkout_reservations WHERE user_id=$1 AND exam_id=$2',[userId,plan.exam_id]);return null;}
    if(session.status==='complete'){
     // A pass has no subscription: once the payment is recorded the next purchase may start.
     if(!session.subscription){
      if((await tx.query('SELECT 1 FROM pass_purchases WHERE stripe_session_id=$1',[session.id])).length){await tx.query('DELETE FROM checkout_reservations WHERE user_id=$1 AND exam_id=$2',[userId,plan.exam_id]);return null;}
      throw new Error('Your checkout is complete and is being processed. Check My plans shortly.');
     }
     // Only permit a new purchase once both Stripe and our webhook mirror agree that the
     // original subscription is canceled. A completed but unsynchronized checkout may still charge.
     if(session.subscription){
      const [mirrored]=await tx.query<{status:string}>('SELECT status FROM subscriptions WHERE stripe_subscription_id=$1 AND user_id=$2 AND exam_id=$3',[session.subscription,userId,plan.exam_id]);
      if(mirrored?.status==='canceled'){
       const previous=await stripe.retrieveSubscription(session.subscription);
       if(previous.id===session.subscription&&previous.customer===customer.id&&previous.status==='canceled'){
        await tx.query('DELETE FROM checkout_reservations WHERE user_id=$1 AND exam_id=$2',[userId,plan.exam_id]);return null;
       }
      }
     }
     throw new Error('Your checkout is complete and is being processed. Check My plans shortly.');
    }
    if(session.status!=='open'||!session.url)throw new Error('Your checkout could not be verified. Contact support.');
    if(reservation.checkout_input.planId!==input.planId||reservation.checkout_input.promotionCode!==checkoutInput.promotionCode)throw new Error('An existing checkout is open for this exam. Complete it or wait for it to expire before choosing another plan or offer.');
    return session.url;
   }
   if(reservation.too_old)throw new Error('Your earlier checkout could not be confirmed. Contact support before trying again.');
   if(reservation.checkout_input.planId!==input.planId||reservation.checkout_input.promotionCode!==checkoutInput.promotionCode)throw new Error('An earlier checkout for this exam is being confirmed. Please retry the same plan and offer.');
   const session=await stripe.createCheckoutSession({...reservation.checkout_input,idempotencyKey:`checkout-${reservation.attempt_id}`});
   if(session.status!=='open'||!session.url||session.customer!==customer.id||session.clientReferenceId!==userId)throw new Error('Stripe did not return a valid checkout page. Please retry.');
   await tx.query('UPDATE checkout_reservations SET session_id=$3 WHERE user_id=$1 AND exam_id=$2',[userId,plan.exam_id,session.id]);
   return session.url;
  });
  if(result)return result;
 }
 throw new Error('Your checkout could not be restarted. Please retry.');
}
// The return page only reports what the webhook has already recorded.
export async function checkoutStatus(db:Database,gateway:StripeGateway|null,userId:string,sessionId:string):Promise<'active'|'pending'|'not_found'> {
 if(!/^cs_[A-Za-z0-9_]+$/.test(sessionId))return 'not_found';
 const session=await requireGateway(gateway).retrieveCheckoutSession(sessionId).catch(()=>null);
 if(!session||session.clientReferenceId!==userId)return 'not_found';
 if(!session.subscription){
  const [pass]=await db.query(`SELECT 1 FROM pass_purchases p JOIN entitlements n ON n.id=p.entitlement_id WHERE p.stripe_session_id=$1 AND p.user_id=$2 AND n.revoked_at IS NULL AND n.ends_at>now()`,[session.id,userId]);
  return pass?'active':'pending';
 }
 const [row]=await db.query(`SELECT 1 FROM subscriptions s JOIN entitlements n ON n.id=s.entitlement_id WHERE s.stripe_subscription_id=$1 AND s.user_id=$2 AND n.revoked_at IS NULL AND n.ends_at>now()`,[session.subscription,userId]);
 return row?'active':'pending';
}

// ---- BILL-3/BILL-4: Stripe state -> subscription row -> entitlement ----
function accessWindow(s:StripeSubscription,hold:string|null):{endsAt:Date|null;graceUntil:Date|null} {
 const periodEnd=new Date(s.currentPeriodEnd*1000);
 if(hold)return {endsAt:null,graceUntil:null};
 if(s.status==='active'||s.status==='trialing')return {endsAt:s.cancelAtPeriodEnd?periodEnd:new Date(periodEnd.getTime()+RENEWAL_BUFFER_MS),graceUntil:null};
 if(s.status==='past_due'){const grace=new Date(periodEnd.getTime()+GRACE_DAYS*DAY_MS);return {endsAt:grace,graceUntil:grace};}
 return {endsAt:null,graceUntil:null};// incomplete, unpaid, paused, canceled: no access until paid
}
// Order-independent: always reads the subscription from Stripe, so events can arrive in any order or twice.
export async function syncSubscription(db:Database,gateway:StripeGateway,stripeSubscriptionId:string,userHint?:string) {
 const s=await gateway.retrieveSubscription(stripeSubscriptionId);
 const [plan]=await db.query<{id:string;exam_id:string}>('SELECT id,exam_id FROM plans WHERE stripe_price_id=$1',[s.priceId]);
 if(!plan)throw new Error(`Subscription ${s.id} uses a price that is not linked to any plan.`);
 return db.transaction(async tx=>{
  const [existing]=await tx.query<{id:string;user_id:string;access_hold:string|null;entitlement_id:string|null;paused_until:string|null;paused_access_until:string|null;pending_plan_id:string|null}>('SELECT id,user_id,access_hold,entitlement_id,paused_until,paused_access_until,pending_plan_id FROM subscriptions WHERE stripe_subscription_id=$1 FOR UPDATE',[s.id]);
  let userId=existing?.user_id??null;
  if(!userId){
   const candidates=[s.metadata.user_id,userHint].filter((v):v is string=>typeof v==='string'&&/^[0-9a-f-]{36}$/i.test(v));
   const [byCustomer]=await tx.query<{user_id:string}>('SELECT user_id FROM billing_customers WHERE stripe_customer_id=$1',[s.customer]);
   if(byCustomer)userId=byCustomer.user_id;
   else for(const id of candidates)if((await tx.query('SELECT 1 FROM app_users WHERE id=$1',[id])).length){userId=id;break;}
  }
  if(!userId)throw new Error(`Subscription ${s.id} cannot be matched to an account.`);
  const hold=existing?.access_hold??null,start=new Date(s.currentPeriodStart*1000);
  // A pause is a Stripe trial that moves the next charge out. Access stops at the end of the period that was already paid.
  const paused=Boolean(existing?.paused_until&&existing.paused_access_until&&s.status==='trialing'&&new Date(existing.paused_until).getTime()>Date.now()&&!hold);
  const window=paused?{endsAt:new Date(existing!.paused_access_until!),graceUntil:null}:accessWindow(s,hold);
  const values=[s.status,start.toISOString(),new Date(s.currentPeriodEnd*1000).toISOString(),s.cancelAtPeriodEnd,window.graceUntil?.toISOString()??null,plan.id];
  const [row]=existing
   ?await tx.query<{id:string}>('UPDATE subscriptions SET status=$2,current_period_start=$3,current_period_end=$4,cancel_at_period_end=$5,grace_until=$6,plan_id=$7,schedule_id=$8,pending_plan_id=CASE WHEN $8::text IS NOT NULL AND pending_plan_id IS DISTINCT FROM $7 THEN pending_plan_id END,paused_until=CASE WHEN $9::boolean THEN paused_until END,paused_access_until=CASE WHEN $9::boolean THEN paused_access_until END,updated_at=now() WHERE id=$1 RETURNING id',[existing.id,...values,s.scheduleId??null,paused])
   :await tx.query<{id:string}>('INSERT INTO subscriptions(user_id,exam_id,stripe_subscription_id,stripe_customer_id,status,current_period_start,current_period_end,cancel_at_period_end,grace_until,plan_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',[userId,plan.exam_id,s.id,s.customer,...values]);
  let entitlementId=existing?.entitlement_id??null;
  if(window.endsAt) {
   if(entitlementId)await tx.query('UPDATE entitlements SET ends_at=$2,revoked_at=NULL,starts_at=LEAST(starts_at,$3) WHERE id=$1',[entitlementId,window.endsAt.toISOString(),start.toISOString()]);
   else {entitlementId=(await tx.query<{id:string}>(`INSERT INTO entitlements(user_id,exam_id,source,starts_at,ends_at,subscription_id) VALUES($1,$2,'subscription',$3,$4,$5) RETURNING id`,[userId,plan.exam_id,start.toISOString(),window.endsAt.toISOString(),row.id]))[0].id;
    await tx.query('UPDATE subscriptions SET entitlement_id=$2 WHERE id=$1',[row.id,entitlementId]);}
  } else if(entitlementId)await tx.query('UPDATE entitlements SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1',[entitlementId]);
  // A bundle also grants every other exam it contains, on the same dates.
  for(const other of await tx.query<{exam_id:string}>('SELECT be.exam_id FROM plans p JOIN bundle_exams be ON be.bundle_id=p.bundle_id WHERE p.id=$1 AND be.exam_id<>$2',[plan.id,plan.exam_id])) {
   const [extra]=await tx.query<{id:string}>('SELECT id FROM entitlements WHERE subscription_id=$1 AND exam_id=$2',[row.id,other.exam_id]);
   if(window.endsAt) {
    if(extra)await tx.query('UPDATE entitlements SET ends_at=$2,revoked_at=NULL,starts_at=LEAST(starts_at,$3) WHERE id=$1',[extra.id,window.endsAt.toISOString(),start.toISOString()]);
    else await tx.query(`INSERT INTO entitlements(user_id,exam_id,source,starts_at,ends_at,subscription_id) VALUES($1,$2,'subscription',$3,$4,$5)`,[userId,other.exam_id,start.toISOString(),window.endsAt.toISOString(),row.id]);
   } else if(extra)await tx.query('UPDATE entitlements SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1',[extra.id]);
  }
  await audit(tx,userId,row.id,'subscription.synced',{status:s.status,cancelAtPeriodEnd:s.cancelAtPeriodEnd,accessUntil:window.endsAt?.toISOString()??null,hold});
  return row.id;
 });
}
async function applyHold(db:Database,gateway:StripeGateway,stripeSubscriptionId:string,hold:'refunded'|'disputed',details:object) {
 const [sub]=await db.query<{id:string;user_id:string;status:string}>('SELECT id,user_id,status FROM subscriptions WHERE stripe_subscription_id=$1',[stripeSubscriptionId]);
 if(!sub)throw new Error(`Subscription ${stripeSubscriptionId} is not known yet.`);
 await db.transaction(async tx=>{
  await tx.query('UPDATE subscriptions SET access_hold=$2,updated_at=now() WHERE id=$1',[sub.id,hold]);
  await tx.query('UPDATE entitlements SET revoked_at=COALESCE(revoked_at,now()) WHERE subscription_id=$1',[sub.id]);
  if(hold==='disputed')await tx.query(`INSERT INTO billing_alerts(kind,subscription_id,details) VALUES('dispute',$1,$2::jsonb)`,[sub.id,JSON.stringify(details)]);
  await audit(tx,sub.user_id,sub.id,`subscription.${hold}`,details);
 });
 // A full refund also ends the subscription so the student is not charged again.
 if(hold==='refunded'&&!['canceled','incomplete_expired'].includes(sub.status))await gateway.cancelSubscription(stripeSubscriptionId);
 await syncSubscription(db,gateway,stripeSubscriptionId);
 if(hold==='disputed')console.warn(`[billing] dispute opened on subscription ${sub.id}`);
}
// ---- BILL-6: revenue ledger ----
const KIND:Record<string,'new'|'renewal'>={subscription_create:'new',subscription_cycle:'renewal'};
async function recordPayment(db:Database,gateway:StripeGateway,invoiceId:string) {
 const invoice=await gateway.retrieveInvoice(invoiceId);
 if(invoice.status!=='paid'||!invoice.subscription)return;
 const [sub]=await db.query<{id:string;user_id:string;exam_id:string;plan_id:string}>('SELECT id,user_id,exam_id,plan_id FROM subscriptions WHERE stripe_subscription_id=$1',[invoice.subscription]);
 if(!sub)return;
 const metadata=(await gateway.retrieveSubscription(invoice.subscription)).metadata;
 const sitting=/^[0-9a-f-]{36}$/i.test(metadata.sitting_id??'')?(await db.query<{id:string}>('SELECT id FROM sittings WHERE id=$1 AND exam_id=$2',[metadata.sitting_id,sub.exam_id]))[0]?.id??null:null;
 const [coupon]=invoice.promotionCode||invoice.coupon?await db.query<{id:string}>('SELECT id FROM coupons WHERE stripe_promotion_code_id=$1 OR stripe_coupon_id=$2 LIMIT 1',[invoice.promotionCode,invoice.coupon]):[];
 const paidAt=new Date((invoice.paidAt??Math.floor(Date.now()/1000))*1000).toISOString();
 const [row]=await db.query<{id:string}>(`INSERT INTO billing_payments(stripe_invoice_id,stripe_charge_id,subscription_id,user_id,exam_id,plan_id,sitting_id,kind,amount_cents,discount_cents,currency,coupon_id,paid_at)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(stripe_invoice_id) DO NOTHING RETURNING id`,
  [invoice.id,invoice.charge,sub.id,sub.user_id,sub.exam_id,sub.plan_id,sitting,KIND[invoice.billingReason??'']??'other',invoice.amountPaid,invoice.discountCents,invoice.currency,coupon?.id??null,paidAt]);
 // A refund or dispute can arrive before the payment it reverses.
 if(row&&invoice.charge)await db.query('UPDATE billing_adjustments SET payment_id=$2 WHERE stripe_charge_id=$1 AND payment_id IS NULL',[invoice.charge,row.id]);
 // Referrals: a friend's first paid invoice converts the referral; a failure here never fails the webhook.
 if(row&&invoice.amountPaid>0)await convertReferral(db,gateway,sub.user_id).catch(e=>console.error('Referral conversion failed',e));
}
async function recordAdjustment(db:Database,a:{id:string;kind:'refund'|'dispute';charge:string;amount:number;status:string}) {
 await db.query(`INSERT INTO billing_adjustments(id,kind,stripe_charge_id,payment_id,amount_cents,status) VALUES($1,$2,$3,(SELECT id FROM billing_payments WHERE stripe_charge_id=$3 LIMIT 1),$4,$5)
  ON CONFLICT(id) DO UPDATE SET amount_cents=EXCLUDED.amount_cents,status=EXCLUDED.status,payment_id=COALESCE(billing_adjustments.payment_id,EXCLUDED.payment_id),updated_at=now()`,[a.id,a.kind,a.charge,a.amount,a.status]);
}
// PRD 7.2: a one-time pass pays once and grants access for its length. Idempotent on the checkout session.
async function grantPass(db:Database,gateway:StripeGateway,session:StripeCheckoutSession) {
 if(session.paymentStatus!=='paid')return;
 const userId=session.clientReferenceId,planId=session.metadata.plan_id;
 if(!userId||!/^[0-9a-f-]{36}$/i.test(userId)||!planId||!/^[0-9a-f-]{36}$/i.test(planId))throw new Error('Pass payment cannot be matched to an account.');
 const [plan]=await db.query<{id:string;exam_id:string;months:number}>(`SELECT id,exam_id,months FROM plans WHERE id=$1 AND kind='pass'`,[planId]);
 if(!plan)throw new Error('Pass payment uses a plan that is not a pass.');
 if(!(await db.query('SELECT 1 FROM app_users WHERE id=$1',[userId])).length)throw new Error('Pass payment cannot be matched to an account.');
 const charge=session.paymentIntent?await gateway.latestChargeOf(session.paymentIntent):null;
 const amount=session.amountTotal??0,discount=session.discountCents??0;
 const created=await db.transaction(async tx=>{
  const [purchase]=await tx.query<{id:string}>('INSERT INTO pass_purchases(user_id,exam_id,plan_id,stripe_session_id,stripe_payment_intent,stripe_charge_id,amount_cents) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(stripe_session_id) DO NOTHING RETURNING id',[userId,plan.exam_id,plan.id,session.id,session.paymentIntent??null,charge,amount]);
  if(!purchase)return false;
  // A pass bought while another is running starts when that one ends, so time is never lost.
  const [{starts}]=await tx.query<{starts:string}>(`SELECT GREATEST(now(),COALESCE(max(ends_at) FILTER (WHERE revoked_at IS NULL),now())) AS starts FROM entitlements WHERE user_id=$1 AND exam_id=$2 AND source='subscription' AND subscription_id IS NULL`,[userId,plan.exam_id]);
  const [{id:entitlement}]=await tx.query<{id:string}>(`INSERT INTO entitlements(user_id,exam_id,source,starts_at,ends_at) VALUES($1,$2,'subscription',now(),$3::timestamptz+make_interval(months=>$4)) RETURNING id`,[userId,plan.exam_id,starts,plan.months]);
  await tx.query('UPDATE pass_purchases SET entitlement_id=$2 WHERE id=$1',[purchase.id,entitlement]);
  await tx.query(`INSERT INTO billing_payments(stripe_invoice_id,stripe_charge_id,user_id,exam_id,plan_id,kind,amount_cents,discount_cents,currency,paid_at) VALUES($1,$2,$3,$4,$5,'new',$6,$7,'usd',now()) ON CONFLICT(stripe_invoice_id) DO NOTHING`,[`pass:${session.id}`,charge,userId,plan.exam_id,plan.id,amount,discount]);
  await audit(tx,userId,purchase.id,'pass.purchased',{planId:plan.id,months:plan.months,amountCents:amount});
  return true;
 });
 if(created&&amount>0)await convertReferral(db,gateway,userId).catch(e=>console.error('Referral conversion failed',e));
}
async function revokePass(db:Database,chargeId:string,reason:'refunded'|'disputed'):Promise<boolean> {
 const rows=await db.query<{id:string;user_id:string;entitlement_id:string|null}>('UPDATE pass_purchases SET refunded=true WHERE stripe_charge_id=$1 RETURNING id,user_id,entitlement_id',[chargeId]);
 for(const r of rows){if(r.entitlement_id)await db.query('UPDATE entitlements SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1',[r.entitlement_id]);await audit(db,r.user_id,r.id,`pass.${reason}`,{chargeId});}
 return rows.length>0;
}
export type StripeEvent={id:string;type:string;objectId:string|null};
export async function processStripeEvent(db:Database,gateway:StripeGateway,event:StripeEvent) {
 const id=event.objectId;
 switch(event.type) {
  case 'checkout.session.completed': {
   const session=await gateway.retrieveCheckoutSession(id!);
   if(!session.subscription){if(session.mode==='payment')await grantPass(db,gateway,session);return;}
   const user=session.clientReferenceId&&/^[0-9a-f-]{36}$/i.test(session.clientReferenceId)?session.clientReferenceId:undefined;
   if(user&&session.customer)await db.query('INSERT INTO billing_customers(user_id,stripe_customer_id) SELECT $1,$2 WHERE EXISTS(SELECT 1 FROM app_users WHERE id=$1) ON CONFLICT DO NOTHING',[user,session.customer]);
   await syncSubscription(db,gateway,session.subscription,user);return;
  }
  case 'customer.subscription.created':case 'customer.subscription.updated':case 'customer.subscription.deleted':
   await syncSubscription(db,gateway,id!);return;
  case 'invoice.paid':case 'invoice.payment_failed': {
   const subscription=await gateway.retrieveInvoiceSubscription(id!);
   if(subscription)await syncSubscription(db,gateway,subscription);
   if(subscription&&event.type==='invoice.paid')await recordPayment(db,gateway,id!);
   return;
  }
  case 'charge.refunded': {
   const charge=await gateway.retrieveCharge(id!);
   await recordAdjustment(db,{id:`refund:${charge.id}`,kind:'refund',charge:charge.id,amount:charge.amountRefunded,status:charge.refunded?'full':'partial'});
   if(!charge.invoice){if(charge.refunded)await revokePass(db,charge.id,'refunded');return;}
   // Partial refunds (goodwill credits) leave access unchanged; a full refund ends it.
   if(!charge.refunded||!charge.invoice)return;
   const subscription=await gateway.retrieveInvoiceSubscription(charge.invoice);
   if(subscription)await applyHold(db,gateway,subscription,'refunded',{chargeId:charge.id,amountRefunded:charge.amountRefunded});return;
  }
  case 'charge.dispute.created': {
   const dispute=await gateway.retrieveDispute(id!);
   await recordAdjustment(db,{id:`dispute:${dispute.id}`,kind:'dispute',charge:dispute.charge,amount:dispute.amount,status:dispute.status});
   const charge=await gateway.retrieveCharge(dispute.charge);
   const subscription=charge.invoice?await gateway.retrieveInvoiceSubscription(charge.invoice):null;
   if(subscription)await applyHold(db,gateway,subscription,'disputed',{disputeId:id,chargeId:charge.id});
   else {
    const revoked=await revokePass(db,charge.id,'disputed');
    await db.query(`INSERT INTO billing_alerts(kind,details) VALUES('dispute',$1::jsonb)`,[JSON.stringify({disputeId:id,chargeId:charge.id,note:revoked?'A one-time pass was paid with this charge; its access was removed.':'Charge is not linked to a subscription'})]);
   }
   return;
  }
  case 'charge.dispute.closed': {
   const dispute=await gateway.retrieveDispute(id!);
   await recordAdjustment(db,{id:`dispute:${dispute.id}`,kind:'dispute',charge:dispute.charge,amount:dispute.amount,status:dispute.status});return;
  }
  default: return;// other event types are acknowledged and ignored
 }
}
// BILL-4: record once, process, and report failure so Stripe retries. Repeat deliveries of a processed event do nothing.
export async function receiveStripeEvent(db:Database,gateway:StripeGateway,event:StripeEvent):Promise<'processed'|'duplicate'|'failed'> {
 await db.query('INSERT INTO webhook_events(id,type,object_id) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING',[event.id,event.type,event.objectId]);
 // A retry while another worker owns the event must receive a non-2xx response, not a false acknowledgement.
 const [row]=await db.query<{claim_token:string}>(`UPDATE webhook_events SET attempts=attempts+1,claim_token=gen_random_uuid(),claim_until=now()+interval '15 minutes' WHERE id=$1 AND processed_at IS NULL AND (claim_until IS NULL OR claim_until<now()) RETURNING claim_token`,[event.id]);
 if(!row){const [current]=await db.query<{processed_at:string|null}>('SELECT processed_at FROM webhook_events WHERE id=$1',[event.id]);return current?.processed_at?'duplicate':'failed';}
 try {
  await processStripeEvent(db,gateway,event);
  const completed=await db.query('UPDATE webhook_events SET processed_at=now(),error=NULL,claim_token=NULL,claim_until=NULL WHERE id=$1 AND claim_token=$2 RETURNING id',[event.id,row.claim_token]);
  return completed.length?'processed':'failed';
 } catch(error) {
  const message=(error instanceof Error?error.message:'Processing failed').slice(0,500);
  const [failed]=await db.query<{attempts:number}>('UPDATE webhook_events SET error=$2,claim_token=NULL,claim_until=NULL WHERE id=$1 AND claim_token=$3 RETURNING attempts',[event.id,message,row.claim_token]);
  if(failed?.attempts===3)await db.query(`INSERT INTO billing_alerts(kind,details) VALUES('webhook_failure',$1::jsonb)`,[JSON.stringify({eventId:event.id,type:event.type,error:message})]);
  return 'failed';
 }
}
export async function retryWebhookEvent(db:Database,gateway:StripeGateway|null,actorId:string,eventId:string) {
 await requireSuperAdmin(db,actorId);
 const [event]=await db.query<{id:string;type:string;object_id:string|null}>('SELECT id,type,object_id FROM webhook_events WHERE id=$1 AND processed_at IS NULL',[eventId]);
 if(!event)throw new Error('This event has already been processed.');
 const result=await receiveStripeEvent(db,requireGateway(gateway),{id:event.id,type:event.type,objectId:event.object_id});
 if(result==='failed')throw new Error('The event failed again. Check the error and Stripe settings.');
}

// ---- Student: My plans ----
export type MyPlan={id:string;examName:string;months:number;priceCents:number;status:string;periodEnd:string|null;autoRenew:boolean;graceUntil:string|null;accessUntil:string|null;hold:string|null};
export async function listMyPlans(db:Database,userId:string):Promise<MyPlan[]> {
 return db.query<MyPlan>(`SELECT s.id,COALESCE(b.name,e.name) AS "examName",p.months,p.price_cents AS "priceCents",s.status,s.current_period_end::text AS "periodEnd",NOT s.cancel_at_period_end AS "autoRenew",s.grace_until::text AS "graceUntil",
  CASE WHEN n.revoked_at IS NULL AND n.ends_at>now() THEN n.ends_at::text END AS "accessUntil",s.access_hold AS hold FROM subscriptions s JOIN exams e ON e.id=s.exam_id JOIN plans p ON p.id=s.plan_id LEFT JOIN bundles b ON b.id=p.bundle_id LEFT JOIN entitlements n ON n.id=s.entitlement_id WHERE s.user_id=$1 ORDER BY s.created_at DESC`,[userId]);
}
export async function setAutoRenew(db:Database,gateway:StripeGateway|null,userId:string,subscriptionId:string,autoRenew:boolean) {
 requireId(subscriptionId);const stripe=requireGateway(gateway);
 const [sub]=await db.query<{stripe_subscription_id:string;status:string;access_hold:string|null}>('SELECT stripe_subscription_id,status,access_hold FROM subscriptions WHERE id=$1 AND user_id=$2',[subscriptionId,userId]);
 if(!sub)throw new Error('Plan not found.');
 if(sub.access_hold||!['active','trialing','past_due'].includes(sub.status))throw new Error('This plan has ended and cannot be renewed here. Choose a new plan instead.');
 await stripe.setCancelAtPeriodEnd(sub.stripe_subscription_id,!autoRenew);
 await syncSubscription(db,stripe,sub.stripe_subscription_id);
}
export async function billingPortalUrl(db:Database,gateway:StripeGateway|null,userId:string,returnUrl:string) {
 const [customer]=await db.query<{id:string}>('SELECT stripe_customer_id AS id FROM billing_customers WHERE user_id=$1',[userId]);
 if(!customer)throw new Error('There is no billing account yet.');
 return (await requireGateway(gateway).createPortalSession({customer:customer.id,returnUrl})).url;
}

// ---- Super Admin: refunds, alerts, reconciliation ----
// BILL-5: the refund is issued in Stripe; access ends when the charge.refunded webhook arrives.
export async function refundSubscription(db:Database,gateway:StripeGateway|null,actorId:string,subscriptionId:string,reason:string) {
 requireId(subscriptionId);await requireSuperAdmin(db,actorId);const stripe=requireGateway(gateway);
 if(!reason.trim()||reason.length>450)throw new Error('Record the reason for the refund (up to 450 characters).');
 const [sub]=await db.query<{stripe_subscription_id:string}>('SELECT stripe_subscription_id FROM subscriptions WHERE id=$1',[subscriptionId]);
 if(!sub)throw new Error('Subscription not found.');
 const charge=await stripe.latestPaidCharge(sub.stripe_subscription_id);
 if(!charge)throw new Error('There is no paid charge to refund.');
 const refund=await stripe.createRefund({charge,subscriptionId,reason:reason.trim()});
 await audit(db,actorId,subscriptionId,'refund.requested',{chargeId:charge,refundId:refund.id,status:refund.status,reason:reason.trim()});
 return refund.status;
}
export async function resolveBillingAlert(db:Database,gateway:StripeGateway|null,actorId:string,alertId:string,resolution:string,restoreAccess:boolean) {
 requireId(alertId);await requireSuperAdmin(db,actorId);
 if(!resolution.trim()||resolution.length>500)throw new Error('Record what was decided (up to 500 characters).');
 const [alert]=await db.query<{subscription_id:string|null;kind:string}>('UPDATE billing_alerts SET resolved_at=now(),resolved_by=$2,resolution=$3 WHERE id=$1 AND resolved_at IS NULL RETURNING subscription_id,kind',[alertId,actorId,resolution.trim()]);
 if(!alert)throw new Error('This alert is already resolved.');
 // Restoring after a dispute the business won lifts the hold, so access follows Stripe again.
 if(restoreAccess&&alert.kind==='dispute'&&alert.subscription_id) {
  const [sub]=await db.query<{stripe_subscription_id:string}>(`UPDATE subscriptions SET access_hold=NULL WHERE id=$1 AND access_hold='disputed' RETURNING stripe_subscription_id`,[alert.subscription_id]);
  if(sub)await syncSubscription(db,requireGateway(gateway),sub.stripe_subscription_id);
 }
 await audit(db,actorId,alertId,'billing_alert.resolved',{resolution:resolution.trim(),restoreAccess});
}
// Nightly job: compare every Stripe subscription with our records and repair drift (BILL-4).
export async function reconcileBilling(db:Database,gateway:StripeGateway,actorId:string|null) {
 if(actorId)await requireSuperAdmin(db,actorId);
 const seen=new Set<string>();let checked=0,failed=0,cursor:string|undefined;
 do {
  const page=await gateway.listSubscriptions(cursor);
  for(const s of page.data){seen.add(s.id);checked++;
   if(!(await db.query('SELECT 1 FROM plans WHERE stripe_price_id=$1',[s.priceId])).length)continue;// not a Recalls Tutor price
   await syncSubscription(db,gateway,s.id).catch(async error=>{failed++;await db.query(`INSERT INTO billing_alerts(kind,details) VALUES('reconciliation',$1::jsonb)`,[JSON.stringify({subscription:s.id,error:error instanceof Error?error.message:'failed'})]);});}
  cursor=page.hasMore?page.data.at(-1)?.id:undefined;
 } while(cursor);
 const local=await db.query<{id:string;stripe_subscription_id:string}>(`SELECT id,stripe_subscription_id FROM subscriptions WHERE status IN ('active','trialing','past_due')`);
 const missing=local.filter(l=>!seen.has(l.stripe_subscription_id));
 for(const m of missing)await db.query(`INSERT INTO billing_alerts(kind,subscription_id,details) VALUES('reconciliation',$1,$2::jsonb)`,[m.id,JSON.stringify({note:'Active here but not found in Stripe',subscription:m.stripe_subscription_id})]);
 return {checked,failed,missing:missing.length};
}
export async function getBillingAdmin(db:Database,actorId:string,search:string) {
 await requireSuperAdmin(db,actorId);
 const exams=await db.query<{id:string;name:string;product:string|null}>('SELECT id,name,stripe_product_id AS product FROM exams ORDER BY name');
 const plans=await db.query<{id:string;examId:string;months:number;kind:string;bundleId:string|null;priceCents:number;active:boolean;stripePriceId:string|null;createdAt:string;subscribers:number}>(`SELECT p.id,p.exam_id AS "examId",p.months,p.kind,p.bundle_id AS "bundleId",p.price_cents AS "priceCents",p.active,p.stripe_price_id AS "stripePriceId",p.created_at::text AS "createdAt",(SELECT count(*)::int FROM subscriptions s WHERE s.plan_id=p.id AND s.status IN ('active','trialing','past_due')) AS subscribers FROM plans p ORDER BY p.months,p.created_at DESC`);
 const q=search.trim().toLowerCase();
 const subscriptions=await db.query<{id:string;email:string;examName:string;months:number;status:string;periodEnd:string|null;autoRenew:boolean;hold:string|null;accessUntil:string|null}>(`SELECT s.id,u.email,e.name AS "examName",p.months,s.status,s.current_period_end::text AS "periodEnd",NOT s.cancel_at_period_end AS "autoRenew",s.access_hold AS hold,
  CASE WHEN n.revoked_at IS NULL AND n.ends_at>now() THEN n.ends_at::text END AS "accessUntil" FROM subscriptions s JOIN app_users a ON a.id=s.user_id JOIN auth_users u ON u.id=a.auth_id JOIN exams e ON e.id=s.exam_id JOIN plans p ON p.id=s.plan_id LEFT JOIN entitlements n ON n.id=s.entitlement_id
  WHERE $1='' OR lower(u.email) LIKE '%'||$1||'%' ORDER BY s.updated_at DESC LIMIT 50`,[q]);
 const alerts=await db.query<{id:string;kind:string;details:Record<string,unknown>;createdAt:string;email:string|null}>(`SELECT b.id,b.kind,b.details,b.created_at::text AS "createdAt",u.email FROM billing_alerts b LEFT JOIN subscriptions s ON s.id=b.subscription_id LEFT JOIN app_users a ON a.id=s.user_id LEFT JOIN auth_users u ON u.id=a.auth_id WHERE b.resolved_at IS NULL ORDER BY b.created_at DESC LIMIT 50`);
 const failedEvents=await db.query<{id:string;type:string;error:string|null;attempts:number;receivedAt:string}>(`SELECT id,type,error,attempts,received_at::text AS "receivedAt" FROM webhook_events WHERE processed_at IS NULL ORDER BY received_at DESC LIMIT 50`);
 return {exams,plans,subscriptions,alerts,failedEvents};
}

// One-time passes a student has bought: access to a date, no renewal.
export type MyPass={id:string;examName:string;months:number;amountCents:number;accessUntil:string|null;refunded:boolean};
export async function listMyPasses(db:Database,userId:string):Promise<MyPass[]> {
 return db.query<MyPass>(`SELECT p.id,e.name AS "examName",pl.months,p.amount_cents AS "amountCents",p.refunded,CASE WHEN n.revoked_at IS NULL AND n.ends_at>now() THEN n.ends_at::text END AS "accessUntil"
  FROM pass_purchases p JOIN exams e ON e.id=p.exam_id JOIN plans pl ON pl.id=p.plan_id LEFT JOIN entitlements n ON n.id=p.entitlement_id WHERE p.user_id=$1 ORDER BY p.created_at DESC`,[userId]);
}
