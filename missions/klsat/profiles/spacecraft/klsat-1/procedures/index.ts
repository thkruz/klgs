import type { Procedure } from '@klgs/mission/procedures/types';
import passStartCheckout from './pass-start-checkout';
import takeAndRetrievePicture from './take-and-retrieve-picture';
import powerSave from './power-save';
import safeRecovery from './safe-recovery';

import contactCloseOut from './contact-close-out';
import batteryCheck from './battery-check';
import commandLinkCheck from './command-link-check';
import pictureReadiness from './picture-readiness';
import restOfPicture from './rest-of-picture';
import linkSecurityCheck from './link-security-check';
import afterContactReview from './after-contact-review';

/** Every procedure of KLSAT-1 and KLSAT-2, in the order the console lists them. Validated when the ground server starts. */
export const PROCEDURES: Procedure[] = [passStartCheckout, takeAndRetrievePicture, powerSave, safeRecovery,
  contactCloseOut, batteryCheck, commandLinkCheck, pictureReadiness, restOfPicture, linkSecurityCheck, afterContactReview];
