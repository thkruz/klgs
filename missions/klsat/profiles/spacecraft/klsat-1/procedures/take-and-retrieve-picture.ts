import { defineProcedure, step } from '@klgs/mission/procedures/define';

export default defineProcedure({
  id: 'take-and-retrieve-picture',
  title: 'Take and retrieve a picture',
  purpose: 'Take one picture, wait until it is stored on board, list the pictures and download the newest one.',
  position: 'PAYLOAD',
  steps: [
    step.say('Take and retrieve a picture. The craft must be in NOMINAL mode; use Safe-mode recovery first if it is not.'),
    step.check('connected', '==', true, { label: 'Craft is connected to the ground' }),
    step.check('canCommand', '==', true, { label: 'The ground may send commands now' }),
    step.check('mode', '==', 'NOMINAL', { label: 'Craft is in NOMINAL (CAPTURE needs it)' }),
    step.check('captureState', '!=', 'CAPTURING', { label: 'The camera is not busy' }),
    step.command({ name: 'CAPTURE' }),
    step.waitFor('captureState', '==', 'STORED', 30, { label: 'Wait for the picture to be stored on board' }),
    step.wait(2, { label: 'Let the next housekeeping frame report the new image' }),
    step.command({ name: 'LIST_IMAGES' }),
    step.waitFor('lastImageId', '>', 0, 15, { label: 'Craft reports at least one stored image' }),
    step.command({ name: 'GET_IMAGE', imageId: { fromTelemetry: 'lastImageId' } }, { label: 'GET_IMAGE: download the newest picture', timeoutS: 60 }),
    step.say('The picture is in the Payload tab once its CRC-32 check passes.'),
  ],
});
