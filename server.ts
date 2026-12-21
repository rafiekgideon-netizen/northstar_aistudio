import 'dotenv/config'
import express, { type Request as ExpressReq, type Response as ExpressRes } from 'express'
import path from 'node:path'
import fs from 'node:fs'
import { serve as servePlanner } from './backend/server/api.ts'
import { authRequest, plannerSession } from './backend/server/session.ts'
import { privateStorage, runtimePool } from './backend/server/storage.ts'
import { parseMode, runNodeAI } from './backend/server/node-ai.ts'

const isProd = process.env.NODE_ENV === 'production'
const port = Number(process.env.PORT || 3000)

function buildOrigin(req: ExpressReq): string {
  const configured = process.env.NORTHSTAR_ORIGIN
  if (configured) return configured.replace(/\/$/, '')
  const protoHeader = req.headers['x-forwarded-proto']
  const proto = typeof protoHeader === 'string' ? protoHeader.split(',')[0].trim() : req.protocol || 'http'
  const hostHeader = req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${port}`
  const host = typeof hostHeader === 'string' ? hostHeader.split(',')[0].trim() : `127.0.0.1:${port}`
  return `${proto}://${host}`
}

async function toWebRequest(req: ExpressReq, maxBytes: number): Promise<Request> {
  const origin = buildOrigin(req)
  const url = `${origin}${req.originalUrl}`
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item)
    } else {
      headers.set(k, v)
    }
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
  let body: BodyInit | undefined
  if (hasBody) {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        throw Object.assign(new Error('Request body too large'), { status: 413 })
      }
      chunks.push(buf)
    }
    body = Buffer.concat(chunks)
  }
  return new Request(url, {
    method: req.method,
    headers,
    body,
  })
}

async function sendWebResponse(webRes: Response, res: ExpressRes) {
  res.status(webRes.status)
  const setCookies = typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : []
  webRes.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') return
    res.setHeader(key, value)
  })
  if (setCookies.length) {
    res.setHeader('Set-Cookie', setCookies)
  }
  const buf = Buffer.from(await webRes.arrayBuffer())
  res.send(buf)
}

async function createApp() {
  const app = express()
  app.set('trust proxy', 1)

  // Non-sensitive runtime capability probe
  app.get('/api/status', (_req, res) => {
    const cloudConfigured =
      process.env.NORTHSTAR_CLOUD_ENABLED === 'true' &&
      Boolean(
        process.env.SUPABASE_URL &&
          process.env.SUPABASE_PUBLISHABLE_KEY &&
          process.env.NORTHSTAR_DB_POOL_URL &&
          process.env.NORTHSTAR_OWNER_ID &&
          process.env.NORTHSTAR_OWNER_EMAIL,
      )
    res.setHeader('Cache-Control', 'no-store')
    res.json({
      ok: true,
      ai: Boolean(process.env.GEMINI_API_KEY),
      cloud: cloudConfigured,
    })
  })

  // Existing Supabase Auth route (raw body forwarded untouched)
  app.post('/api/auth', async (req, res) => {
    try {
      const webReq = await toWebRequest(req, 64 * 1024)
      const webRes = await authRequest(webReq)
      await sendWebResponse(webRes, res)
    } catch (err: unknown) {
      const status = typeof (err as { status?: number })?.status === 'number' ? (err as { status: number }).status : 503
      res.status(status).json({ ok: false })
    }
  })

  // Existing Supabase Postgres sync + private media route (raw body forwarded untouched)
  app.all('/api/planner', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.status(405).json({ ok: false })
      return
    }
    try {
      const webReq = await toWebRequest(req, 2 * 1024 * 1024)
      const webRes = await servePlanner(webReq, {
        session: plannerSession,
        database: ({ db }) => runtimePool(db),
        storage: privateStorage,
      })
      await sendWebResponse(webRes, res)
    } catch (err: unknown) {
      const status = typeof (err as { status?: number })?.status === 'number' ? (err as { status: number }).status : 503
      res.status(status).json({ ok: false })
    }
  })

  // Server-side Gemini AI router for NODE, Daily Brief studio, Triage, Capture, Scheduling, Budget & Coaching
  app.post('/api/node', express.json({ limit: '96kb' }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    if (!process.env.GEMINI_API_KEY) {
      res.status(503).json({
        ok: false,
        error: 'Live AI is unavailable because GEMINI_API_KEY is not configured in Settings > Secrets.',
      })
      return
    }
    const body = req.body as {
      mode?: unknown
      query?: unknown
      context?: unknown
      preferences?: unknown
    } | undefined
    const mode = parseMode(body?.mode)
    const query = typeof body?.query === 'string' ? body.query.trim().slice(0, 1600) : ''
    if ((mode === 'ask' || mode === 'quick_capture') && !query) {
      res.status(400).json({ ok: false, error: 'Please enter a question or command.' })
      return
    }
    const context = body?.context && typeof body.context === 'object' ? (body.context as Record<string, unknown>) : {}
    const preferences =
      body?.preferences && typeof body.preferences === 'object'
        ? (body.preferences as Record<string, unknown>)
        : undefined

    try {
      const payload = await runNodeAI({ mode, query, context, preferences })
      res.json(payload)
    } catch (err: unknown) {
      const status = typeof (err as { status?: number })?.status === 'number' ? (err as { status: number }).status : 502
      const safeStatus = status === 400 || status === 403 || status === 429 ? status : 502
      const msg =
        safeStatus === 429
          ? 'AI rate limit reached. Please wait a moment and try again.'
          : safeStatus === 403 || safeStatus === 400
            ? 'Please check the attached API key in Settings > Secrets.'
            : 'Unable to reach live AI right now. Your local planner commands remain available.'
      res.status(safeStatus).json({ ok: false, error: msg })
    }
  })

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite')
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    })
    app.use(vite.middlewares)
  } else {
    const distDir = path.resolve(import.meta.dirname, 'dist')
    app.use(express.static(distDir))
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ ok: false })
        return
      }
      const indexFile = path.join(distDir, 'index.html')
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile)
      } else {
        res.status(503).send('Build output not found.')
      }
    })
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`NORTHSTAR 27 server listening on http://0.0.0.0:${port}`)
  })
}

createApp().catch((err) => {
  console.error('Failed to start server:', err)
  process.exit(1)
})
