import { defineProcedure, step } from '@klgs/mission/procedures/define';

export default defineProcedure({
  id: 'pass-start-checkout',
  title: 'Pass start checkout',
  purpose: 'Confirm the link, the mode and the battery before anything else is commanded in a pass.',
  position: 'FLIGHT',
  steps: [
    step.say('Pass start checkout. Check the contact lamp and the Flight board before you begin.'),
    step.check('connected', '==', true, { label: 'Craft is connected to the ground' }),
    step.check('stale', '==', false, { label: 'Telemetry is current (not stale)' }),
    step.check('canCommand', '==', true, { label: 'The ground may send commands now (contact or ENGINEERING link)' }),
    step.command({ name: 'PING' }, { label: 'PING: the craft answers' }),
    step.check('mode', '!=', 'POWER_SAVE', { label: 'Craft is awake (not in POWER_SAVE)', onFail: 'ask' }),
    step.checkLimits(['BATT_SOC', 'BATT_V', 'BATT_T', 'EPS_LOAD'], { label: 'Battery and load are inside their limits', onFail: 'ask' }),
    step.check('BATT_SOC', '>', 20, { label: 'Battery charge is above 20 %', onFail: 'ask' }),
    step.confirm('Power, Comms and Payload reported GO on the board. Continue to start the pass.'),
  ],
});
