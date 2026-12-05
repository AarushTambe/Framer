import type {RunBudgetAmounts} from './run-budget';
import type {WorkflowStore} from './workflow-store';

type Claim=NonNullable<ReturnType<WorkflowStore['claim']>>;
type Outcome=Parameters<WorkflowStore['finish']>[3];
type Invoke=<T>(phase:'candidate'|'verification',requestId:string,maximum:RunBudgetAmounts,
    operation:(signal:AbortSignal)=>Promise<{value:T;cleanupConfirmed:boolean}>)=>Promise<T>;

/** Dispatches one trusted worker. A second task requires another signed claim. */
export async function runNextWorkflowTask(options:{
    store:WorkflowStore; workflow:string; owner:string; leaseMs:number;
    budget:RunBudgetAmounts; verificationHeadroom:RunBudgetAmounts;
    verifyFreshApproval:Parameters<WorkflowStore['claim']>[5]; acceptanceKey:string; signal:AbortSignal;
    confirmWorkerCleanup?:(claim:Claim)=>boolean;
    worker:(input:{claim:Claim;signal:AbortSignal;invoke:Invoke})
        =>Promise<{outcome:Outcome;confirmCleanup:()=>boolean;source?:unknown;review?:Buffer;diagnostics?:unknown}>;
}) {
    options.signal.throwIfAborted();
    const {store,workflow}=options;
    const claim=store.claim(workflow,options.owner,options.leaseMs,options.budget,options.verificationHeadroom,options.verifyFreshApproval);
    if (!claim) return {status:'idle' as const};
    const remaining=claim.expiresAt-Date.now();
    if (remaining<1) return {status:'cleanup-required' as const,claim};
    const controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(remaining),options.signal]);
    let cancellationError=false;
    const cancel=()=>{
        try {store.requestCancellation(workflow);}
        catch {cancellationError=true;}
        controller.abort();
    };
    options.signal.addEventListener('abort',cancel,{once:true});
    const timer=setInterval(()=>{
        try {if (store.cancellationRequested(workflow)) controller.abort();}
        catch {controller.abort();}
    },100);
    timer.unref();
    try {
        let occupied=false;
        const invoke:Invoke=async(phase,requestId,maximum,operation)=>{
            signal.throwIfAborted();
            if (occupied) throw new Error('An active workflow operation still owns the local slot.');
            const granted=store.reserve(claim.id,claim.owner,claim.fence,phase,requestId,maximum);
            if (granted.status!=='reserved') throw new Error('Workflow operation reservation denied.');
            const remaining=granted.deadline-Date.now();
            if (remaining<1) throw new Error('Workflow operation reservation expired.');
            occupied=true;
            const operationSignal=AbortSignal.any([signal,AbortSignal.timeout(remaining)]);
            const result=await operation(operationSignal);
            if (result.cleanupConfirmed!==true) throw new Error('Workflow operation cleanup could not be confirmed.');
            occupied=false;
            operationSignal.throwIfAborted();
            return result.value;
        };
        if (options.signal.aborted) cancel();
        if (signal.aborted) return {status:'cleanup-required' as const,claim};
        let result:Awaited<ReturnType<typeof options.worker>>;
        let workerError:string|undefined;
        try {
            result=await options.worker({claim,signal,invoke});
            if (occupied) throw new Error('Worker returned before its operation was reconciled.');
        }
        catch (failure) {
            workerError=failure instanceof Error ? failure.message : String(failure);
            if (cancellationError || !options.confirmWorkerCleanup?.(claim)) {
                return {status:'cleanup-required' as const,claim,error:workerError};
            }
            result={outcome:{kind:'failed'},confirmCleanup:()=>true};
        }
        if (cancellationError) throw new Error('Workflow cancellation could not be persisted.');
        const outcome=store.cancellationRequested(workflow)?{kind:'cancelled' as const}:result.outcome;
        store.finish(claim.id,claim.owner,claim.fence,outcome,options.acceptanceKey,result.confirmCleanup,result.source);
        return {status:'finished' as const,claim,outcome,
            ...(workerError?{error:workerError}:{}),
            ...(result.diagnostics!==undefined?{diagnostics:result.diagnostics}:{}),
            ...(outcome.kind==='verified' && result.review?{review:result.review}:{})};
    } finally {
        clearInterval(timer);
        options.signal.removeEventListener('abort',cancel);
    }
}
