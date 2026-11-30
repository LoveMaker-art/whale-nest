/** Compatibility filename required by 1.1.0's installation preflight.
 * Calls use sharedCall; the retired independent-call implementation is absent. */
export {sharedCall,currentCallSession} from './shared-call.mjs';
