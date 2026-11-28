ALTER TABLE workflow_executions DROP CONSTRAINT workflow_executions_status_check;
ALTER TABLE workflow_executions ADD CONSTRAINT workflow_executions_status_check CHECK (
  status IN ('pending_submission','submission_unknown','submitted','running',
    'continuation_required','authorization_expired','completed','failed','cancelled','not_implemented')
);
