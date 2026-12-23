import { describe, expect, it } from 'vitest';
import { FIELD_NAMES, defineProcedure, step, validateProcedures } from '../src/procedures/define';
import type { EnumTable } from '../src/procedures/define';

const enums: EnumTable = {
  mode: { 0: 'REST', 1: 'WORK' }, linkMode: { 0: 'OPEN' }, contact: { 0: 'NO', 1: 'YES' }, sun: { 1: 'LIT' }, captureState: { 0: 'IDLE' },
};
const check = (field: string, value: string) => [defineProcedure({ id: 'p', title: 'P', purpose: 'test', position: 'FLIGHT', steps: [step.check(field, '==', value)] })];

describe('enum values in a procedure', () => {
  it('come from the table of the mission', () => {
    expect(validateProcedures(check('mode', 'WORK'), { mnemonics: new Set(), enums })).toEqual([]);
    expect(validateProcedures(check('mode', 'NOMINAL'), { mnemonics: new Set(), enums })).toEqual(['procedure p step 1: mode is never "NOMINAL" (allowed: REST, WORK)']);
  });
  it('contact can also be NO SIGNAL, which the ground reports itself', () => {
    expect(validateProcedures(check('contact', 'NO SIGNAL'), { mnemonics: new Set(), enums })).toEqual([]);
  });
  it('are not checked without a table, but the field names still are', () => {
    expect(validateProcedures(check('mode', 'ANYTHING'), { mnemonics: new Set() })).toEqual([]);
    expect(validateProcedures(check('mood', 'ANYTHING'), { mnemonics: new Set() })).toHaveLength(1);
    expect(FIELD_NAMES).toEqual(['mode', 'linkMode', 'contact', 'sun', 'captureState', 'heater', 'cameraCover', 'attitudeControl',
      'connected', 'stale', 'canCommand', 'signalLocked', 'commandLinkReady', 'commandHold', 'scheduleKnown', 'transferRunning',
      'securityProblem', 'securityAlarm', 'securityBadMac', 'securityBadSequence', 'securityAssociationOk',
      'imageCount', 'lastImageId', 'recorderDepth', 'queuedCommands', 'incompletePictures', 'incompleteImageId', 'unknownSenders']);
  });
});
