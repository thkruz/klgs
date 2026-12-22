import { defineProcedure, step } from '@klgs/mission/procedures/define';

export default defineProcedure({
  id: 'power-save',
  title: 'Enter and leave power save',
  purpose: 'Put the craft to sleep between passes to save battery, then wake it at the next contact.',
  position: 'EPS',
  steps: [
    step.say('Enter power save. The craft goes quiet between contacts and wakes only for the pass.'),
    step.check('connected', '==', true, { label: 'Craft is connected to the ground' }),
    step.check('canCommand', '==', true, { label: 'The ground may send commands now' }),
    step.check('mode', '==', 'NOMINAL', { label: 'Craft is in NOMINAL', onFail: 'ask' }),
    step.confirm('You will not see live telemetry until the next contact. Continue to enter POWER_SAVE.'),
    step.command({ name: 'SET_MODE', mode: 2, engineeringIntervalS: 10 }, { label: 'SET_MODE POWER_SAVE (samples every 10 s)' }),
    step.waitFor('mode', '==', 'POWER_SAVE', 30, { label: 'Craft reports POWER_SAVE', onFail: 'ask' }),
    step.say('Power save is on. Wait for the next contact, then continue to leave it.'),
    step.waitFor('canCommand', '==', true, 1800, { label: 'Wait for contact (commands possible again)', onFail: 'ask' }),
    step.command({ name: 'SET_MODE', mode: 1 }, { label: 'SET_MODE NOMINAL: wake the craft' }),
    step.waitFor('mode', '==', 'NOMINAL', 30, { label: 'Craft reports NOMINAL' }),
    step.checkLimits(['BATT_SOC', 'BATT_V', 'BATT_T'], { label: 'Battery is inside its limits after waking', onFail: 'ask' }),
  ],
});
