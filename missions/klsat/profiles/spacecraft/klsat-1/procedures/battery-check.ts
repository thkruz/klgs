import { defineProcedure, step } from '@klgs/mission/procedures/define';

export default defineProcedure({
  id: 'battery-check',
  title: 'Battery and load check',
  purpose: 'When battery charge or temperature leaves its limits: find the load, reduce it and confirm the recovery.',
  position: 'EPS',
  steps: [
    step.say('Open the Power page. Charge below 30 % or battery temperature outside 5 to 40 degrees C needs action. Load above 3 W is high.'),
    step.check('stale', '==', false, { label: 'Telemetry is current (not stale)' }),
    step.checkLimits(['BATT_SOC', 'BATT_V', 'BATT_T', 'EPS_LOAD'], { label: 'Current limits. A failure shows which value is out', onFail: 'ask' }),
    step.check('BATT_T', '>', 5, { label: 'Battery is warm enough (above 5 degrees C) to switch its heater off. If not, leave the heater alone' }),
    step.confirm('Power page: what draws the load now (heater, camera, radio)? Continue to switch the battery heater off.'),
    step.command({ name: 'SET_EQUIPMENT', item: 1, setting: 2 }, { label: 'Heater OFF', onFail: 'ask' }),
    step.waitFor('heater', '==', 'OFF', 30, { label: 'Telemetry shows the heater OFF', onFail: 'ask' }),
    step.check('EPS_LOAD', '<=', 3, { label: 'Total load is 3 W or less', onFail: 'ask' }),
    step.wait(20, { label: 'Let the battery readings settle' }),
    step.checkLimits(['BATT_SOC', 'BATT_V', 'BATT_T', 'EPS_LOAD'], { label: 'Recovery: battery and load are back inside their limits', onFail: 'ask' }),
    step.say('Set the heater back to AUTO once charge recovers or the battery gets cold. If charge still falls, tell FLIGHT and consider power save.'),
  ],
});
