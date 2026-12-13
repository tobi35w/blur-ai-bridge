// Product vocabulary and practice targets shared by the independently deployed app and bridge.
export const TRAINING_SKILLS = Object.freeze({
  clarity: {
    label: 'Clarity',
    action: 'State the main point, then add the detail needed to act on it.',
    tags: ['work', 'communication', 'requests'],
    scene: 'asking-for-help',
  },
  confidence: {
    label: 'Confidence',
    action:
      'State a preference, request or boundary without taking the other person’s choice away.',
    tags: ['boundaries', 'confidence', 'negotiation'],
    scene: 'cancelling-plans',
  },
  composure: {
    label: 'Composure',
    action:
      'Address the disagreement directly and hold a workable boundary under pressure.',
    tags: ['conflict', 'repair', 'accountability', 'negotiation'],
    scene: 'repairing-trust',
  },
  social_calibration: {
    label: 'Social calibration',
    action:
      'Respond to the other person’s actual concern and respect the limits they state.',
    tags: ['listening', 'friendship', 'trust'],
    scene: 'keeping-conversation-going',
  },
})
export const PRACTICE_MODES = Object.freeze({
  standard: 'Standard',
  focus: 'Focus drill',
  reality: 'Reality Mode',
})
export const ROADMAP_STAGES = Object.freeze({
  personal: [
    {
      id: 'foundation',
      title: 'Build the foundation',
      sessions: 2,
      scenes: 1,
      score: 55,
      difficulty: 'easy',
      mode: 'standard',
      guided: true,
    },
    {
      id: 'transfer',
      title: 'Use it in different situations',
      sessions: 2,
      scenes: 2,
      score: 65,
      difficulty: 'medium',
      mode: 'standard',
      guided: false,
    },
    {
      id: 'pressure',
      title: 'Hold it under pressure',
      sessions: 2,
      scenes: 2,
      score: 75,
      difficulty: 'hard',
      mode: 'standard',
      guided: false,
    },
  ],
  advanced: [
    {
      id: 'precision',
      title: 'Build precision',
      sessions: 2,
      scenes: 2,
      score: 70,
      difficulty: 'medium',
      mode: 'standard',
      guided: false,
    },
    {
      id: 'range',
      title: 'Expand your range',
      sessions: 3,
      scenes: 3,
      score: 78,
      difficulty: 'hard',
      mode: 'standard',
      guided: false,
    },
    {
      id: 'reality',
      title: 'Deliver without coaching',
      sessions: 3,
      scenes: 2,
      score: 80,
      difficulty: 'hard',
      mode: 'reality',
      guided: false,
    },
    {
      id: 'mastery',
      title: 'Sustain the standard',
      sessions: 3,
      scenes: 3,
      score: 85,
      difficulty: 'hard',
      mode: 'reality',
      guided: false,
    },
  ],
})
export const PRACTICE_RELEASES = Object.freeze([
  {
    id: 'focus_drills',
    name: 'Focus drills',
    channel: 'early_access',
    feature: 'priority_features',
    tier: 'premium',
    description: 'Ten-reply practice built around one communication skill.',
  },
  {
    id: 'pressure_shift',
    name: 'Pressure shift',
    channel: 'experimental',
    feature: 'experimental_features',
    tier: 'max',
    description:
      'The partner’s level of resistance changes during the conversation.',
  },
])

export function roadmapStages(track, focus) {
  return (ROADMAP_STAGES[track] ?? ROADMAP_STAGES.personal).map((step) => ({
    ...step,
    difficulty:
      focus === 'composure' && step.difficulty === 'easy'
        ? 'medium'
        : step.difficulty,
  }))
}
