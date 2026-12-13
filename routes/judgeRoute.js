export function registerJudgeRoute(app, { callJudgeLLM, sessions }) {
  app.post('/judge', async (req, res) => {
    if (sessions)
      return res
        .status(410)
        .json({ error: 'Use /finalize-session with a saved session ID.' })
    const body = req.body ?? {}
    if (!Array.isArray(body.messages))
      return res.status(400).json({ error: 'messages must be an array' })
    try {
      return res.json(
        await callJudgeLLM({
          scenario: body.scenario,
          character: body.character,
          messages: body.messages,
          userProfile: body.userProfile,
          sessionContext: body.sessionContext ?? {},
        }),
      )
    } catch {
      return res
        .status(503)
        .json({ error: 'Assessment temporarily unavailable' })
    }
  })
}
