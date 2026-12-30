/** 周期协议的正式请求与结果。资金来源只在当前财务可见范围投影。 */
import { arrayOf,objectOf,clientOperation,type SchemaObject,type ContractOperation } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN,ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { cyclePermission } from "./http-recurring-rental-policy";
const text={type:"string"}, id={...text,pattern:ASSET_PROFILE_ID_PATTERN}, operationId={...text,pattern:ASSET_PROFILE_OPERATION_PATTERN};
const at={...text,format:"date-time"}, planHash={...text,pattern:"^[a-f0-9]{64}$"}, bool={type:"boolean"};
const positive={type:"integer",minimum:1}, count={type:"integer",minimum:0}, amount={type:"number",minimum:0,multipleOf:0.01};
const lead={...count,maximum:366}, sequence={...positive,maximum:366}, kind=values("payment","refund");
const status=values("draft","withdrawn","active"), version={agreementId:id,revision:{...positive,maximum:2147483647},planHash};
function values(...items:string[]):SchemaObject {return {...text,enum:items};}
function obj(fields:Record<string,SchemaObject>,required=Object.keys(fields)) {return objectOf(fields,required,false);}
const terms=obj({quoteId:id,pricing:values("installments","per_cycle"),cadence:{oneOf:[obj({unit:values("fixed_days"),days:sequence}),
  obj({unit:values("calendar_month","calendar_quarter","monthly_anniversary","yearly_anniversary")})]},
  proration:values("actual_days","whole_period"),issueLeadDays:lead,dueLeadDays:lead,
  liability:{...text,minLength:1,maxLength:2000},termination:{...text,minLength:1,maxLength:2000},renewal:values("manual")});
const period=obj({sequence,startAt:at,endAt:at,periodStartAt:at,periodEndAt:at,days:positive,periodDays:positive,
  issueAt:at,dueAt:at,amount,roundingCent:{...count,maximum:1}});
const plan=obj({terms,planHash,startAt:at,endAt:at,timeZone:text,locationId:id,quoteNo:text,expiresAt:at,currency:text,taxRate:{type:"number"},
  lines:arrayOf(obj({quoteLine:count,itemGroupId:id,quantity:positive})),gross:amount,marketing:amount,coupon:amount,membership:amount,rent:amount,
  payable:amount,deposit:amount,preauthorization:amount,periods:arrayOf(period)});
const head={...version,status,createdAt:at,quoteId:id,locationId:id,startAt:at,endAt:at,currency:text,rent:amount};
const allocation=obj({allocationId:id,sourceId:id,kind,allocatedAt:at,amount});
const optionalAmount={...amount,nullable:true};
const bill=obj({billId:id,sequence,issuedAt:at,dueAt:at,amount,allocations:arrayOf(allocation),collected:optionalAmount,
  refunded:optionalAmount,unpaid:optionalAmount,overdue:{...bool,nullable:true},collection:values("unknown","unpaid","partial","settled","excess")});
const renewalQuery={...version,newEndAt:at};
const renewalPreview={...renewalQuery,orderId:id,originalEndAt:at,currency:text,previewHash:planHash,rentalAmount:amount,
  payableAmount:amount,depositDelta:amount,preAuthDelta:amount,paymentRequired:bool,periods:arrayOf(period)};
const renewal=obj({...renewalPreview,extensionId:id,confirmedAt:at,effectiveAt:at,status:values("pending_payment","effective","cancelled","expired")},
  [...Object.keys(renewalPreview),"extensionId","confirmedAt","status"]);
const receipt=obj({...version,operationId,state:values("committed"),action:values("draft","withdraw","confirm","issue","allocate","renew"),
  extensionId:id,extensionState:values("pending_payment","effective"),
  occurredAt:at,orderId:id,sequence,billId:id,allocationId:id},[...Object.keys(version),"operationId","state","action","occurredAt"]);
