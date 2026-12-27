/** A valid transition still requires current authority, the original lease and revision. */
export { AI_TASK_TRANSITIONS_DRAFT, type AiTaskTransitionStateDraft, evaluateAiTaskTransitionDraft,
  evaluateAiTaskAdmissionTransitionDraft, evaluateAiTaskConfirmationTransitionDraft,
  evaluateAiStepTransitionDraft, matchesAiRunLeaseDraft, isAiTaskEventPageConsistentDraft }
  from '@rental-os/ai-native-server/task-transitions';
