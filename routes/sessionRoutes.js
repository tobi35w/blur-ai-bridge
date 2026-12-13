import { errorResponse } from '../lib/entitlements.js'

export function registerSessionRoutes(app, { sessions }) {
  const run = (task) => async (req, res) => {
    try {
      return res.json(await task(req))
    } catch (error) {
      const result = errorResponse(error, 'This conversation could not be saved. Please retry.')
      return res.status(result.status).json(result.body)
    }
  }
  app.post(
    '/simulation/start',
    run(async (req) => {
      const session = await sessions.start(req)
      return {
        session,
        session_id: session.id,
        scenario_id: session.scenario_id,
        character_id: session.character_id,
      }
    }),
  )
  app.post(
    '/simulation/session',
    run((req) => sessions.read(req, req.body?.sessionId)),
  )
  app.post(
    '/simulation/finish',
    run((req) => sessions.finish(req)),
  )
  app.post(
    '/simulation/usage',
    run((req) => sessions.usage(req)),
  )
}
