import { defineProcedure, step } from '@klgs/mission/procedures/define';

export default defineProcedure({
  id: 'contact-close-out',
  title: 'End of contact close-out',
  purpose: 'Leave the craft safe before the contact ends: healthy, idle, nothing still on its way and the schedule known.',
  position: 'FLIGHT',
  steps: [
    step.say('Close out before loss of signal (the end of the contact). Ask each position whether it has finished.'),
    step.check('stale', '==', false, { label: 'Telemetry is current (not stale)' }),
    step.check('mode', '!=', 'SAFE', { label: 'Mode is not SAFE. If it is, run Recover from SAFE first', onFail: 'ask' }),
    step.checkLimits(['BATT_SOC', 'BATT_V', 'BATT_T', 'EPS_LOAD'], { label: 'Power page: battery and load are inside their limits', onFail: 'ask' }),
    step.check('transferRunning', '==', false, { label: 'No picture is still on its way down', onFail: 'ask' }),
    step.check('captureState', '!=', 'CAPTURING', { label: 'Camera is idle (not taking a picture)', onFail: 'ask' }),
    step.check('queuedCommands', '==', 0, { label: 'Command queue is empty (queued commands would go out next contact)', onFail: 'ask' }),
    step.check('commandHold', '==', false, { label: 'No command hold is left in force', onFail: 'ask' }),
    step.check('scheduleKnown', '==', true, { label: 'The craft has a schedule, so the next contact is known', onFail: 'ask' }),
    step.confirm('Overview page: note the next event and its time. All positions are done. Close the contact?'),
  ],
});
