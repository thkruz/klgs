/** Procedure types shared by the profile files, the runner and the console. JSON only (the view parts travel to the browser). */
import type { Role, ConsolePosition } from '../api';

/** Command of a step, same shape as a console command message without its type and confirmation. */
export type StepCommandName = 'PING' | 'CAPTURE' | 'LIST_IMAGES' | 'SET_MODE' | 'GET_IMAGE' | 'SET_GPS' | 'SET_POINTING' | 'SET_EQUIPMENT';
/** An argument is a number or boolean, or a telemetry field read when the step runs (for example the newest image id). */
export type ArgValue = number | boolean | { fromTelemetry: string };
export interface StepCommand { name: StepCommandName; mode?: 0 | 1 | 2; engineeringIntervalS?: number; imageId?: ArgValue; gpsReceiver?: boolean; gpsReal?: boolean; pointing?: 0 | 1 | 2; item?: number; setting?: number }

export type CompareOp = '==' | '!=' | '<' | '>' | '<=' | '>=' | 'between';
/** A telemetry condition: ref is a field name (mode, contact, captureState, ...) or a Systems mnemonic (BATT_SOC, ...). */
export interface Condition { ref: string; op: CompareOp; value: number | string | boolean | [number, number] }

export type OnFail = 'stop' | 'ask' | 'continue';
interface StepBase { /** Short label shown in the step list; defaults to a text built from the step. */ label?: string; onFail?: OnFail }
export type Step =
  | (StepBase & { kind: 'say'; text: string })
  | (StepBase & { kind: 'command'; command: StepCommand; /** seconds to wait for COMPLETED (default 20 since the last part of the answer) */ timeoutS?: number })
  | (StepBase & { kind: 'waitFor'; when: Condition; /** seconds (default 30) */ timeoutS?: number })
  | (StepBase & { kind: 'check'; when: Condition })
  | (StepBase & { kind: 'checkLimits'; mnemonics: string[] })
  | (StepBase & { kind: 'confirm'; question?: string })
  | (StepBase & { kind: 'wait'; seconds: number });
export type StepKind = Step['kind'];

export interface Procedure {
  id: string;
  title: string;
  purpose: string;
  /** Console position that normally flies it. */
  position: ConsolePosition;
  steps: Step[];
}

export type RunState = 'running' | 'paused' | 'waiting-operator' | 'failed' | 'completed' | 'aborted';
export type StepResult = 'pending' | 'running' | 'passed' | 'failed' | 'skipped';
export type RunAction = 'start' | 'pause' | 'resume' | 'step' | 'retry' | 'skip' | 'abort' | 'continue' | 'confirm' | 'dismiss';

/** What a console shows of one step. */
export interface StepView {
  n: number;
  kind: StepKind;
  label: string;
  result: StepResult;
  /** Condition text for waitFor and check, for example "BATT_SOC > 40". */
  condition: string | null;
  /** The telemetry value seen (live while waiting), or the last value seen when the step ended. */
  seen: string | null;
  /** Seconds left before a waitFor, command or wait step times out; null when not running or no limit. */
  countdownS: number | null;
  detail: string | null;
  commandIds: number[];
  durationMs: number | null;
  attempts: number;
}

export interface Prompt {
  kind: 'confirm' | 'hazard' | 'ask-fail';
  text: string;
  /** Word to type for a hazardous command. */
  word?: string;
}

/** Who stopped a run from outside. The instructor ends every hold, FLIGHT only its own. */
export type Holder = 'FLIGHT' | 'instructor';

export interface RunView {
  runId: string;
  procedureId: string;
  title: string;
  purpose: string;
  target: string;
  state: RunState;
  startedBy: { role: Role; position: ConsolePosition };
  startedAtMs: number;
  endedAtMs: number | null;
  /** Index (0 based) of the current step; steps.length at the end. */
  current: number;
  singleStep: boolean;
  /** Who holds it from outside. */
  heldBy: Holder | null;
  prompt: Prompt | null;
  steps: StepView[];
  reportId: string | null;
}

export interface ReportSummary { runId: string; procedureId: string; title: string; outcome: 'completed' | 'aborted'; startedBy: string; endedAtMs: number; passed: number; failed: number; skipped: number; total: number }

/** A run beside the one that a console shows. */
export interface OtherRun {
  runId: string;
  title: string;
  /** The position it belongs to. */
  position: ConsolePosition;
  state: RunState;
  /** Number (1 based) and label of the current step, and how many steps there are. */
  step: number;
  steps: number;
  label: string;
  /** Set while FLIGHT or the instructor holds it. Only then can it be let go on from outside. */
  heldBy: Holder | null;
}

/** In the view sent to a console: the run of its own position, and every other active run that it may see in the order of their starts. */
export interface ProcedureView { run: RunView | null; others: OtherRun[]; reports: ReportSummary[] }

/** What the catalogue endpoint returns for the console. */
export interface ProcedureCatalogEntry { id: string; title: string; purpose: string; position: ConsolePosition; steps: { n: number; kind: StepKind; label: string; condition: string | null }[] }

export interface ReportStep {
  n: number; kind: StepKind; label: string; result: StepResult; attempts: number; startedAtMs: number | null; endedAtMs: number | null; durationMs: number | null;
  condition: string | null; seen: string | null; detail: string | null;
  commands: { commandId: number; text: string; finalStage: string }[];
}
export interface Report {
  runId: string; procedureId: string; title: string; purpose: string; target: string; outcome: 'completed' | 'aborted';
  startedBy: { role: Role; position: ConsolePosition }; startedAtMs: number; endedAtMs: number; durationMs: number;
  startedIso: string; endedIso: string; singleStep: boolean; steps: ReportStep[];
}
