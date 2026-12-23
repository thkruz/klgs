import { defineProcedure, step } from '@klgs/mission/procedures/define';

export default defineProcedure({
  id: 'link-security-check',
  title: 'Link security check',
  purpose: 'At the start of a contact: the protected link works, the craft raises no alarm and the frame numbers agree.',
  position: 'CYBER',
  steps: [
    step.say('Open the Security page. An association is the agreed key and frame counter that protect the link.'),
    step.check('commandHold', '==', false, { label: 'No command hold is in force, or you know why it is', onFail: 'ask' }),
    step.check('securityProblem', '==', false, { label: 'The ground reports no link security problem', onFail: 'ask' }),
    step.check('securityAssociationOk', '==', true, { label: 'The association in use is operational', onFail: 'ask' }),
    step.check('securityAlarm', '==', false, { label: 'Security report from the craft: no alarm', onFail: 'ask' }),
    step.check('securityBadMac', '==', false, { label: 'No frame failed its authenticity code (bad MAC)', onFail: 'ask' }),
    step.check('securityBadSequence', '==', false, { label: 'No frame had a wrong sequence number', onFail: 'ask' }),
    step.confirm('Security page: the sequence number in the last report is close to the one of the association in use, and not behind it?'),
    step.confirm('Security log: no unexplained refused command or key change? If there is one, open an incident and consider a command hold.'),
  ],
});
