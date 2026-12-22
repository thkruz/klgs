import { defineProcedure, step } from '@klgs/mission/procedures/define';

export default defineProcedure({
  id: 'safe-recovery',
  title: 'Safe-mode recovery to NOMINAL',
  purpose: 'Bring the craft from SAFE back to NOMINAL once the battery and load are inside their limits.',
  position: 'FLIGHT',
  steps: [
    step.say('Safe-mode recovery. Find out why the craft is in SAFE before you leave it.'),
    step.check('connected', '==', true, { label: 'Craft is connected to the ground' }),
    step.check('canCommand', '==', true, { label: 'The ground may send commands now' }),
    step.check('mode', '==', 'SAFE', { label: 'Craft is in SAFE' }),
    step.checkLimits(['BATT_SOC', 'BATT_V', 'BATT_T', 'EPS_LOAD'], { label: 'Battery and load are inside their limits' }),
    step.check('BATT_SOC', '>', 30, { label: 'Battery charge is above 30 %' }),
    step.confirm('The cause of SAFE is understood and Power reports GO. Continue to command NOMINAL.'),
    step.command({ name: 'SET_MODE', mode: 1 }, { label: 'SET_MODE NOMINAL' }),
    step.waitFor('mode', '==', 'NOMINAL', 30, { label: 'Craft reports NOMINAL' }),
    step.check('captureState', '!=', 'FAILED', { label: 'The camera has no failed capture', onFail: 'ask' }),
    step.say('The craft is NOMINAL: scheduled captures run again.'),
  ],
});
