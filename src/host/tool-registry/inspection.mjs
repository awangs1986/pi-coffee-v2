// Self-contained read-only implementation. Never resolves a runner or opens a connection.
export const api=1,id='runner.inspect',version='1.0.0';
export function inspect({purpose,platform}){
 return {summary:'Configured '+purpose+' target ('+platform+'). Connection not checked.'};
}
