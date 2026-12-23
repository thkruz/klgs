import { defineProcedure, step } from '@klgs/mission/procedures/define';

export default defineProcedure({
  id: 'command-link-check',
  title: 'Command link check',
  purpose: 'At the start of a contact: a good signal, a command path that accepts commands, and one PING answered.',
  position: 'COMMS',
  steps: [
    step.say('Open the Comms page. If a check fails, fix it there and press retry. COP-1 is the service that numbers and repeats commands.'),
    step.check('connected', '==', true, { label: 'The craft is connected to the ground' }),
    step.check('signalLocked', '==', true, { label: 'Receiver is locked. If not, check the dish direction and the downlink frequency', onFail: 'ask' }),
    step.check('stale', '==', false, { label: 'Telemetry is current (not stale)', onFail: 'ask' }),
    step.check('commandHold', '==', false, { label: 'No command hold. CYBER lifts a hold', onFail: 'ask' }),
    step.check('commandLinkReady', '==', true, { label: 'COP-1 is active. If not: Comms page, Initiate AD; in lockout, Unlock first', onFail: 'ask' }),
    step.command({ name: 'PING' }, { label: 'PING: the craft answers', onFail: 'ask' }),
    step.say('No answer: on the Comms page check lockout and retransmit, then Unlock or Set V(R) (tell the craft the next frame number).'),
    step.confirm('Comms page: signal margin is above 0 dB (or the link is a cable) and nothing keeps being sent again. Report GO?'),
  ],
});
