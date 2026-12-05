import type { VerifierSpecWire } from '@ethosagent/web-contracts';
import { useNavigate } from 'react-router-dom';
import { useGoalCreate } from './api/mutations';

/** What the goal-intake modal's "configured run" hands back. */
export interface GoalConfiguredRun {
  goalText: string;
  checks: Array<{ description: string; command?: string }>;
  rubric: Array<{ description: string; weight: number }>;
  boundaries: string;
  costLimit: number;
  trials: number;
  maxToolCallsPerTurn: number;
  maxIdenticalToolCalls: number;
  maxRecoveryAttempts: number;
  allowDangerousToolCalls: boolean;
  verify?: false;
  verifierSpec?: VerifierSpecWire;
}

// The goal-intake modal's two submit paths (quick start, configured run), pulled out of
// `pages/Chat.tsx`: each closes the modal, creates the goal and opens its page.
export function useGoalIntakeActions(personalityId: string, closeIntake: () => void) {
  const navigate = useNavigate();
  const createGoal = useGoalCreate();

  const quickStart = async (goalText: string) => {
    closeIntake();
    const { goal } = await createGoal.mutateAsync({ personalityId, goalText });
    navigate(`/goals/${goal.id}`);
  };

  const configuredRun = async (config: GoalConfiguredRun) => {
    closeIntake();
    const goalText = config.boundaries.trim()
      ? `${config.goalText}\n\nBoundaries: ${config.boundaries.trim()}`
      : config.goalText;
    const { goal } = await createGoal.mutateAsync({
      personalityId,
      goalText,
      // A creator spec replaces the criteria: the two are never sent together (the server refuses both).
      ...(config.verifierSpec
        ? { verifierSpec: config.verifierSpec }
        : { acceptanceCriteria: { checks: config.checks, rubric: config.rubric } }),
      ...(config.verify === false ? { verify: false } : {}),
      maxAttempts: config.trials,
      maxCostUsd: config.costLimit,
      maxToolCallsPerTurn: config.maxToolCallsPerTurn,
      maxIdenticalToolCalls: config.maxIdenticalToolCalls,
      maxRecoveryAttempts: config.maxRecoveryAttempts,
      allowDangerousToolCalls: config.allowDangerousToolCalls,
    });
    navigate(`/goals/${goal.id}`);
  };

  return { quickStart, configuredRun };
}