const command={...version,operationId}, yes={...bool,enum:[true]};
export const CYCLE_SCHEMAS: Record<string,SchemaObject> = {
  CycleTerms:terms,CyclePlan:plan,CycleReceipt:receipt,CycleOriginal:{oneOf:[receipt,obj({state:values("unknown"),operationId,retryable:{...bool,enum:[false]}})]},
  CycleList:obj({page:{...positive,maximum:100000},pageSize:{...positive,maximum:100},locationId:id,status},[]),
  CyclePage:obj({items:arrayOf(obj({...head,orderId:id},Object.keys(head))),total:count,page:positive,pageSize:positive}),
  CycleDetail:obj({...head,orderId:id,confirmedAt:at,plan,observedAt:at,orderStatus:text,bills:arrayOf(bill),nextIssue:sequence,renewals:arrayOf(renewal),
    review:values("original_changed","original_cancelled","funding_pending","allocation_pending"),
    funding:obj({collected:amount,refunded:amount,due:amount,depositHeld:amount,preauthorizationHeld:amount,
      pending:bool,unallocated:amount,unallocatedRefund:amount}),sources:arrayOf(obj({sourceId:id,sourceHash:planHash,kind,occurredAt:at,amount,remaining:amount}))},
    [...Object.keys(head),"plan","observedAt","bills"]),
  CycleDraft:obj({operationId,terms,planHash}),CycleWithdraw:obj({...command,reason:{...text,minLength:1,maxLength:500}}),
  CycleConfirm:obj({...command,acceptTerms:yes,acceptWholePeriod:yes},[...Object.keys(command),"acceptTerms"]),
  CycleRenewalQuery:obj(renewalQuery),CycleRenewalPreview:obj(renewalPreview),
  CycleRenew:obj({...renewalQuery,operationId,previewHash:planHash,acceptTerms:yes,acceptWholePeriod:yes},
    [...Object.keys(renewalQuery),"operationId","previewHash","acceptTerms"]),
  CycleIssue:obj({...command,sequence}),CycleAllocate:obj({...command,billId:id,sourceId:id,sourceHash:planHash,
    amount:{...amount,exclusiveMinimum:true,maximum:9999999999.99}})
};
function endpoint(personal:boolean,suffix:string,name:string,summary:string,body?:string,result="Receipt"):ContractOperation {
  const path=(personal?"/client":"/rental")+"/v1/cycles/"+suffix, method=body?"post":"get";
  const operationId=(personal?"clientCycle":"rentalCycle")+name;
  const data={responseSchema:"Cycle"+result,...(body?{requestSchema:"Cycle"+body}:{}),
    ...(result==="Receipt"?{parameters:[{name:"Idempotency-Key",in:"header" as const,required:true,schema:operationIdSchema,description:"与正文 operationId 相同"}]}:{})};
  if (personal) return clientOperation(method,"/api"+path,operationId,summary,data);
  const permission=cyclePermission(method,path);
  if (!permission) throw new Error("周期路由未登记权限");
  return {path:"/api"+path,method,operationId,tag:"RentalCore",summary,permissions:[permission],...data};
}
const operationIdSchema=operationId;
const common=(personal:boolean)=>[
  endpoint(personal,"agreements/{agreementId}","Detail","核对可见协议、当期账单和原单金额",undefined,"Detail"),
  endpoint(personal,"operations/{operationId}","Original","只核原号，不重新签约或入账",undefined,"Original"),
  endpoint(personal,"list","List","查询当前受权周期协议","List","Page")];
export const CYCLE_OPERATIONS: ContractOperation[] = [
  ...common(true),...common(false),endpoint(true,"confirm","Confirm","本人确认协议并沿原报价建单","Confirm"),
  endpoint(true,"renewal","Renewal","本人复核原单下一段有限租期及应补金额，不占货","RenewalQuery","RenewalPreview"),
  endpoint(true,"renew","Renew","按已确认试算提交原续租申请，待补款不延长租期","Renew"),
  endpoint(false,"preview","Preview","按原报价试算，不占货或产生应收","Terms","Plan"),
  endpoint(false,"draft","Draft","按试算版本拟定协议","Draft"),endpoint(false,"withdraw","Withdraw","撤回未确认协议","Withdraw"),
  endpoint(false,"issue","Issue","按原单租金确认到期账单，不另记应收","Issue"),
  endpoint(false,"allocate","Allocate","核销已确认的原单收退款流水，不发起扣款","Allocate")
];
