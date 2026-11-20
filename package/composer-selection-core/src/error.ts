import type { CoreError } from './error.types.js'
export function invalid(operation:string,message:string,data:unknown[]=[]):CoreError {
 return {source:'composer_selection_core',operation,type:'validation_error',message,data,causes:[]}
}
