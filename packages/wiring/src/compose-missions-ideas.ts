import type { MissionIdeaPort } from '@ethosagent/mission-runner';

type Idea = ReturnType<MissionIdeaPort['ideasForMission']>[number];

/**
 * One initiative finding as a backlog idea. `expectedEffect` and `check` are fixed text, not the
 * finding's: a finding is untrusted and these become their own body lines. `discoverFeatures`
 * (extensions/mission-runner/src/think/feature-discovery.ts) is what drafts a real effect and check.
 * Split from compose-missions.ts for its size limit.
 */
export function findingToIdea(f: {
  id: string;
  claim: string;
  sourceRef: string;
  confidence: number | string;
}): Idea {
  return {
    sourceRef: `finding:${f.id}`,
    title: f.claim.length > 120 ? `${f.claim.slice(0, 117)}...` : f.claim,
    bodyMd: `${f.claim}\n\nSource: ${f.sourceRef} (confidence ${f.confidence})`,
    expectedEffect: 'Not estimated: this idea is a raw finding, not a drafted proposal.',
    check: 'The owner reads the finding and its source before adopting.',
  };
}
