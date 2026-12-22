import { validateProcedures as validate } from '@klgs/mission/procedures/define';
import type { EnumTable, ValidateContext } from '@klgs/mission/procedures/define';
import type { Procedure } from '@klgs/mission/procedures/types';
import dictionary from '../protocol/dictionary.json';

/** The values the KLSAT dictionary allows for the enum fields a procedure reads. */
export const PROCEDURE_ENUMS: EnumTable = dictionary.enums;

/** Validates a catalogue against the KLSAT dictionary. Returns every problem found. */
export const validateProcedures = (list: Procedure[], ctx: ValidateContext): string[] => validate(list, { enums: PROCEDURE_ENUMS, ...ctx });
