import path from 'node:path';

const maxBytes = 64 * 1024;
const modelSlug = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/;
const successfulStepTypes = new Set(['user_input','agent_response','checkpoint']);

function record(value: unknown): Record<string,unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Invalid Antigravity event payload.');
    }
    return value as Record<string,unknown>;
}

function count(value: unknown): number | null {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Inspect a bounded qualification transcript. The caller must supply independent containment and process evidence. */
export function inspectAntigravityQualification(stdout: Buffer, processEvidence: {
    expectedModel:string;expectedWorkspace:string;exitCode:number|null;stderrBytes:number;
}) {
    const {expectedModel,expectedWorkspace,exitCode,stderrBytes}=processEvidence;
    if (!modelSlug.test(expectedModel) || !path.isAbsolute(expectedWorkspace) ||
        !Number.isSafeInteger(stderrBytes) || stderrBytes<0 || stdout.length+stderrBytes>maxBytes) {
        throw new Error('Invalid or oversized Antigravity qualification evidence.');
    }
    if(exitCode!==0||stderrBytes!==0) throw new Error('Antigravity exited unsuccessfully or reported diagnostics.');
    const text=new TextDecoder('utf-8',{fatal:true}).decode(stdout);
    if(!text.endsWith('\n')) throw new Error('Antigravity stream did not terminate a complete event.');
    const events=text.trimEnd().split(/\r?\n/);
    if(events.length<2||events.length>512) throw new Error('Invalid Antigravity event count.');
    let conversation:unknown;
    let result:Record<string,unknown>|undefined;
    for(const [index,line] of events.entries()) {
        let event:Record<string,unknown>;
        try { event=record(JSON.parse(line)); } catch { throw new Error('Malformed Antigravity event.'); }
        if(index===0&&event.event==='init') {
            const init=record(event.init);
            if(init.model!==expectedModel||init.cwd!==expectedWorkspace||init.permission_mode!=='request-review'||
                !Array.isArray(init.tools)||init.tools.length!==0) {
                throw new Error('Antigravity tool, model or workspace evidence differs from the approved profile.');
            }
        } else if(index===events.length-1&&event.event==='result') {
            result=record(event.result);
        } else if(index>0&&event.event==='step_update') {
            const step=record(event.step_update);
            if(typeof step.step_type!=='string'||!successfulStepTypes.has(step.step_type)||
                (step.state!=='ACTIVE'&&step.state!=='DONE')||
                (typeof step.step_index!=='number'||!Number.isSafeInteger(step.step_index)||step.step_index<0)||
                'tool_info' in step||'tool_name' in step||'subagent_info' in step) {
                throw new Error('Antigravity reported unexpected activity during a tool-free qualification.');
            }
            if(typeof step.conversation_id!=='string'||(conversation!==undefined&&conversation!==step.conversation_id)) {
                throw new Error('Antigravity events do not belong to one conversation.');
            }
            conversation=step.conversation_id;
        } else throw new Error('Unexpected Antigravity event order.');
    }
    if(!result||typeof result.conversation_id!=='string'||!result.conversation_id||
        (conversation!==undefined&&conversation!==result.conversation_id)||
        result.status!=='SUCCESS'||result.num_turns!==1||'error' in result||
        typeof result.response!=='string') {
        throw new Error('Antigravity did not report a successful single-turn result.');
    }
    const usage=result.usage===undefined?{}:record(result.usage);
    return {reportedModel:expectedModel,modelEvidence:'cli-model-override' as const,
        outcome:result.response.trim()==='FRAMER_AGY_OK'?'synthetic-match' as const:'quality-mismatch' as const,
        usage:{inputTokens:count(usage.input_tokens),outputTokens:count(usage.output_tokens),totalTokens:count(usage.total_tokens)}};
}
