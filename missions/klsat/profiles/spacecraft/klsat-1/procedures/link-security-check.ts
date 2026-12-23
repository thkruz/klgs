import { defineProcedure, step } from '@klgs/mission/procedures/define';

export default defineProcedure({
  id: 'link-security-check',
  title: 'Link security check',
  purpose: 'At the start of a contact: the protected link works, the craft raises no alarm and accepted no command frame of somebody else.',
  position: 'CYBER',
  steps: [
    step.say('Open the Security page. An association is the agreed key and frame counter that protect the link.'),
    step.check('connected', '==', true, { label: 'The craft is connected to the ground' }),
    step.check('stale', '==', false, { label: 'Telemetry is current (not stale)' }),
    step.check('commandHold', '==', false, { label: 'No command hold is in force, or you know why it is', onFail: 'ask' }),
    step.check('securityProblem', '==', false, { label: 'The ground reports no link security problem', onFail: 'ask' }),
    step.check('securityAssociationOk', '==', true, { label: 'The associations for commands, SAFE and telemetry work on both sides', onFail: 'ask' }),
    step.check('securityAlarm', '==', false, { label: 'Security report from the craft: no alarm since the last alarm reset', onFail: 'ask' }),
    step.check('securityBadMac', '==', false, { label: 'The last command frame passed its authenticity code (no bad MAC). This is about the last frame only. No value: ask FLIGHT for a PING', onFail: 'ask' }),
    step.check('securityBadSequence', '==', false, { label: 'The last command frame had a good sequence number. This is about the last frame only', onFail: 'ask' }),
    step.check('unknownSenders', '==', 0, { label: 'The ground saw no command frame from an unknown sender. If it did, open an incident', onFail: 'ask' }),
    step.confirm('Security page: compare the last report with the number of its association. The report has only the low 8 bits (the remainder after division by 256). Do they match? If not, frames were lost or are on their way, or somebody else has the key: ask FLIGHT for a PING and compare again. After an answered PING they must match.'),
    step.confirm('Security log: no unexplained refused command or key change? If there is one, open an incident and consider a command hold.'),
  ],
});
