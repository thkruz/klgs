import type { Procedure } from '@klgs/mission/procedures/types';
import passStartCheckout from './pass-start-checkout';
import takeAndRetrievePicture from './take-and-retrieve-picture';
import powerSave from './power-save';
import safeRecovery from './safe-recovery';

/** Every procedure of KLSAT-1, in the order the console lists them. Validated when the ground server starts. */
export const PROCEDURES: Procedure[] = [passStartCheckout, takeAndRetrievePicture, powerSave, safeRecovery];
