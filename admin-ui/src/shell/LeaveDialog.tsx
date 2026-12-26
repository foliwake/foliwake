// The one question before unsaved work is left (leave-guard.ts).
import { leaveGuard, useLeaveQuestion, useTabGuard } from './leave-guard';

import { Modal } from '@/components/modal';
import { Button } from '@/components/ui/button';

export function LeaveDialog() {
  useTabGuard(leaveGuard);
  const question = useLeaveQuestion(leaveGuard);
  if (question === null) return null;
  return (
    <Modal
      title="Leave without saving?"
      onClose={question.stay}
      testId="leave-dialog"
      initialFocus="[data-stay]"
      footer={
        <>
          <Button type="button" variant="outline" onClick={question.proceed}>
            Leave
          </Button>
          <Button type="button" data-stay onClick={question.stay}>
            Stay here
          </Button>
        </>
      }
    >
      {question.texts.map((text) => (
        <p key={text}>{text}</p>
      ))}
    </Modal>
  );
}
