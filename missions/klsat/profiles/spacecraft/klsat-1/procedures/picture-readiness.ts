import { defineProcedure, step } from '@klgs/mission/procedures/define';

export default defineProcedure({
  id: 'picture-readiness',
  title: 'Picture readiness check',
  purpose: 'Before a picture: the craft is awake, the camera open and pointed, there is light and room to store it.',
  position: 'PAYLOAD',
  steps: [
    step.say('Open the Payload page. Every check below must be good before CAPTURE.'),
    step.check('stale', '==', false, { label: 'Telemetry is current (not stale)' }),
    step.check('mode', '==', 'NOMINAL', { label: 'Craft is in NOMINAL mode', onFail: 'ask' }),
    step.check('captureState', '!=', 'CAPTURING', { label: 'Camera is not already taking a picture', onFail: 'ask' }),
    step.check('cameraCover', '==', 'OPEN', { label: 'Camera cover is OPEN. No value means the craft reports no cover', onFail: 'ask' }),
    step.check('attitudeControl', '==', 'NADIR_POINTING', { label: 'Camera faces Earth (NADIR_POINTING). If not, ask FLIGHT to point', onFail: 'ask' }),
    step.check('sun', '==', 'SUNLIT', { label: 'Craft is in sunlight. This is a hint only: the ground below may be dark', onFail: 'ask' }),
    step.checkLimits(['REC_DEPTH', 'BATT_SOC'], { label: 'Recorder has room and battery charge is good', onFail: 'ask' }),
    step.check('transferRunning', '==', false, { label: 'No picture transfer is running', onFail: 'ask' }),
    step.confirm('Payload page: the last picture you need is already on the ground. Ready to capture?'),
  ],
});
