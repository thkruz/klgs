import { defineProcedure, step } from '@klgs/mission/procedures/define';

export default defineProcedure({
  id: 'rest-of-picture',
  title: 'Get the rest of a picture',
  purpose: 'After a lost contact: ask again for a picture that stopped with parts missing.',
  position: 'PAYLOAD',
  steps: [
    step.say('Open the Payload page. A picture marked incomplete stopped before all its parts arrived.'),
    step.check('stale', '==', false, { label: 'Telemetry is current (not stale)' }),
    step.check('canCommand', '==', true, { label: 'The ground may send commands now' }),
    step.check('transferRunning', '==', false, { label: 'No transfer is running. A running one needs no new request' }),
    step.check('incompletePictures', '>', 0, { label: 'At least one picture is incomplete' }),
    step.command({ name: 'GET_IMAGE', imageId: { fromTelemetry: 'incompleteImageId' } }, { label: 'GET_IMAGE for the newest incomplete picture', onFail: 'ask' }),
    step.waitFor('transferRunning', '==', false, 120, { label: 'The transfer ends', onFail: 'ask' }),
    step.check('incompletePictures', '==', 0, { label: 'No picture is left incomplete. If one is, run this again', onFail: 'ask' }),
    step.confirm('Payload page: the picture is shown complete and looks right?'),
  ],
});
