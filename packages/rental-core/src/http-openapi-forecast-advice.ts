/** 建议与原动作准备的正式投影。准备引用不含任意 URL、授权凭据或自动执行指令。 */
import { arrayOf,objectOf,ref,type SchemaObject,type ContractOperation } from "./http-openapi-contract";
import { FORECAST_ADVICE_KINDS,FORECAST_ADOPT,FORECAST_ADVISE } from "./forecast-advice";
import { FORECAST_VIEW } from "./forecast";
const text:SchemaObject={type:"string"},at:SchemaObject={...text,format:"date-time"},uuid:SchemaObject={...text,format:"uuid"};
const id:SchemaObject={...text,pattern:"^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$"},digest:SchemaObject={...text,pattern:"^[a-f0-9]{64}$"};
const operationId:SchemaObject={...text,pattern:"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$"};
const count:SchemaObject={type:"integer",minimum:0},amount:SchemaObject={type:"number",minimum:0},yes:SchemaObject={type:"boolean",enum:[true]};
const values=(...enumValues:string[]):SchemaObject=>({...text,enum:enumValues});
const obj=(properties:Record<string,SchemaObject>,required=Object.keys(properties))=>objectOf(properties,required,false);
const nullable=(schema:SchemaObject):SchemaObject=>({...schema,nullable:true});
const target=obj({kind:values("asset","lot"),id}),kind=values(...FORECAST_ADVICE_KINDS);
const parameters={kind,itemGroupId:id,target,comparisonRunId:uuid,preventivePlanId:uuid,pricingPlanId:id};
const version={adviceId:uuid,revision:{type:"integer",minimum:1},adviceHash:digest};
const command={...version,operationId};
const cursor=obj({createdAt:at,adviceId:uuid});
export const FORECAST_ADVICE_SCHEMAS:Record<string,SchemaObject>={
  ForecastAdviceGenerateInput:obj({...parameters,operationId,sourceRunId:uuid,evaluationRunId:uuid},["operationId","sourceRunId","kind","itemGroupId"]),
  ForecastAdviceCommand:obj(command),ForecastAdvicePrepareInput:obj({...command,confirmed:yes}),
  ForecastAdviceObserveInput:obj({...command,preparationId:uuid}),
  ForecastAdviceListQuery:obj({locationId:id,kind,before:cursor},["locationId"]),
  ForecastAdvicePreparation:obj({preparationId:uuid,preparedAt:at,expiresAt:at,sourceHash:digest,
    target:obj({kind:values("asset_exit.propose"),objectId:uuid,operationId,expectedRevision:{type:"integer",enum:[0]},
      prefill:obj({target:obj({kind:values("asset","lot"),id,revision:{type:"integer",minimum:1},locationId:id}),quantity:{type:"integer",minimum:1}}),
      requiresOriginalConfirmation:yes})}),
  ForecastAdviceEffect:obj({state:values("unknown","original_saved","effective","rejected","cancelled"),observedAt:at,
    objectId:uuid,operationId,originalRevision:nullable({type:"integer",minimum:1}),originalStatus:nullable(text),
    disposedQuantity:nullable(count),received:nullable(amount),refunded:nullable(amount),currency:nullable(text),
    causalAttribution:{type:"boolean",enum:[false]},gaps:arrayOf(text)}),
  ForecastAdviceReceipt:obj({...version,state:values("committed"),action:values("generate","view","ignore","prepare","observe"),operationId,occurredAt:at,
    preparationId:uuid},[...Object.keys(version),"state","action","operationId","occurredAt"]),
  ForecastAdviceOriginal:{oneOf:[ref("ForecastAdviceReceipt"),obj({state:values("unknown"),operationId,retryable:{type:"boolean",enum:[false]}})]},
  ForecastAdvice:obj({...version,version:values("rental-forecast-advice-1"),kind,itemGroupId:id,locationId:id,createdAt:at,updatedAt:at,expiresAt:at,
    state:values("generated","viewed","prepared","effective","ignored","expired"),readiness:values("ready","needs_evidence","no_action"),reason:text,
    assumptions:arrayOf(text),expectedImpact:text,invalidation:arrayOf(text),parameters:obj(parameters,["kind","itemGroupId"]),
    evidence:obj({sourceRunId:uuid,inputSha256:digest,evaluationRunId:nullable(uuid),sourceAsOf:at,observedAt:at,
      observedBookings:nullable(count),unfulfilledIntents:nullable(count),missingQuantity:nullable(count),availableQuantity:nullable(count),
      currency:nullable(text),contribution:nullable({type:"number"}),residual:nullable(amount),
      residualBasis:values("original_depreciation_policy","unavailable"),idleQuantityMillis:nullable({...text,pattern:"^[0-9]+$"}),gaps:arrayOf(text)}),
    preparation:nullable(ref("ForecastAdvicePreparation")),effect:nullable(ref("ForecastAdviceEffect")),
    actions:arrayOf(values("view","ignore","prepare","observe"))}),
  ForecastAdvicePage:obj({rows:{...arrayOf(ref("ForecastAdvice")),maxItems:20},next:nullable(cursor)})
};
const base="/api/rental/v1/forecast/advice",tag="RentalCore";
function post(action:string,input:string,output:string,permission:string,summary:string,write=true):ContractOperation {
  return {operationId:"rentalForecastAdvice"+action[0].toUpperCase()+action.slice(1),method:"post",path:base+"/"+action,tag,summary,
    permissions:[permission],requestSchema:ref(input),responseSchema:ref(output),
    ...(write?{parameters:[{name:"Idempotency-Key",in:"header" as const,required:true,schema:operationId}]}:{})};
}
export const FORECAST_ADVICE_OPERATIONS:ContractOperation[]=[
  post("generate","ForecastAdviceGenerateInput","ForecastAdviceReceipt",FORECAST_ADVISE,"沿固定原输入生成有据建议，不执行业务"),
  post("list","ForecastAdviceListQuery","ForecastAdvicePage",FORECAST_VIEW,"有界读取本人经营建议并重核当前来源范围",false),
  post("view","ForecastAdviceCommand","ForecastAdviceReceipt",FORECAST_VIEW,"记录本人查看建议，不认领采用或生效"),
  post("ignore","ForecastAdviceCommand","ForecastAdviceReceipt",FORECAST_ADVISE,"记录忽略尚未采用的建议，保留原历史"),
  post("prepare","ForecastAdvicePrepareInput","ForecastAdviceReceipt",FORECAST_ADOPT,"核当前原对象、权限和期限，仅准备原业务表单"),
  post("observe","ForecastAdviceObserveInput","ForecastAdviceReceipt",FORECAST_ADOPT,"只核准备中的原业务号和实物/资金事实，不重做"),
  {operationId:"rentalForecastAdviceDetail",method:"get",path:base+"/{adviceId}",tag,summary:"读取建议原依据、当前状态及最近原结果观察",
    permissions:[FORECAST_VIEW],parameters:[{name:"adviceId",in:"path",required:true,schema:uuid}],responseSchema:ref("ForecastAdvice")},
  {operationId:"rentalForecastAdviceOriginal",method:"get",path:base+"/operations/{operationId}",tag,summary:"只核本人原建议操作号，未知不重发目标动作",
    permissions:[FORECAST_VIEW],parameters:[{name:"operationId",in:"path",required:true,schema:operationId}],responseSchema:ref("ForecastAdviceOriginal")}
];
