import { defineProcedure, step } from '@klgs/mission/procedures/define';

export default defineProcedure({
  id: 'after-contact-review',
  title: 'After-contact review',
  purpose: 'Once the contact is over: what was done, what is still open and what to carry to the next contact.',
  position: 'ANALYSIS',
  steps: [
    step.say('Review the contact that just ended. Write down anything that is open.'),
    step.check('contact', '!=', 'YES', { label: 'The craft is out of contact now. After a dropout the contact can go on: check its end time', onFail: 'ask' }),
    step.check('transferRunning', '==', false, { label: 'No picture is still on its way down', onFail: 'ask' }),
    step.check('incompletePictures', '==', 0, { label: 'No picture is left incomplete. If one is, tell PAYLOAD. No value: the ground has no picture data', onFail: 'ask' }),
    step.check('queuedCommands', '==', 0, { label: 'No command is still waiting in the queue', onFail: 'ask' }),
    step.confirm('Overview page, command timeline: every command is completed, or you noted why not?'),
    step.confirm('Analysis page: battery charge and temperature over the contact show no unexplained drop or rise?'),
    step.confirm('Procedure reports: each failed or skipped step has an explanation?'),
    step.say('Tell FLIGHT the open items for the next contact.'),
  ],
});
