import { errorResponse } from '../lib/entitlements.js'

export function registerTrainingRoutes(app, { training }) {
  const run = (task) => async (req, res) => {
    try {
      return res.json(await task(req))
    } catch (error) {
      const result = errorResponse(
        error,
        'Your practice tools could not load. Please retry.',
      )
      return res.status(result.status).json(result.body)
    }
  }
  app.get('/insights/pattern', run(training.pattern))
  for (const [path, task] of Object.entries({
    '/training/reports': training.reports,
    '/training/roadmap': training.roadmap,
    '/training/roadmap/start': training.startRoadmap,
    '/training/ranks': training.ranks,
    '/training/ranks/select': training.selectRank,
    '/training/releases': training.releases,
    '/training/preferences': training.updatePreferences,
  }))
    app.post(path, run(task))
}
