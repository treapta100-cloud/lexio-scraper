const express = require('express')
const puppeteer = require('puppeteer-core')
const http = require('http')
const rateLimit = require('express-rate-limit')
const cron = require('node-cron')
const { createClient } = require('@supabase/supabase-js')
const ws = require('ws')
const crypto = require('crypto')

const app = express()
app.set('trust proxy', 1)
app.use(express.json({ limit: '10mb' }))

const SUPABASE_URL = process.env.SUPABASE_URL
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY

const supabase = SUPABASE_URL && SUPABASE_ANON_KEY
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { realtime: { transport: ws } })
  : null

const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
const supabaseAdmin = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      realtime: { transport: ws },
    })
  : null

// Cache abonament: evita query Supabase la fiecare request (TTL 60s)
const subscriptionCache = new Map()
const CACHE_TTL = 60 * 1000

function supabaseForUser(token) {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false },
    realtime: { transport: ws },
  })
}

async function checkSubscription(userId, token) {
  const cached = subscriptionCache.get(userId)
  if (cached && Date.now() < cached.expiresAt) return cached.status

  const sb = supabaseForUser(token)
  const { data, error } = await sb.rpc('get_subscription_status')
  if (error || !data) return null

  subscriptionCache.set(userId, { status: data, expiresAt: Date.now() + CACHE_TTL })
  return data
}

async function requireAuth(req, res, next) {
  // Admin key — bypass complet
  const adminKey = req.headers['x-admin-key']
  if (process.env.ADMIN_KEY && adminKey === process.env.ADMIN_KEY) return next()

  // Supabase JWT + verificare abonament
  const authHeader = req.headers['authorization']
  if (authHeader?.startsWith('Bearer ') && supabase) {
    const token = authHeader.slice(7)
    const { data: { user }, error } = await supabase.auth.getUser(token)
    if (!error && user) {
      const sub = await checkSubscription(user.id, token)
      if (!sub) return res.status(401).json({ error: 'Unauthorized' })
      if (sub.trial_expired && sub.plan !== 'pro' && sub.plan !== 'enterprise') {
        return res.status(403).json({ error: 'Subscription required', code: 'SUBSCRIPTION_EXPIRED' })
      }
      req.user = user
      req.subscription = sub
      return next()
    }
  }

  return res.status(401).json({ error: 'Unauthorized' })
}

// Rate limiting: max 60 req/minut per IP
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { error: 'Too many requests, please try again later.' },
})

app.use(limiter)

// Acces „Juridico Pro” activ in RevenueCat (abonament platit, perioada de gratie sau acces promotional
// acordat manual). Aceeasi regula ca /verify-subscription. true / false; null = RevenueCat indisponibil.
async function accesActivRevenueCat(userId) {
  const rcSecret = process.env.REVENUECAT_SECRET_KEY
  if (!rcSecret) return null
  try {
    const rcRes = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(userId)}`, {
      headers: { Authorization: `Bearer ${rcSecret}` },
      signal: AbortSignal.timeout(10000),
    })
    if (!rcRes.ok) return null
    const ent = (await rcRes.json())?.subscriber?.entitlements?.['Juridico Pro']
    const now = Date.now()
    return !!ent && (
      ent.expires_date == null ||
      new Date(ent.expires_date).getTime() > now ||
      (!!ent.grace_period_expires_date && new Date(ent.grace_period_expires_date).getTime() > now)
    )
  } catch {
    return null
  }
}

// RevenueCat webhook — fara requireAuth (RevenueCat nu trimite JWT de user)
app.post('/revenuecat-webhook', async (req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: 'Admin client not configured' })

  const rcSecret = process.env.REVENUECAT_WEBHOOK_SECRET
  if (rcSecret && req.headers['authorization'] !== rcSecret) {
    return res.status(401).json({ error: 'Unauthorized' })
  }

  const event = req.body?.event
  if (!event) return res.status(400).json({ error: 'No event' })

  const userId = event.original_app_user_id || event.app_user_id
  if (!userId) return res.status(400).json({ error: 'No user ID' })

  const activeTypes = ['INITIAL_PURCHASE', 'RENEWAL', 'PRODUCT_CHANGE', 'UNCANCELLATION']
  const cancelTypes = ['CANCELLATION', 'EXPIRATION', 'BILLING_ISSUE']

  try {
    if (activeTypes.includes(event.type)) {
      await supabaseAdmin.from('profiles').update({ subscription_plan: 'pro', subscription_status: 'active' }).eq('id', userId)
      subscriptionCache.delete(userId)
      console.log(`[rc-webhook] ${event.type} → pro/active pentru ${userId}`)
    } else if (cancelTypes.includes(event.type)) {
      // Retrogradam DOAR daca RevenueCat confirma ca nu mai exista niciun acces activ. Altfel:
      //  - CANCELLATION = reinnoire oprita, dar perioada platita continua;
      //  - BILLING_ISSUE = plata esuata temporar, perioada de gratie;
      //  - conturile cu acces promotional (pro manual) nu mai sunt retrogradate de abonamente de test expirate.
      const activ = await accesActivRevenueCat(userId)
      if (activ === null) {
        // RevenueCat indisponibil: nu ghicim; raspundem cu eroare si RevenueCat retrimite evenimentul
        console.error(`[rc-webhook] ${event.type} pentru ${userId}: RevenueCat indisponibil, se va reincerca`)
        return res.status(503).json({ error: 'RevenueCat indisponibil' })
      }
      if (activ) {
        console.log(`[rc-webhook] ${event.type} ignorat: acces Juridico Pro inca activ pentru ${userId}`)
      } else {
        await supabaseAdmin.from('profiles').update({ subscription_plan: 'free', subscription_status: 'inactive' }).eq('id', userId)
        subscriptionCache.delete(userId)
        console.log(`[rc-webhook] ${event.type} → free/inactive pentru ${userId}`)
      }
    } else {
      console.log(`[rc-webhook] Event ignorat: ${event.type}`)
    }
    res.json({ ok: true })
  } catch (e) {
    console.error('[rc-webhook] Eroare:', e.message)
    res.status(500).json({ error: e.message })
  }
})

// Verificare server-side a abonamentului direct cu RevenueCat REST API.
// Necesar pe iOS: cand achizitia vine prin TRANSFER/alias (anonim->identificat),
// RevenueCat NU trimite webhook -> Supabase ramane 'free'. App-ul iOS cheama acest
// endpoint dupa achizitie si la pornire ca sa sincronizeze profilul.
// IMPORTANT: definit INAINTE de app.use(requireAuth) — altfel gate-ul 403
// SUBSCRIPTION_EXPIRED ar bloca exact userii care au nevoie de verificare.
app.post('/verify-subscription', async (req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: 'Admin client not configured' })
  const rcSecret = process.env.REVENUECAT_SECRET_KEY
  if (!rcSecret) return res.status(503).json({ error: 'RevenueCat not configured' })

  const authHeader = req.headers['authorization']
  if (!authHeader?.startsWith('Bearer ') || !supabase) {
    return res.status(401).json({ error: 'Unauthorized' })
  }
  const token = authHeader.slice(7)
  const { data: { user }, error: authErr } = await supabase.auth.getUser(token)
  if (authErr || !user) return res.status(401).json({ error: 'Unauthorized' })

  try {
    const rcRes = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(user.id)}`, {
      headers: { Authorization: `Bearer ${rcSecret}` },
    })
    if (!rcRes.ok) {
      console.error(`[verify-sub] RevenueCat ${rcRes.status} pentru ${user.id}`)
      return res.status(502).json({ error: 'RevenueCat error' })
    }
    const rcData = await rcRes.json()
    const ent = rcData?.subscriber?.entitlements?.['Juridico Pro']
    const now = Date.now()
    const active = !!ent && (
      ent.expires_date == null ||
      new Date(ent.expires_date).getTime() > now ||
      (ent.grace_period_expires_date && new Date(ent.grace_period_expires_date).getTime() > now)
    )

    if (active) {
      await supabaseAdmin.from('profiles')
        .update({ subscription_plan: 'pro', subscription_status: 'active' })
        .eq('id', user.id)
      subscriptionCache.delete(user.id)
      console.log(`[verify-sub] ${user.id} -> pro/active`)
      return res.json({ pro: true })
    }

    console.log(`[verify-sub] ${user.id} -> fara entitlement activ`)
    return res.json({ pro: false })
  } catch (e) {
    console.error('[verify-sub] Eroare:', e.message)
    return res.status(500).json({ error: e.message })
  }
})

// Sign in with Apple — revocare la stergerea contului (Apple TN3194).
// Secretele vin DOAR din Railway: APPLE_TEAM_ID, APPLE_SIWA_KEY_ID, APPLE_SIWA_PRIVATE_KEY.
const APPLE_CLIENT_ID = 'ro.juridico.app'
function appleClientSecret() {
  const { APPLE_TEAM_ID, APPLE_SIWA_KEY_ID, APPLE_SIWA_PRIVATE_KEY } = process.env
  if (!APPLE_TEAM_ID || !APPLE_SIWA_KEY_ID || !APPLE_SIWA_PRIVATE_KEY) return null
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const date = b64({ alg: 'ES256', kid: APPLE_SIWA_KEY_ID }) + '.' +
    b64({ iss: APPLE_TEAM_ID, iat: now, exp: now + 300, aud: 'https://appleid.apple.com', sub: APPLE_CLIENT_ID })
  const cheie = APPLE_SIWA_PRIVATE_KEY.replace(/\\n/g, '\n')
  const semn = crypto.sign('sha256', Buffer.from(date), { key: cheie, dsaEncoding: 'ieee-p1363' }).toString('base64url')
  return date + '.' + semn
}
async function revocaApple(cod) {
  const secret = appleClientSecret()
  if (!secret) throw new Error('variabilele Apple lipsesc pe server')
  const post = (url, campuri) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: APPLE_CLIENT_ID, client_secret: secret, ...campuri }),
    signal: AbortSignal.timeout(10000),
  })
  const r1 = await post('https://appleid.apple.com/auth/token', { code: cod, grant_type: 'authorization_code' })
  const j1 = await r1.json().catch(() => ({}))
  if (!r1.ok || !j1.refresh_token) throw new Error(`token ${r1.status} ${j1.error || ''}`)
  const r2 = await post('https://appleid.apple.com/auth/revoke', { token: j1.refresh_token, token_type_hint: 'refresh_token' })
  if (!r2.ok) throw new Error(`revoke ${r2.status}`)
}

// Stergere cont — definit INAINTE de requireAuth (userii cu trial expirat trebuie
// sa poata sterge contul chiar daca nu trec gate-ul de abonament).
app.post('/delete-account', async (req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: 'Admin client not configured' })

  const authHeader = req.headers['authorization']
  if (!authHeader?.startsWith('Bearer ') || !supabase) {
    return res.status(401).json({ error: 'Unauthorized' })
  }
  const token = authHeader.slice(7)
  const { data: { user }, error: authErr } = await supabase.auth.getUser(token)
  if (authErr || !user) return res.status(401).json({ error: 'Unauthorized' })

  try {
    // Apple: revocare (decizie user 28 nov 2026: daca esueaza, contul se sterge oricum; eroarea ramane in log)
    const areApple = (user.identities || []).some(i => i.provider === 'apple')
    const codApple = typeof req.body?.apple_authorization_code === 'string' ? req.body.apple_authorization_code.slice(0, 2048) : ''
    if (codApple) {
      try { await revocaApple(codApple); console.log(`[delete-account] Apple revocat: ${user.id}`) }
      catch (e) { console.error(`[delete-account] Revocare Apple ESUATA (cont sters oricum) ${user.id}:`, e.message) }
    } else if (areApple) {
      console.warn(`[delete-account] Cont Apple fara cod de revocare (app vechi/Android): ${user.id}`)
    }

    // Sterge fisierele din storage bucket 'documente' inainte de deleteUser
    const { data: files } = await supabaseAdmin.storage
      .from('documente')
      .list(user.id, { limit: 1000 })
    if (files && files.length > 0) {
      const paths = files.map(f => `${user.id}/${f.name}`)
      await supabaseAdmin.storage.from('documente').remove(paths)
    }

    // Sterge userul din auth — declanseaza CASCADE pe toate tabelele din DB
    const { error: deleteErr } = await supabaseAdmin.auth.admin.deleteUser(user.id)
    if (deleteErr) {
      console.error('[delete-account] Eroare deleteUser:', deleteErr.message)
      return res.status(500).json({ error: deleteErr.message })
    }

    subscriptionCache.delete(user.id)
    console.log(`[delete-account] Cont sters: ${user.id}`)
    res.json({ ok: true })
  } catch (e) {
    console.error('[delete-account] Eroare:', e.message)
    res.status(500).json({ error: e.message })
  }
})

// Canar portal.just.ro (canar-portal.js) — rutele butoanelor din email se inregistreaza
// INAINTE de requireAuth (linkurile sunt semnate, nu au token de utilizator).
require('./canar-portal').init({ app, cron, soapGetDosar, supabaseAdmin })

app.use(requireAuth)

// Formatul roman: 1-6 cifre / 1-4 cifre / 4 cifre (ex: 1234/299/2023)
// Accepta si dosarele asociate: /a1, /a1.1, /a1.1.27, precum si sufixul "*".
// Verificat pe 3422 de dosare reale (5 instante, 3 zile): 17% au sufix.
// Sufixul e marginit la 20 de caractere si doar cifre/litere/punct/stea/slash.
const DOSAR_REGEX = /^\d{1,6}\/\d{1,4}\/\d{4}[0-9a-zA-Z.*\/]{0,20}$/

function sanitizeNumarDosar(input) {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  if (!DOSAR_REGEX.test(trimmed)) return null
  return trimmed
}

function escapeXml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

const PORTAL_URL = 'https://portal.just.ro/SitePages/dosare.aspx'

const SEL_INPUT   = '#ctl00_PlaceHolderMain_g_3c48c3b5_52ec_496d_ac28_a489959dea03_SPTextSlicerValueTextControl'
const SEL_BTN     = '#ctl00_PlaceHolderMain_g_59efd732_290a_4da4_9c75_96bbb4876db7_Image'
const SEL_RESULTS = '#ctl00_PlaceHolderMain_g_68d0a18f_4090_4010_a8f6_ffb51775d6aa'

async function scrapeDosar(numarDosar) {
  const browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--ignore-certificate-errors',
    ],
    headless: true,
  })

  try {
    const page = await browser.newPage()
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36')
    await page.setViewport({ width: 1280, height: 800 })

    console.log(`[scraper] Navighez la portal pentru: ${numarDosar}`)
    await page.goto(PORTAL_URL, { waitUntil: 'networkidle2', timeout: 30000 })

    await page.waitForSelector(SEL_INPUT, { timeout: 10000 })
    await page.click(SEL_INPUT, { clickCount: 3 })
    await page.type(SEL_INPUT, numarDosar, { delay: 50 })

    await page.waitForSelector(SEL_BTN, { timeout: 5000 })
    await Promise.all([
      page.click(SEL_BTN),
      page.waitForResponse(r => r.url().includes('dosare.aspx'), { timeout: 15000 }),
    ])

    await new Promise(r => setTimeout(r, 3000))

    // Extrage rezultatele din grila
    const pageData = await page.evaluate((selResults) => {
      const bodyText = document.body?.innerText ?? ''
      const rezultate = []
      const lines = bodyText.split('\n').map(l => l.trim()).filter(Boolean)

      for (const line of lines) {
        const parts = line.split('\t').map(p => p.trim()).filter(Boolean)
        if (parts.length >= 4) {
          const nrMatch = parts.find(p => /^\d{1,6}\/\d{2,4}\/\d{4}$/.test(p))
          if (nrMatch) {
            const idx = parts.indexOf(nrMatch)
            rezultate.push({
              numar_dosar: nrMatch,
              instanta: idx > 0 ? parts[idx - 1] : null,
              data_dosar: idx + 1 < parts.length ? parts[idx + 1] : null,
              obiect: idx + 2 < parts.length ? parts[idx + 2] : null,
              materie: idx + 3 < parts.length ? parts[idx + 3] : null,
              stadiu: idx + 4 < parts.length ? parts[idx + 4] : null,
            })
          }
        }
      }

      const termene = [...bodyText.matchAll(/(\d{2}[.]\d{2}[.]\d{4})/g)]
        .map(m => m[1]).filter((v, i, a) => a.indexOf(v) === i).slice(0, 5)

      // Numara link-urile din container pentru debug
      const container = document.querySelector(selResults)
      const linkCount = container ? container.querySelectorAll('a').length : 0

      return { rezultate, termene, linkCount }
    }, SEL_RESULTS)

    console.log(`[scraper] rezultate=${pageData.rezultate.length}, linkuri=${pageData.linkCount}`)

    // Incearca sa extraga partile din pagina de detaliu
    let parti = []
    if (pageData.rezultate.length > 0) {
      parti = await scrapeParti(page, numarDosar, SEL_RESULTS)
    }

    const rezultate = pageData.rezultate.map(r => ({
      ...r,
      parti,
      termene_urmatoare: pageData.termene,
    }))

    return { rezultate }
  } finally {
    await browser.close()
  }
}

async function scrapeParti(page, numarDosar, selResults) {
  try {
    console.log('[scraper] Caut element dosar in pagina...')

    // Log structura paginii pentru debug
    const debug = await page.evaluate((numar) => {
      const all = Array.from(document.querySelectorAll('a, tr, td, [onclick]'))
      const withDosar = all.filter(el => el.textContent?.includes(numar)).slice(0, 5)
      return {
        totalElements: all.length,
        withDosar: withDosar.map(el => ({
          tag: el.tagName,
          onclick: el.getAttribute('onclick')?.slice(0, 80) ?? null,
          text: el.textContent?.trim().slice(0, 60),
          id: el.id || null,
        })),
        allLinks: Array.from(document.querySelectorAll('a')).length,
      }
    }, numarDosar)
    console.log('[scraper] Debug pagina:', JSON.stringify(debug))

    // Incearca sa dea click pe elementul care contine numarul dosarului
    const clicked = await page.evaluate((numar) => {
      // Cauta orice element care contine exact numarul dosarului
      const candidates = Array.from(document.querySelectorAll('a, td, tr, span, div'))
        .filter(el => el.textContent?.trim().includes(numar))

      if (candidates.length === 0) return 'no-element'

      // Prefera link-uri sau elemente cu onclick
      let target = candidates.find(el => el.tagName === 'A' || el.getAttribute('onclick'))
      if (!target) {
        // Ia primul TD care contine numarul si incearca sa-i gaseasca parintele TR
        const td = candidates.find(el => el.tagName === 'TD')
        if (td) {
          const tr = td.closest('tr')
          const link = tr?.querySelector('a')
          if (link) { link.click(); return 'tr-link' }
          if (tr) { tr.click(); return 'tr-click' }
          td.click(); return 'td-click'
        }
        // Fallback: primul element gasit
        target = candidates[0]
      }

      target.click()
      return `click-${target.tagName}`
    }, numarDosar)

    console.log(`[scraper] Click rezultat: ${clicked}`)
    if (clicked === 'no-element') return []

    // Asteapta navigarea — poate fi lenta pe SharePoint
    try {
      await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 12000 })
    } catch (_) {
      // Daca nu e navigare, e posibil expand in pagina — asteptam oricum
    }
    await new Promise(r => setTimeout(r, 3000))

    // Log URL curent + textul paginii de detaliu
    const currentUrl = page.url()
    console.log('[scraper] URL dupa click:', currentUrl)
    let pageText = ''
    try {
      pageText = await page.evaluate(() => document.body?.innerText ?? '')
      console.log('[scraper] Pagina detaliu (primele 1000 chars):', pageText.slice(0, 1000).replace(/\n+/g, ' | '))
    } catch (e) {
      console.log('[scraper] Eroare evaluate dupa click:', e.message)
      return []
    }

    // Extrage partile din pagina de detaliu
    const parti = await page.evaluate(() => {
      const text = document.body?.innerText ?? ''
      const lines = text.split('\n').map(l => l.trim()).filter(Boolean)

      const result = []

      // Detecteaza header-ul tabelului de parti: "Nume    Calitate parte"
      // Acesta apare o singura data, dupa sectiunea de navigare
      let headerIdx = -1
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i].toLowerCase()
        if (l.includes('calitate parte') || l.includes('calitate\tparte') || (l.includes('nume') && l.includes('calitate'))) {
          headerIdx = i
          break
        }
      }

      if (headerIdx === -1) return []

      // Extrage randurile dupa header pana la urmatoarea sectiune
      for (let i = headerIdx + 1; i < lines.length; i++) {
        const line = lines[i]
        const lower = line.toLowerCase()

        // Opreste la urmatoarea sectiune (Sedinte, Cai atac, etc.)
        if (
          lower.includes('şedin') || lower.includes('sedin') ||
          lower.includes('căi atac') || lower.includes('cai atac') ||
          lower.includes('citare') || lower.includes('nu exist')
        ) break

        // Extrage numele — "Călin Costel    Petent" → "Călin Costel"
        const name = line.split(/\s{2,}|\t/)[0].trim()
        if (name.length >= 2 && name.length <= 80 && !/^\d+$/.test(name) && !result.includes(name)) {
          result.push(name)
        }
      }

      return result
    })

    console.log(`[scraper] Parti gasite: ${parti.length} — ${parti.join(', ')}`)
    return parti
  } catch (e) {
    console.log('[scraper] Parti eroare:', e.message)
    return []
  }
}

async function scrapeTermeneOnPage(page, numarDosar) {
  console.log(`[batch] Caut termene pentru: ${numarDosar}`)

  await page.goto(PORTAL_URL, { waitUntil: 'networkidle2', timeout: 30000 })
  await page.waitForSelector(SEL_INPUT, { timeout: 10000 })
  await page.click(SEL_INPUT, { clickCount: 3 })
  await page.type(SEL_INPUT, numarDosar, { delay: 40 })

  await page.waitForSelector(SEL_BTN, { timeout: 5000 })
  await Promise.all([
    page.click(SEL_BTN),
    page.waitForResponse(r => r.url().includes('dosare.aspx'), { timeout: 15000 }),
  ])
  await new Promise(r => setTimeout(r, 2500))

  const termene = await page.evaluate(() => {
    const text = document.body?.innerText ?? ''
    return [...text.matchAll(/(\d{2}[.]\d{2}[.]\d{4})/g)]
      .map(m => m[1])
      .filter((v, i, a) => a.indexOf(v) === i)
  })

  console.log(`[batch] ${numarDosar} → ${termene.length} date: ${termene.join(', ')}`)
  return termene
}

// ─── Routes ───────────────────────────────────────────────────────────────────

app.get('/health', (_req, res) => res.json({ ok: true, ts: new Date().toISOString() }))

// Cautarea foloseste API-ul oficial SOAP (vezi cautaDosarSoap mai jos), NU Puppeteer.
// Motiv: scraping-ul paginii s-a rupt cand portalul si-a schimbat structura (cod
// neatins din 22.04.2026) si a picat tacut — niciun rezultat, nicio eroare.
// API-ul intoarce aceleasi campuri, structurat, in ~50ms in loc de ~20s.
// Portalul raspunde UNEORI gol pentru dosare care exista (dovedit 18 nov 2026 pe dosarele unui avocat:
// „0 rezultate” → la aceeasi intrebare, dupa 4 s / ~1,5 min, gasit). La raspuns GOL mai intrebam de
// `reincercari` ori, la `pauzaMs`. O EROARE nu se reincearca (o pana reala nu trebuie lungita).
// Doar /import-portal: 2 la 2,5 s (nimeni nu asteapta un numar anume, iar un dosar real sarit costa mult).
// /cauta-dosar NU (decizie 21 nov): de pe Railway portalul raspunde in ~2,4 s/intrebare, deci o
// reincercare ar tine avocatul ~7 s fara explicatie; aplicatia noua reincearca VIZIBIL („mai verific o
// data…”) + mesaj corect + „Caută din nou”. Sincronizarea nu (gol = „nimic nou”).
const GOL_IMPORT = { reincercari: 2, pauzaMs: 2500 }
async function cuReincercareLaGol(intreaba, eGol, eticheta, { reincercari, pauzaMs }) {
  let rezultat = await intreaba()
  for (let i = 1; i <= reincercari && eGol(rezultat); i++) {
    await new Promise(r => setTimeout(r, pauzaMs))
    rezultat = await intreaba()
    console.log(`[gol-fals] ${eticheta} reincercarea ${i} → ${eGol(rezultat) ? 'tot gol' : 'GASIT'}`)
  }
  return rezultat
}

app.post('/cauta-dosar', async (req, res) => {
  const numar_dosar = sanitizeNumarDosar(req.body?.numar_dosar)
  if (!numar_dosar) {
    return res.json({ rezultate: [], error: 'Numar dosar invalid. Format asteptat: NNNNN/NNN/YYYY (optional /a1 sau *)' })
  }

  try {
    const rezultate = await cautaDosarSoap(numar_dosar)
    console.log(`[cauta] ${numar_dosar} → ${rezultate.length} rezultate`)
    res.json({ rezultate })
  } catch (err) {
    console.error('[cauta] Eroare:', err.message)
    res.json({ rezultate: [], error: err.message })
  }
})


// ─── SOAP helpers ─────────────────────────────────────────────────────────────

function soapRequest(numarDosar) {
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <CautareDosare xmlns="portalquery.just.ro">
      <numarDosar>${escapeXml(numarDosar)}</numarDosar>
      <obiectDosar></obiectDosar>
      <numeParte></numeParte>
      <institutie xsi:nil="true" />
    </CautareDosare>
  </soap:Body>
</soap:Envelope>`
}

function httpPost(body) {
  return new Promise((resolve, reject) => {
    const bodyBuf = Buffer.from(body, 'utf-8')
    const req = http.request({
      hostname: 'portalquery.just.ro',
      path: '/query.asmx',
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        'SOAPAction': '"portalquery.just.ro/CautareDosare"',
        'Content-Length': bodyBuf.length,
      },
    }, res => {
      let data = ''
      res.on('data', chunk => data += chunk)
      res.on('end', () => resolve(data))
    })
    req.on('error', reject)
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('timeout')) })
    req.write(bodyBuf)
    req.end()
  })
}

function extractAll(xml, tag) {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'g')
  const results = []
  let m
  while ((m = re.exec(xml)) !== null) results.push(m[1].trim())
  return results
}

function extractOne(xml, tag) {
  const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`).exec(xml)
  return m ? m[1].trim() : null
}

async function soapGetDosar(numarDosar) {
  const xml = await httpPost(soapRequest(numarDosar))
  return parseazaDosarSoap(xml)
}

// Citirea raspunsului SOAP al unui dosar — scoasa din soapGetDosar NESCHIMBATA (2026-11-18),
// ca /import-portal sa produca sedintele IDENTIC cu sincronizarea (acelasi cod → fara dubluri).
function parseazaDosarSoap(xml) {
  // Acelasi numar poate intoarce mai multe dosare (fond + apel) — fiecare sedinta
  // pastreaza instanta si stadiul blocului ei. Ordinea sedintelor ramane cea din XML.
  // Campurile noi (solutieSumar, dataPronuntare, numarDocument, instanta, stadiu) se
  // adauga peste cele vechi; aplicatiile vechi le ignora.
  const sedinte = extractAll(xml, 'Dosar').flatMap(bloc => {
    const scalar = bloc
      .replace(/<parti>[\s\S]*?<\/parti>/g, '')
      .replace(/<sedinte>[\s\S]*?<\/sedinte>/g, '')
    const instanta = formatInstitutie(extractOne(scalar, 'institutie'))
    const stadiu = extractOne(scalar, 'stadiuProcesualNume') || extractOne(scalar, 'stadiuProcesual') || null

    return extractAll(bloc, 'DosarSedinta').map(b => {
      const pronuntare = (extractOne(b, 'dataPronuntare') || '').split('T')[0]
      return {
        data: extractOne(b, 'data'),
        ora: extractOne(b, 'ora'),
        complet: extractOne(b, 'complet'),
        solutie: extractOne(b, 'solutie'),
        documentSedinta: extractOne(b, 'documentSedinta'),
        solutieSumar: extractOne(b, 'solutieSumar') || null,
        dataPronuntare: pronuntare && pronuntare !== '0001-01-01' ? pronuntare : null,
        numarDocument: extractOne(b, 'numarDocument') || null,
        instanta,
        stadiu,
      }
    })
  }).filter(s => s.data)

  const partiBlocks = extractAll(xml, 'DosarParte')
  const parti = partiBlocks.map(b => ({
    nume: extractOne(b, 'nume'),
    calitate: extractOne(b, 'calitateParte'),
  })).filter(p => p.nume)

  return { sedinte, parti }
}

// Numele instantei vine lipit din API: "JudecatoriaSECTORUL1BUCURESTI".
// Prefixele de mai jos acopera 246 din 246 de instante din WSDL.
function formatInstitutie(raw) {
  if (!raw) return null
  return raw
    .replace(/^InaltaCurtedeCasatiesiJustitie/, 'Inalta Curte de Casatie si Justitie')
    .replace(/^CurteaMilitaradeApel/, 'Curtea Militara de Apel ')
    .replace(/^CurteadeApel/, 'Curtea de Apel ')
    .replace(/^TribunalulComercial/, 'Tribunalul Comercial ')
    .replace(/^TribunalulMilitar/, 'Tribunalul Militar ')
    .replace(/^TribunalulSpecializat/, 'Tribunalul Specializat ')
    .replace(/^TribunalulpentruMinorisiFamilie/, 'Tribunalul pentru Minori si Familie ')
    .replace(/^Tribunalul/, 'Tribunalul ')
    .replace(/^JudecatoriaMilitara/, 'Judecatoria Militara ')
    .replace(/^Judecatoria/, 'Judecatoria ')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Za-z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
}

function formatDataRo(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '')
  return m ? `${m[3]}.${m[2]}.${m[1]}` : null
}

// Cautare dosar pentru autocomplete — inlocuieste scrapeDosar() cu Puppeteer.
// Raspunsul pastreaza EXACT aceleasi campuri ca inainte, ca aplicatia sa nu se schimbe.
async function cautaDosarSoap(numarDosar) {
  const xml = await httpPost(soapRequest(numarDosar))
  const azi = new Date().toISOString().split('T')[0]

  return extractAll(xml, 'Dosar').slice(0, 8).map(bloc => {
    // Campurile dosarului vin DUPA <parti> si <sedinte>, care contin ele insele
    // taguri cu acelasi nume (<data>). Le scot inainte de extragerea scalarilor.
    const scalar = bloc
      .replace(/<parti>[\s\S]*?<\/parti>/g, '')
      .replace(/<sedinte>[\s\S]*?<\/sedinte>/g, '')

    const termene = extractAll(bloc, 'DosarSedinta')
      .map(s => extractOne(s, 'data'))
      .filter(d => d && d.split('T')[0] >= azi)
      .sort()
      .map(formatDataRo)

    const parti = extractAll(bloc, 'DosarParte')
      .map(p => extractOne(p, 'nume'))
      .filter(Boolean)

    return {
      numar_dosar: extractOne(scalar, 'numar') || numarDosar,
      instanta: formatInstitutie(extractOne(scalar, 'institutie')),
      data_dosar: formatDataRo(extractOne(scalar, 'data')),
      obiect: extractOne(scalar, 'obiect') || null,
      // *Nume sunt variantele lizibile ("Litigii cu profesionistii" vs "Litigiicuprofesionistii")
      materie: extractOne(scalar, 'categorieCazNume') || extractOne(scalar, 'categorieCaz') || null,
      stadiu: extractOne(scalar, 'stadiuProcesualNume') || extractOne(scalar, 'stadiuProcesual') || null,
      parti: [...new Set(parti)].slice(0, 30), // fond funciar: frecvent 10–30 de parti (masurat 2026-11-10 pe 113 dosare reale)
      termene_urmatoare: [...new Set(termene)].slice(0, 5),
    }
  })
}

const lastSyncPerUser = new Map()
const SYNC_COOLDOWN_MS = 60 * 60 * 1000 // 1 ora

app.post('/sync-soap', async (req, res) => {
  const userId = req.user?.id
  if (userId) {
    const last = lastSyncPerUser.get(userId) || 0
    // `pauza`: nu a avut loc nicio sincronizare — aplicatiile noi NU schimba ora „actualizat”;
    // aplicatiile vechi ignora campul (citesc doar `rezultate`).
    if (Date.now() - last < SYNC_COOLDOWN_MS) return res.json({ rezultate: [], pauza: true })
    lastSyncPerUser.set(userId, Date.now())
  }

  const dosare = (req.body?.dosare || []).slice(0, 500)
  if (!Array.isArray(dosare) || dosare.length === 0) return res.json({ rezultate: [] })

  console.log(`[soap] Sync pentru ${dosare.length} dosare`)

  const rezultate = await Promise.all(
    dosare.map(async numar => {
      const numarCurat = sanitizeNumarDosar(numar)
      if (!numarCurat) {
        console.log(`[soap] Numar invalid ignorat: ${numar}`)
        return { numar_dosar: numar, sedinte: [], parti: [], error: 'Format invalid' }
      }
      try {
        const { sedinte, parti } = await soapGetDosar(numarCurat)
        console.log(`[soap] ${numarCurat} → ${sedinte.length} sedinte, ${parti.length} parti`)
        return { numar_dosar: numarCurat, sedinte, parti }
      } catch (e) {
        console.log(`[soap] Eroare ${numarCurat}: ${e.message}`)
        // `error`: portalul nu a raspuns pentru acest dosar (≠ dosar fara sedinte). Aplicatiile noi
        // nu il aplica si nu il numara reusit; cele vechi ignora campul, ca la 'Format invalid'.
        return { numar_dosar: numarCurat, sedinte: [], parti: [], error: 'portal' }
      }
    })
  )

  res.json({ rezultate })
})

// ─── Detaliile unui dosar pentru Due Diligence (desfacere la apasare, build 1.3.3/1.0.12) ──
// Un singur apel SOAP, la cererea avocatului; NIMIC stocat (Politica §7.7).
// `institutie` = codul brut al instantei din cardul DD (getDosarePortal: extractOne(bloc, 'institutie')).
// Acelasi numar poate exista la fond si la apel → intoarcem doar blocul instantei cerute.
// Niciun bloc potrivit (portalul s-a schimbat intre timp) → toate blocurile, nu un raspuns gol fals.
async function detaliiDosarPortal(numarDosar, institutie) {
  const xml = await httpPost(soapRequest(numarDosar))
  const blocuri = extractAll(xml, 'Dosar')
  const potrivite = institutie ? blocuri.filter(b => (extractOne(b, 'institutie') || '') === institutie) : []
  const alese = potrivite.length > 0 ? potrivite : blocuri

  const parti = []
  const vazute = new Set()
  const sedinte = []
  for (const bloc of alese) {
    const scalar = bloc
      .replace(/<parti>[\s\S]*?<\/parti>/g, '')
      .replace(/<sedinte>[\s\S]*?<\/sedinte>/g, '')
    const instanta = formatInstitutie(extractOne(scalar, 'institutie'))
    for (const p of extractAll(bloc, 'DosarParte')) {
      const nume = extractOne(p, 'nume')
      if (!nume) continue
      const calitate = extractOne(p, 'calitateParte') || null
      const cheie = nume + '|' + (calitate || '')
      if (vazute.has(cheie)) continue
      vazute.add(cheie)
      parti.push({ nume, calitate })
    }
    for (const s of extractAll(bloc, 'DosarSedinta')) {
      const data = (extractOne(s, 'data') || '').split('T')[0]
      if (!data) continue
      sedinte.push({
        data,
        ora: extractOne(s, 'ora') || null,
        solutie: extractOne(s, 'solutie') || null,
        solutieSumar: extractOne(s, 'solutieSumar') || null,
        instanta,
      })
    }
  }
  // Cele mai noi primele (data, apoi ora)
  sedinte.sort((a, b) => (b.data + (b.ora || '')).localeCompare(a.data + (a.ora || '')))
  const cuSolutie = sedinte.find(s => s.solutie)
  const solutie = cuSolutie ? { data: cuSolutie.data, solutie: cuSolutie.solutie, solutieSumar: cuSolutie.solutieSumar } : null
  return { parti, sedinte, solutie }
}

app.post('/detalii-dosar', async (req, res) => {
  const numar = sanitizeNumarDosar(req.body?.numar_dosar)
  if (!numar) return res.json({ error: 'Format invalid' })
  const institutie = typeof req.body?.institutie === 'string' ? req.body.institutie.trim().slice(0, 200) : ''
  try {
    const detalii = await detaliiDosarPortal(numar, institutie)
    console.log(`[detalii] ${numar} → ${detalii.sedinte.length} sedinte, ${detalii.parti.length} parti`)
    res.json(detalii)
  } catch (e) {
    console.log(`[detalii] Eroare ${numar}: ${e.message}`)
    res.json({ error: 'portal' })
  }
})

// ─── Import din Excel cu date de pe portal (build 1.3.3/1.0.12) ──────────────────────────
// Aplicatia trimite pachete de max 10 numere; pentru fiecare: gasit/negasit, instanta (D1a:
// blocul cu cea mai recenta sedinta), obiect, materie, parti cu calitate si sedintele IN
// FORMATUL SINCRONIZARII (parseazaDosarSoap) → aplicatia le trece prin aplicaSincronizarea.
// Nimic stocat. Fara pauza de 1h a sincronizarii (alt drum); anti-abuz: max 400 numere/ora/cont.
const IMPORT_MAX_PE_CERERE = 10
const IMPORT_MAX_PE_ORA = 400
const importPeCont = new Map() // userId → { start, numar }

app.post('/import-portal', async (req, res) => {
  const lista = Array.isArray(req.body?.dosare) ? req.body.dosare.slice(0, IMPORT_MAX_PE_CERERE) : []
  if (lista.length === 0) return res.json({ rezultate: [] })

  const userId = req.user?.id
  if (userId) {
    const acum = Date.now()
    let c = importPeCont.get(userId)
    if (!c || acum - c.start > 60 * 60 * 1000) { c = { start: acum, numar: 0 }; importPeCont.set(userId, c) }
    if (c.numar + lista.length > IMPORT_MAX_PE_ORA) return res.json({ rezultate: [], limita: true })
    c.numar += lista.length
  }

  const rezultate = await Promise.all(lista.map(async numar => {
    const numarCurat = sanitizeNumarDosar(numar)
    if (!numarCurat) return { numar_dosar: numar, gasit: false, error: 'Format invalid' }
    try {
      const xml = await cuReincercareLaGol(() => httpPost(soapRequest(numarCurat)), x => extractAll(x, 'Dosar').length === 0, numarCurat, GOL_IMPORT)
      const blocuri = extractAll(xml, 'Dosar')
      if (blocuri.length === 0) return { numar_dosar: numarCurat, gasit: false }

      const { sedinte, parti } = parseazaDosarSoap(xml)

      let ales = blocuri[0]
      let ultima = ''
      for (const b of blocuri) {
        const d = extractAll(b, 'DosarSedinta').map(s => (extractOne(s, 'data') || '').split('T')[0]).sort().pop() || ''
        if (d > ultima) { ultima = d; ales = b }
      }
      const scalar = ales
        .replace(/<parti>[\s\S]*?<\/parti>/g, '')
        .replace(/<sedinte>[\s\S]*?<\/sedinte>/g, '')

      const vazute = new Set()
      const partiUnice = parti.filter(p => {
        const k = p.nume + '|' + (p.calitate || '')
        if (vazute.has(k)) return false
        vazute.add(k)
        return true
      })

      return {
        numar_dosar: numarCurat,
        gasit: true,
        instanta: formatInstitutie(extractOne(scalar, 'institutie')),
        obiect: extractOne(scalar, 'obiect') || null,
        materie: extractOne(scalar, 'categorieCazNume') || extractOne(scalar, 'categorieCaz') || null,
        parti: partiUnice,
        sedinte,
      }
    } catch (e) {
      console.log(`[import] Eroare ${numarCurat}: ${e.message}`)
      return { numar_dosar: numarCurat, gasit: false, error: 'portal' }
    }
  }))

  console.log(`[import] ${lista.length} numere → ${rezultate.filter(r => r.gasit).length} gasite`)
  res.json({ rezultate })
})

app.post('/sync-batch', async (req, res) => {
  const dosare = req.body?.dosare
  if (!Array.isArray(dosare) || dosare.length === 0) {
    return res.json({ rezultate: [] })
  }

  console.log(`[batch] Start sync pentru ${dosare.length} dosare`)

  const browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--ignore-certificate-errors',
    ],
    headless: true,
  })

  const rezultate = []

  try {
    const page = await browser.newPage()
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36')
    await page.setViewport({ width: 1280, height: 800 })

    for (const numar of dosare) {
      try {
        const termene = await scrapeTermeneOnPage(page, numar.trim())
        rezultate.push({ numar_dosar: numar, termene_urmatoare: termene })
      } catch (e) {
        console.log(`[batch] Eroare la ${numar}: ${e.message}`)
        rezultate.push({ numar_dosar: numar, termene_urmatoare: [] })
      }
    }
  } finally {
    await browser.close()
  }

  console.log(`[batch] Gata. ${rezultate.length} dosare procesate.`)
  res.json({ rezultate })
})

// ─── Claude Vision — Extrage tabel din fotografie ────────────────────────────

app.post('/extract-from-image', async (req, res) => {
  const { image, mimeType } = req.body
  if (!image) return res.status(400).json({ rows: [], columns: [], error: 'No image provided' })

  if (!process.env.GROK_API_KEY) {
    return res.status(503).json({ rows: [], columns: [], error: 'GROK_API_KEY not configured' })
  }

  try {
    const grokResp = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.GROK_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'grok-2-vision-1212',
        max_tokens: 4096,
        messages: [{
          role: 'user',
          content: [
            {
              type: 'image_url',
              image_url: { url: `data:${mimeType || 'image/jpeg'};base64,${image}` },
            },
            {
              type: 'text',
              text: `Aceasta imagine contine un tabel cu dosare juridice. Extrage toate randurile vizibile din tabel ca JSON array. Returneaza DOAR JSON pur, fara niciun alt text sau explicatii. Format exact: [{"coloana1": "valoare1", "coloana2": "valoare2"}, ...]. Foloseste exact numele coloanelor din antetul tabelului ca keys. Daca nu gasesti un tabel cu date, returneaza [].`,
            },
          ],
        }],
      }),
    })

    if (!grokResp.ok) {
      const err = await grokResp.text()
      console.log('[vision] Grok eroare HTTP:', grokResp.status, err.slice(0, 200))
      return res.status(502).json({ rows: [], columns: [], error: 'Grok API error: ' + grokResp.status })
    }

    const grokData = await grokResp.json()
    const text = grokData.choices?.[0]?.message?.content?.trim() ?? ''
    const jsonMatch = text.match(/\[[\s\S]*\]/)

    if (!jsonMatch) {
      console.log('[vision] Nu s-a gasit JSON in raspuns:', text.slice(0, 200))
      return res.json({ rows: [], columns: [] })
    }

    const rows = JSON.parse(jsonMatch[0])
    const columns = rows.length > 0 ? Object.keys(rows[0]) : []

    console.log(`[vision] Extras ${rows.length} randuri, ${columns.length} coloane`)
    res.json({ rows, columns })
  } catch (e) {
    console.log('[vision] Eroare:', e.message)
    res.status(500).json({ rows: [], columns: [], error: e.message })
  }
})

// ─── Search firma (autocomplete) ─────────────────────────────────────────────

app.get('/search-firma', async (req, res) => {
  const q = (req.query.q || '').toString().trim()
  if (q.length < 3) return res.json({ rezultate: [] })

  try {
    const xml = await httpPost(soapRequestNumeParte(q))
    const partiBlocks = extractAll(xml, 'DosarParte')
    const vazute = new Set()
    const rezultate = []
    const qUpper = foldNume(q)

    function normalizeaza(n) {
      return n.toUpperCase()
        .replace(/[.\-,]/g, '')
        .replace(/\b(SC|RA|SRL|SA|SNC|SCS|SNP|SN|SA|RI|SCA)\b/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    }

    // Construim map: cheie normalizata → { denumire, instante, nrDosare }
    const dosareBlocks = extractAll(xml, 'Dosar')
    const firmeMap = new Map()

    for (const dosar of dosareBlocks) {
      const institutie = extractOne(dosar, 'institutie') || ''
      const partiDosar = extractAll(dosar, 'DosarParte')
      for (const b of partiDosar) {
        const nume = extractOne(b, 'nume')
        if (!nume || !foldNume(nume).includes(qUpper)) continue
        const cheie = normalizeaza(nume)
        if (!firmeMap.has(cheie)) {
          firmeMap.set(cheie, { denumire: nume, instante: new Set(), nrDosare: 0 })
        }
        const entry = firmeMap.get(cheie)
        entry.nrDosare++
        if (institutie) entry.instante.add(institutie.replace(/([a-z])([A-Z])/g, '$1 $2'))
      }
    }

    for (const [, entry] of firmeMap) {
      rezultate.push({
        denumire: entry.denumire,
        cui: null,
        judet: null,
        localitate: [...entry.instante].slice(0, 2).join(', ') || null,
        nr_dosare: entry.nrDosare,
      })
      if (rezultate.length >= 6) break
    }

    rezultate.sort((a, b) => (b.nr_dosare || 0) - (a.nr_dosare || 0))

    // Nu logam textul cautat (q) — poate fi nume de persoana, la fel ca fix-ul din 27 aug de la /due-diligence.
    console.log(`[search-firma] ${rezultate.length} sugestii din portal.just.ro`)
    res.json({ rezultate })
  } catch (e) {
    console.log('[search-firma] Eroare:', e.message)
    res.json({ rezultate: [] })
  }
})

// ─── Due Diligence ───────────────────────────────────────────────────────────

function soapRequestNumeParte(numeParte) {
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <CautareDosare xmlns="portalquery.just.ro">
      <numarDosar></numarDosar>
      <obiectDosar></obiectDosar>
      <numeParte>${escapeXml(numeParte)}</numeParte>
      <institutie xsi:nil="true" />
    </CautareDosare>
  </soap:Body>
</soap:Envelope>`
}

async function getAnafData(cui) {
  const cuiCurat = String(cui).replace(/^RO/i, '').replace(/\s/g, '').trim()
  const today = new Date().toISOString().split('T')[0]
  const body = JSON.stringify([{ cui: parseInt(cuiCurat), data: today }])
  const resp = await fetch('https://webservicesp.anaf.ro/api/PlatitorTvaRest/v9/tva', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(8000),
  })
  // ANAF raspunde 404 CU corp JSON valid ({"found":[],"notFound":[cui]}) cand CUI-ul
  // pur si simplu nu exista — masurat 2026-08-25. Vechiul `if (!resp.ok) throw` punea
  // "CUI inexistent" si "ANAF picat" in aceeasi galeata, iar o pana ANAF ar fi afisat
  // "firma nu exista" pentru firme reale. Sunt doua lucruri diferite, cu doua mesaje.
  const json = await resp.json().catch(() => null)
  const firma = json?.found?.[0]
  if (!firma) {
    const inexistent = Array.isArray(json?.notFound) && json.notFound.length > 0
    if (resp.ok || inexistent) return { stare: 'inexistent' }
    return { stare: 'indisponibil' }
  }
  const dg = firma.date_generale || {}
  const tva = firma.inregistrare_scop_Tva || {}
  const rtvai = firma.inregistrare_RTVAI || {}
  const inactivi = firma.stare_inactiv || {}
  const splitTva = firma.inregistrare_SplitTVA || {}
  const sediu = firma.adresa_sediu_social || {}
  // ANAF trimite sediul social ca obiect structurat, nu ca text gata format —
  // spre deosebire de dg.adresa, care e deja un string (posibil alt continut,
  // domiciliul fiscal poate diferi de sediul social pentru unele firme).
  const sediuSocial = [
    [sediu.sdenumire_Strada, sediu.snumar_Strada && `nr. ${sediu.snumar_Strada}`].filter(Boolean).join(' '),
    sediu.sdenumire_Localitate,
    sediu.sdenumire_Judet,
  ].filter(Boolean).join(', ') || null

  return { stare: 'gasit', firma: {
    denumire: dg.denumire || null,
    cui: dg.cui || cuiCurat,
    adresa: dg.adresa || null,
    telefon: dg.telefon || null,
    cod_caen: dg.cod_CAEN || null,
    forma_juridica: dg.forma_juridica || null,
    stare: dg.stare_inregistrare || null,
    data_inregistrare: dg.data_inregistrare || null,
    nr_reg_com: dg.nrRegCom || null,
    platitor_tva: tva.scpTVA === true,
    tva_la_incasare: rtvai.statusTvaIncasare === true,
    inactiv: inactivi.statusInactivi === true,
    data_inactivare: inactivi.dataInactivare || null,
    data_reactivare: inactivi.dataReactivare || null,
    data_radiere: inactivi.dataRadiere || null,
    split_tva: splitTva.statusSplitTVA === true,
    e_factura: dg.statusRO_e_Factura === true,
    sediu_social: sediuSocial,
    organ_fiscal: dg.organFiscalCompetent || null,
  } }
}

async function getOpenapiData(cui) {
  if (!cui) return null
  const cuiCurat = String(cui).replace(/^RO/i, '').replace(/\s/g, '').trim()
  const resp = await fetch(`https://api.openapi.ro/api/companies/${cuiCurat}`, {
    headers: { 'x-api-key': process.env.OPENAPI_RO_KEY || '' },
    signal: AbortSignal.timeout(8000),
  })
  // Planul gratuit openapi.ro = 100 interogari/luna. La depasire raspunde 429, iar
  // vechiul `if (!resp.ok) return null` il trata identic cu "firma nu exista" → cardul
  // ONRC ar fi scris "Negasit" pentru ORICE firma, tacut, pana la 1 ale lunii.
  if (resp.status === 429) return { stare: 'cota' }
  if (!resp.ok) return { stare: 'indisponibil' }
  const json = await resp.json().catch(() => null)
  if (!json || json.error) return { stare: 'inexistent' }
  return { stare: 'gasit', firma: {
    nr_onrc: json?.numar_reg_com || null,
    adresa: json?.adresa || null,
    capital_social: json?.capital_social || null,
    stare: json?.stare || null,
    radiata: json?.radiata ?? false,
    ultima_declaratie: json?.ultima_declaratie || null,
    impozit_micro: json?.impozit_micro || null,
    impozit_profit: json?.impozit_profit || null,
  } }
}

// Bilantul cel mai recent depus e de obicei anul-1 (bilanturile se depun pana in mai
// anul urmator, plus lag de indexare la sursa). Incearca anul-1, apoi anul-2 daca
// primul da 404 — testat pe date reale 2026-09-02: firme mari au anul-1 disponibil,
// dar nu toate firmele l-au depus/indexat inca la aceasta data din an.
async function getBalanteData(cui) {
  if (!cui) return null
  const cuiCurat = String(cui).replace(/^RO/i, '').replace(/\s/g, '').trim()
  const anCurent = new Date().getFullYear()
  for (const an of [anCurent - 1, anCurent - 2]) {
    let resp
    try {
      resp = await fetch(`https://api.openapi.ro/api/companies/${cuiCurat}/balances/${an}`, {
        headers: { 'x-api-key': process.env.OPENAPI_RO_KEY || '' },
        signal: AbortSignal.timeout(8000),
      })
    } catch (_) {
      return { stare: 'indisponibil' }
    }
    // Aceeasi cota lunara ca /companies (verificat pe headerele X-Quota-* 2026-09-02) —
    // consuma o unitate suplimentara per verificare DD.
    if (resp.status === 429) return { stare: 'cota' }
    if (resp.status === 404) continue // firma nu are bilant depus/indexat pentru acest an
    if (!resp.ok) return { stare: 'indisponibil' }
    const json = await resp.json().catch(() => null)
    const d = json?.data
    if (!d) continue
    return { stare: 'gasit', an: json.year || an, date: {
      cifra_afaceri: d.cifra_de_afaceri_neta ?? null,
      profit_net: d.profit_net ?? null,
      pierdere_neta: d.pierdere_neta ?? null,
      datorii_total: d.datorii_total ?? null,
      nr_angajati: d.numar_mediu_de_salariati ?? null,
      capitaluri_total: d.capitaluri_total ?? null,
      venituri_totale: d.venituri_totale ?? null,
      cheltuieli_totale: d.cheltuieli_totale ?? null,
      creante: d.creante ?? null,
    } }
  }
  return { stare: 'inexistent' } // niciun bilant gasit pe ultimii 2 ani
}

// Normalizeaza un nume de parte pentru comparatie: pliaza diacriticele si scoate
// punctuatia. Portalul scrie "TERRA CONSTRUCŢII S.R.L." (cu T-sedila), iar userul
// scrie "Terra Constructii SRL" — fara asta, `includes` esueaza pe caracterul Ţ si
// dosarele firmei corecte dispar complet. NU scoate formele juridice (SC/SRL/SA):
// masurat pe date reale, ar prinde 10 firme straine in loc de 1.
function foldNume(s) {
  return String(s || '')
    .replace(/[ŢȚ]/g, 'T').replace(/[ţț]/g, 't')
    .replace(/[ŞȘ]/g, 'S').replace(/[şș]/g, 's')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/\./g, '')       // abreviere: "S.R.L." -> "SRL"
    .replace(/[\-,]/g, ' ')   // separator: "TARAN-POPESCU" -> "TARAN POPESCU"
    .replace(/\s+/g, ' ')
    .trim()
}

async function getDosarePortal(numeParte) {
  // Portalul trateaza punctele dupa reguli proprii: forma ANAF "IMPACTTED RISE S.R.L." gaseste
  // 0 dosare, "IMPACTTED RISE SRL" gaseste 3 (masurat 2026-11-17). Dar nici forma fara puncte
  // nu e superset: partile scrise "AQUATIM S.A" apar DOAR la cautarea cu puncte. De aceea
  // cautam AMBELE forme si unim: rezultatul nu poate fi mai mic decat cautarea originala.
  const faraPuncte = String(numeParte).replace(/\./g, '').replace(/\s+/g, ' ').trim()
  const cereri = [numeParte]
  if (faraPuncte && faraPuncte !== numeParte) cereri.push(faraPuncte)
  const raspunsuri = await Promise.allSettled(cereri.map(n => httpPost(soapRequestNumeParte(n))))
  const xmls = raspunsuri.filter(r => r.status === 'fulfilled').map(r => r.value)
  if (xmls.length === 0) throw raspunsuri[0].reason   // ca inainte: portal indisponibil

  const qUpper = foldNume(numeParte)
  const acum = new Date()
  const rezultate = []
  const dinPrima = new Set()   // dosarele deja numarate din primul raspuns (cheie: numar|instanta)
  let total = 0

  xmls.forEach((xml, idx) => {
    for (const b of extractAll(xml, 'Dosar')) {
      const numar = extractOne(b, 'numar')
      if (!numar) continue

      const partiBlocks = extractAll(b, 'DosarParte')
      const parteGasita = partiBlocks.find(p => {
        const n = extractOne(p, 'nume') || ''
        return foldNume(n).includes(qUpper)
      })
      if (!parteGasita) continue

      const cheie = numar + '|' + (extractOne(b, 'institutie') || '')
      if (idx === 0) dinPrima.add(cheie)
      else if (dinPrima.has(cheie)) continue   // deja numarat din primul raspuns

      const calitate = extractOne(parteGasita, 'calitateParte') || null

      const sedinteBlocks = extractAll(b, 'DosarSedinta')
      const viitoare = sedinteBlocks
        .map(s => ({ data: extractOne(s, 'data'), ora: extractOne(s, 'ora') }))
        .filter(s => s.data && new Date(s.data) >= acum)
        .sort((a, b) => new Date(a.data) - new Date(b.data))

      total++
      if (rezultate.length >= 50) continue

      rezultate.push({
        numar,
        // Numele EXACT al partii, asa cum il scrie portalul. Clientul grupeaza dupa el,
        // ca sa se vada ca "AQUA TERRA CONSTRUCTII SRL" e alta firma decat cea cautata,
        // si ca "... PRIN LICHIDATOR JUDICIAR" e aceeasi firma in alta faza.
        nume_parte: extractOne(parteGasita, 'nume') || null,
        instanta: extractOne(b, 'institutie'),
        obiect: extractOne(b, 'obiect'),
        stadiu: extractOne(b, 'stadiuProcesual'),
        calitate_firma: calitate,
        urmator_termen: viitoare[0] || null,
      })

      // Plafon ridicat de la 20 la 50: dupa normalizarea diacriticelor o firma reala
      // poate avea legitim 30-40 de dosare (masurat: 36). Cu plafonul vechi, fixul ar
      // fi inlocuit "1 dosar gresit" cu "20 din 36, tacut" — alta forma a aceleiasi minciuni.
    }
  })

  // Nu mai iesim din bucla la 50: continuam sa NUMARAM potrivirile ca sa putem spune
  // "50 din 143" in loc sa taiem tacut. Zero interogari in plus — raspunsul portalului
  // e deja in memorie.
  return { dosare: rezultate, total }
}

app.post('/grok-terms', async (req, res) => {
  const { query } = req.body || {}
  if (!query || typeof query !== 'string' || !query.trim()) {
    return res.status(400).json({ error: 'query lipsa' })
  }

  const grokKey = process.env.GROK_API_KEY
  if (!grokKey) return res.json({ termeni: [query.trim()] })

  try {
    const resp = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${grokKey}` },
      body: JSON.stringify({
        model: 'grok-3-mini',
        messages: [
          { role: 'system', content: 'Ești asistent juridic specializat în drept românesc. La o interogare, returnezi DOAR un JSON array cu 3-5 termeni juridici cheie în română pentru căutare în legislație. Fără explicații.' },
          { role: 'user', content: `Interogare: "${query.trim()}"\nJSON array termeni:` },
        ],
        max_tokens: 100,
      }),
      signal: AbortSignal.timeout(8000),
    })

    if (!resp.ok) return res.json({ termeni: [query.trim()] })

    const data = await resp.json()
    const content = data.choices?.[0]?.message?.content?.trim() || ''
    const match = content.match(/\[[\s\S]*?\]/)
    if (match) {
      const parsed = JSON.parse(match[0])
      if (Array.isArray(parsed) && parsed.length > 0) {
        const termeni = parsed.map(t => String(t).toLowerCase().trim()).filter(Boolean)
        return res.json({ termeni })
      }
    }
  } catch (_) {}

  res.json({ termeni: [query.trim()] })
})

const BROWSER_HEADERS_CUISCAN = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'ro-RO,ro;q=0.9,en-US;q=0.8,en;q=0.7',
  'Accept-Encoding': 'gzip, deflate, br',
  'Referer': 'https://cuiscan.ro/',
  'Connection': 'keep-alive',
}

async function getBpiData(cui) {
  const cuiCurat = String(cui).replace(/^RO/i, '').replace(/\s/g, '').trim()
  const delay = 400 + Math.floor(Math.random() * 400)
  await new Promise(r => setTimeout(r, delay))
  try {
    const resp = await fetch(`https://cuiscan.ro/api.php?action=insolventa&cui=${cuiCurat}`, {
      headers: BROWSER_HEADERS_CUISCAN,
      signal: AbortSignal.timeout(10000),
    })
    if (!resp.ok) return null
    const json = await resp.json()
    if (json.error) return null

    // REGULA ASIMETRICA — credem doar semnalul POZITIV, cu sursa numita.
    //
    // Istoric: pe 2026-08-21 sursa raspundea sursa:"necunoscut" + inInsolventa:false
    // pentru ORICE CUI, inclusiv firme real in faliment — o degradare tacita care
    // desena doua bife verzi. Filtrul de atunci respingea tot.
    // Pe 2026-08-26 sursa si-a revenit PARTIAL (masurat pe 4 CUI-uri): cand gaseste
    // ceva in BPI raspunde sursa:"BPI-ONRC" + inInsolventa:true; cand nu stie,
    // raspunde tot sursa:"necunoscut". Campul `proceduri` a disparut definitiv, deci
    // falimentul nu mai poate fi distins de insolventa.
    //
    // De aici regula: putem AVERTIZA, dar nu absolvim niciodata.
    //   - sursa numita + inInsolventa===true  -> "DA"
    //   - orice altceva                        -> null, adica "Indisponibil"
    // Nu returnam niciodata "NU": intr-o verificare de risc, lipsa informatiei nu
    // are voie sa devina liniste. Un fals negativ aici costa un client.
    if (!json.sursa || json.sursa === 'necunoscut') return null
    if (json.inInsolventa !== true) return null

    return { inInsolventa: true, sursa: String(json.sursa) }
  } catch (_) {
    return null
  }
}

// Insolventa din API-ul oficial de bilanturi ANAF (gratuit, fara cheie). La firmele in
// procedura, ONRC adauga la denumire un sufix ("-IN INSOLVENTA", "-IN FALIMENT") care
// apare in campul `deni` al bilantului. Semnalul e legat de CUI, nu de nume — fara riscul
// omonimelor de pe portal. Adaugat 2026-10-25, cand cuiscan a pierdut accesul la BPI.
//
// Ne uitam DOAR la cel mai recent bilant depus (anul trecut, altfel -2, -3): o firma
// reorganizata care si-a scos sufixul nu mai e marcata. "IN LICHIDARE" nu e insolventa
// (dizolvare voluntara) si nu se marcheaza.
// Aceeasi regula asimetrica ca la cuiscan: fara sufix -> null ("Indisponibil"), niciodata
// "NU" — o insolventa deschisa dupa ultimul bilant nu are cum sa apara aici.
// Masurat 2026-10-25: sufixul apare si fara "IN" ("SEGAMA SRL- FALIMENT"), deci cuvantul
// de procedura e acceptat si singur, dar doar la FINALUL denumirii. Si: multe firme in
// insolventa (dosar deschis pe portal) au denumirea ANAF FARA sufix — acoperire partiala.
const SUFIX_INSOLVENTA = /\bIN (INSOLVENTA|INSOLVENCY|REORGANIZARE|FALIMENT|BANKRUPTCY)\b|\b(INSOLVENTA|INSOLVENCY|REORGANIZARE|FALIMENT|BANKRUPTCY)$/
const PRACTICIAN_INSOLVENTA = /\b(SPRL|IPURL)\b|CABINET (INDIVIDUAL )?DE INSOLVENTA/

async function getInsolventaAnaf(cui) {
  const cuiCurat = String(cui).replace(/^RO/i, '').replace(/\s/g, '').trim()
  if (!/^\d{1,10}$/.test(cuiCurat)) return null
  const anCurent = new Date().getFullYear()
  for (const an of [anCurent - 1, anCurent - 2, anCurent - 3]) {
    try {
      const resp = await fetch(`https://webservicesp.anaf.ro/bilant?an=${an}&cui=${cuiCurat}`, {
        signal: AbortSignal.timeout(6000),
      })
      if (!resp.ok) return null
      const json = await resp.json()
      const deni = String(json?.deni || '').trim()
      if (!deni) continue // bilant nedepus pe anul asta -> anul anterior
      const nume = foldNume(deni)
      // Practicienii in insolventa ("... IN INSOLVENTA SPRL", cabinete individuale) au
      // cuvantul in NUME, nu ca sufix de procedura — ar fi marcati fals.
      if (PRACTICIAN_INSOLVENTA.test(nume)) return null
      const m = nume.match(SUFIX_INSOLVENTA)
      if (!m) return null
      const cuvant = m[1] || m[2]
      const stadiu = cuvant === 'FALIMENT' || cuvant === 'BANKRUPTCY' ? 'faliment'
        : cuvant === 'REORGANIZARE' ? 'reorganizare' : 'insolventa'
      return { inInsolventa: true, sursa: `ANAF — bilanț ${an}: „${deni}”`, stadiu, an }
    } catch (_) {
      return null
    }
  }
  return null
}

app.post('/due-diligence', async (req, res) => {
  const { cui, denumire, client_version } = req.body || {}

  // ─── Varianta C — poarta se aplica DOAR clientilor care stiu sa afiseze refuzul ───
  // Aplicatiile <= 1.2.3 (Android) / 1.0.3 (iOS) nu trimit `client_version`. Pentru ele
  // raspunsul ramane BIT-IDENTIC cu cel de dinainte. Daca le-am aplica poarta, ar afisa
  // "Debug: 400" + "Niciun dosar gasit pe portal.just.ro" — adica exact minciuna pe care
  // o reparam — pana cand fiecare utilizator isi actualizeaza aplicatia din magazin
  // (saptamani, nu zile; unii niciodata). Ramura se sterge cand `1.2.3` dispare din teren.
  const clientNou = typeof client_version === 'string' && client_version.length > 0

  if (clientNou) {
    // Modulul verifica FIRME. O persoana fizica nu are CUI, deci CUI-ul obligatoriu e
    // poarta — nu o lista de forme juridice: `forma_juridica` vine GOALA de la ANAF
    // pentru PFA, II si institutii publice (masurat 2026-08-25), deci nu se poate valida.
    if (!cui) {
      return res.status(400).json({ error: 'CUI obligatoriu', motiv: 'cui_lipsa' })
    }
    if (!denumire) {
      return res.status(400).json({ error: 'Denumire obligatorie', motiv: 'denumire_lipsa' })
    }
  } else if (!cui && !denumire) {
    return res.status(400).json({ error: 'Furnizeaza CUI sau denumire firma' })
  }

  // Denumirea NU se logheaza, intentionat. Restul modulului e trecator — interogheaza,
  // afiseaza, nu retine nimic. Logurile Railway sunt SINGURUL loc unde ceva persista,
  // iar pentru un PFA denumirea e numele unei persoane fizice. CUI-ul e suficient
  // pentru diagnostic; numele se obtine de la ANAF intr-un apel, cand chiar e nevoie.
  // Nu pune denumirea la loc "ca sa fie mai usor de depanat".
  console.log(`[due-diligence] Verificare: CUI=${cui} / client=${client_version || 'vechi'}`)

  // Pas 1 — ANAF primul (avem nevoie de denumire pentru portal)
  let anaf = null
  let anafOk = false
  let anafMotiv = 'necautat'
  if (cui) {
    try {
      const r = await getAnafData(cui)
      if (r && r.stare === 'gasit') { anaf = r.firma; anafOk = true; anafMotiv = 'gasit' }
      else { anafMotiv = (r && r.stare) || 'indisponibil' }
    } catch (_) { anafMotiv = 'indisponibil' }
  }

  // Poarta a doua: daca ANAF nu confirma existenta firmei, nu mai interogam nimic.
  // "CUI inexistent" si "ANAF picat" primesc mesaje DIFERITE — al doilea nu are voie
  // sa afirme nimic despre firma.
  if (clientNou && !anaf) {
    const inexistent = anafMotiv === 'inexistent'
    return res.status(400).json({
      error: inexistent ? 'CUI inexistent in evidenta ANAF' : 'ANAF indisponibil',
      motiv: inexistent ? 'cui_inexistent' : 'anaf_indisponibil',
    })
  }

  // Poarta a treia — denumirea tastata trebuie sa aiba legatura cu CUI-ul.
  // Fara ea, "CRETU LUCIAN" + CUI-ul unei firme reale intorcea 95 de dosare ale unor
  // persoane fizice diferite, afisate sub numele si datele fiscale ale firmei: borsul,
  // pe usa din dos, si mai convingator decat inainte fiindca avea acoperirea unui CUI
  // valid. Verificat pe date reale 2026-08-26.
  // Comparatie tolerantă, in ambele sensuri, dupa pliere: "TERRA CONSTRUCTII" si
  // "SC TERRA CONSTRUCTII SRL" trec amandoua, "CRETU LUCIAN" nu. Prinde si greselile
  // de tastare, nu doar nepotrivirile grosolane.
  if (clientNou) {
    const oficial = foldNume(anaf.denumire || '')
    const tastat = foldNume(denumire)
    if (!oficial || !tastat || !(oficial.includes(tastat) || tastat.includes(oficial))) {
      return res.status(400).json({
        error: 'Denumirea nu corespunde CUI-ului',
        motiv: 'denumire_gresita',
        denumire_oficiala: anaf.denumire || null,
      })
    }
  }

  // Pas 2 — portal + openapi + BPI in paralel
  // Clientii noi pornesc MEREU de la denumirea oficiala ANAF — e autoritativa si
  // corespunde CUI-ului deja verificat. Precedenta inversa (numele tastat primul) e
  // cea care a produs defectul de mai sus. Clientii vechi o pastreaza (varianta C):
  // ei pot cauta si fara CUI, deci numele tastat e tot ce au.
  const numePentruPortal = clientNou ? (anaf?.denumire || '') : (denumire || anaf?.denumire || '')
  // Acelasi motiv ca mai sus: numele oficial ANAF poate fi numele unui om (PFA).
  console.log(`[due-diligence] Cautare portal pornita (CUI=${cui})`)

  // BPI: semnalul ANAF (legat de CUI) are prioritate; cuiscan ramane rezerva.
  const [openapiResult, dosareResult, bpiResult, balanteResult] = await Promise.allSettled([
    cui ? getOpenapiData(cui) : Promise.resolve(null),
    numePentruPortal ? getDosarePortal(numePentruPortal) : Promise.resolve({ dosare: [], total: 0 }),
    cui ? Promise.all([getInsolventaAnaf(cui), getBpiData(cui)]).then(([a, c]) => a || c) : Promise.resolve(null),
    cui ? getBalanteData(cui) : Promise.resolve(null),
  ])

  const portalVal = dosareResult.status === 'fulfilled' ? dosareResult.value : null
  const dosare = portalVal?.dosare ?? []
  const totalPortal = portalVal?.total ?? 0

  // Zero dosare inseamna trei lucruri diferite. Clientul vechi le scria pe toate
  // "Niciun dosar gasit" — liniste falsa. Serverul spune acum CARE din ele e.
  let motivPortal
  if (!numePentruPortal) motivPortal = 'necautat'
  else if (dosareResult.status !== 'fulfilled') motivPortal = 'portal_indisponibil'
  else if (dosare.length === 0) motivPortal = 'fara_dosare'
  else motivPortal = 'gasit'

  const oaVal = openapiResult.status === 'fulfilled' ? openapiResult.value : null
  const openapi = oaVal && oaVal.stare === 'gasit' ? oaVal.firma : null
  const openapiMotiv = cui ? (oaVal?.stare || 'indisponibil') : 'necautat'

  const balVal = balanteResult.status === 'fulfilled' ? balanteResult.value : null
  const situatiiFinanciare = balVal && balVal.stare === 'gasit' ? { an: balVal.an, ...balVal.date } : null
  const financiarMotiv = cui ? (balVal?.stare || 'indisponibil') : 'necautat'

  res.json({
    // ─── campuri istorice, forma neschimbata pentru clientii vechi ───
    anaf,
    openapi,
    dosare_portal: dosare,
    bpi: bpiResult.status === 'fulfilled' ? bpiResult.value : null,
    surse: {
      anaf: anafOk,
      openapi: openapi !== null,
      portal: dosareResult.status === 'fulfilled',
      bpi: bpiResult.status === 'fulfilled' && bpiResult.value !== null,
    },
    // ─── campuri noi; clientii vechi le ignora ───
    motive: { anaf: anafMotiv, onrc: openapiMotiv, portal: motivPortal, financiar: financiarMotiv },
    total_portal: totalPortal,
    situatii_financiare: situatiiFinanciare,
  })
})

// ─── Stiri juridice (juridice.ro RSS) ────────────────────────────────────────

let stiriCache = { data: null, ts: 0 }
const STIRI_TTL = 6 * 60 * 60 * 1000

function decodeHtmlEntities(str) {
  return str
    .replace(/&#8211;/g, '–').replace(/&#8212;/g, '—')
    .replace(/&#8230;/g, '…').replace(/&#8216;/g, '‘')
    .replace(/&#8217;/g, '’').replace(/&#8220;/g, '“')
    .replace(/&#8221;/g, '”').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#\d+;/g, '')
}

function stripCdata(str) {
  return str.replace(/<!\[CDATA\[|\]\]>/g, '').trim()
}

const CATEGORII_RELEVANTE = [
  'drept civil', 'drept penal', 'drept procesual civil', 'drept procesual penal',
  'dreptul muncii', 'drept comercial', 'insolven', 'drept fiscal',
  'drept constitu', 'drept administrativ', 'dreptul familiei',
  'avocat', 'barou', 'jurispruden', 'iccj', 'ccr', 'curtea constitu',
  'executare silit', 'dreptul securit', 'legisla', 'dreptul uniunii',
  'drept imobiliar', 'dreptul propriet', 'raspundere', 'contencios',
]

function esteRelevant(categorii) {
  const joined = categorii.join(' ').toLowerCase()
  return CATEGORII_RELEVANTE.some(k => joined.includes(k))
}

async function fetchStiriJuridice() {
  const now = Date.now()
  if (stiriCache.data && now - stiriCache.ts < STIRI_TTL) return stiriCache.data

  const resp = await fetch('https://www.juridice.ro/feed', {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LexioApp/1.0)' },
    signal: AbortSignal.timeout(10000),
  })
  if (!resp.ok) throw new Error(`juridice.ro HTTP ${resp.status}`)
  const xml = await resp.text()

  const EXCLUDE_DOMAINS = ['cariere.juridice.ro', 'citate.juridice.ro']

  const items = extractAll(xml, 'item')
    .map(item => {
      const link = (extractOne(item, 'link') || '').trim()
      if (EXCLUDE_DOMAINS.some(d => link.includes(d))) return null

      const rawTitle = stripCdata(extractOne(item, 'title') || '')
      const title = decodeHtmlEntities(rawTitle)
      const pubDate = (extractOne(item, 'pubDate') || '').trim()
      const cats = extractAll(item, 'category').map(c => stripCdata(c))

      if (!esteRelevant(cats)) return null

      return { title, link, pubDate, categorii: cats.slice(0, 2) }
    })
    .filter(Boolean)
    .slice(0, 8)

  stiriCache = { data: items, ts: now }
  return items
}

app.get('/stiri-juridice', async (req, res) => {
  try {
    const stiri = await fetchStiriJuridice()
    res.json({ stiri })
  } catch (e) {
    console.log('[stiri-juridice] Eroare:', e.message)
    res.status(502).json({ stiri: [], error: e.message })
  }
})

// ─── Modificari legislative (Monitorul Oficial) ──────────────────────────────

let modificariCache = { data: null, ts: 0 } // v3
const MODIFICARI_TTL = 60 * 60 * 1000

function normalizeText(str) {
  return (str || '').toLowerCase()
    .replace(/ă/g, 'a').replace(/â/g, 'a').replace(/î/g, 'i')
    .replace(/ș/g, 's').replace(/ț/g, 't')
    .replace(/ş/g, 's').replace(/ţ/g, 't')
}

function determinaTip(titlu) {
  const t = normalizeText(titlu)
  if (/^lege[a\s]/.test(t)) return 'Lege'
  if (t.includes('ordonanta de urgenta') || t.startsWith('oug ')) return 'OUG'
  if (/^ordonanta/.test(t)) return 'OG'
  if (/^hotarare/.test(t)) return 'HG'
  if (/^decizie/.test(t)) return 'Decizie'
  if (/^decret/.test(t)) return 'Decret'
  if (/^ordin/.test(t)) return 'Ordin'
  if (/^norme/.test(t) || /^regulament/.test(t) || /^instructiuni/.test(t)) return 'Ordin'
  return null
}

function esteActRelevant(titlu) {
  const t = normalizeText(titlu)
  return /^(lege[a\s]|ordonanta|hotarare|decizie|decret|ordin|norme|regulament|instructiuni|oug )/.test(t)
}

function stripTags(str) {
  return str.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

async function fetchModificariLegislative() {
  const now = Date.now()
  if (modificariCache.data && now - modificariCache.ts < MODIFICARI_TTL) {
    return modificariCache.data
  }

  const resp = await fetch('https://www.monitoruloficial.ro', {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'ro-RO,ro;q=0.9,en;q=0.8',
    },
    signal: AbortSignal.timeout(20000),
  })
  if (!resp.ok) throw new Error(`monitoruloficial.ro HTTP ${resp.status}`)
  const html = await resp.text()

  // Structura reala confirmata:
  // <h4 style="..."><a href="/Monitorul-Oficial--PI--NR--AN.html" target="_blank">
  //   <i class="fas fa-file-pdf"></i> M. Of. nr. <strong>NR</strong> din <strong>DATA</strong>
  // </a></h4>
  // <p class="pemt">Emitent</p>
  // <p style="text-align:justify;">Titlu act</p>
  const acte = []
  const BASE = 'https://www.monitoruloficial.ro'

  const blockRe = /<h4[^>]*>\s*<a[^>]+href="(\/Monitorul-Oficial--PI[^"]+)"[^>]*>[\s\S]*?<strong>(\d+)<\/strong>\s*din\s*<strong>([^<]+)<\/strong>[\s\S]*?<\/a>\s*<\/h4>\s*<p[^>]*class="pemt"[^>]*>([\s\S]*?)<\/p>\s*<p[^>]*>([\s\S]*?)<\/p>/gi
  let m
  while ((m = blockRe.exec(html)) !== null) {
    const href = BASE + m[1]
    const numarMo = m[2].trim()
    const dataMo = m[3].trim()
    const emitent = stripTags(m[4]).trim()
    const titlu = stripTags(m[5]).trim()

    if (titlu && titlu.length > 5) {
      acte.push({ titlu, emitent, href, numarMo, dataMo })
    }
  }

  console.log(`[modificari-legislative] Total acte gasite: ${acte.length}`)

  const acteRelevante = acte
    .filter(a => esteActRelevant(a.titlu))
    .map(a => ({
      titlu: a.titlu,
      tip: determinaTip(a.titlu) || 'Act',
      emitent: a.emitent,
      numar_mo: a.numarMo,
      data: a.dataMo,
      link: a.href,
    }))
    .filter((a, i, arr) => arr.findIndex(b => b.titlu === a.titlu) === i)
    .slice(0, 20)

  console.log(`[modificari-legislative] Acte relevante: ${acteRelevante.length}`)

  modificariCache = { data: acteRelevante, ts: now }
  return acteRelevante
}

app.get('/modificari-legislative', async (req, res) => {
  try {
    const acte = await fetchModificariLegislative()
    res.json({ acte, last_updated: modificariCache.ts || Date.now() })
  } catch (e) {
    console.log('[modificari-legislative] Eroare:', e.message)
    res.status(502).json({ acte: [], error: e.message })
  }
})

// ─── LEGISLATIE ──────────────────────────────────────────────────────────────

const LEGI = [
  { id: 175630, act: 'Codul Civil', domeniu: 'Civil' },
  { id: 175638, act: 'Codul de Procedură Civilă', domeniu: 'Civil' },
  { id: 164673, act: 'Codul Penal', domeniu: 'Penal' },
  { id: 164674, act: 'Codul de Procedură Penală', domeniu: 'Penal' },
  { id: 1513,   act: 'Legea 31/1990', domeniu: 'Comercial' },
  { id: 10244,  act: 'Legea 26/1990', domeniu: 'Comercial' },
  { id: 158638, act: 'Legea 85/2014 (Insolvență)', domeniu: 'Insolventa' },
  { id: 46906,  act: 'Codul Muncii', domeniu: 'Muncii' },
  { id: 163612, act: 'Codul Fiscal', domeniu: 'Fiscal' },
  { id: 163607, act: 'Codul de Procedură Fiscală', domeniu: 'Fiscal' },
]

async function scrapeLege(docId, actNormativ, domeniu) {
  const existingNrs = new Set()
  if (supabase) {
    const { data: existing } = await supabase
      .from('legislatie_articole')
      .select('nr_articol')
      .eq('act_normativ', actNormativ)
    ;(existing || []).forEach(r => existingNrs.add(r.nr_articol))
    console.log(`[legislatie] ${actNormativ}: ${existingNrs.size} articole deja in DB`)
  }

  const fetchHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ro-RO,ro;q=0.9,en;q=0.8',
  }

  function fetchCuTimeout(url, ms) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), ms)
    return fetch(url, { headers: fetchHeaders, signal: ctrl.signal })
      .finally(() => clearTimeout(timer))
  }

  // Pas 1: fetch TOC → extrage URL document real + toti anchorii
  const tocUrl = `https://legislatie.just.ro/Public/DetaliiDocumentAfis/${docId}`
  console.log(`[legislatie] Fetch TOC: ${actNormativ}`)
  const tocResp = await fetchCuTimeout(tocUrl, 30000)
  if (!tocResp.ok) throw new Error(`TOC HTTP ${tocResp.status}`)
  console.log(`[legislatie] TOC primit, parsez...`)
  const tocHtml = await tocResp.text()

  // Extrage ID-ul real al documentului din link-uri de tip /Public/DetaliiDocument/XXXXX
  const docIdMatch = tocHtml.match(/href="\/Public\/DetaliiDocument\/(\d+)[#"]/)
  const realDocId = docIdMatch ? docIdMatch[1] : String(docId)
  const docUrl = `https://legislatie.just.ro/Public/DetaliiDocument/${realDocId}`

  // Extrage toti anchorii articolelor (id_art...)
  const anchors = []
  const seen = new Set()
  for (const m of tocHtml.matchAll(/href="[^"]*#(id_art[^"&]+)"/g)) {
    if (!seen.has(m[1])) { seen.add(m[1]); anchors.push(m[1]) }
  }
  console.log(`[legislatie] Doc URL: ${docUrl} | ${anchors.length} anchori din TOC`)

  if (!anchors.length) {
    console.log(`[legislatie] Niciun anchor in TOC pentru ${actNormativ}, skip`)
    return []
  }

  // Pas 2: fetch documentul complet
  console.log(`[legislatie] Fetch document HTML: ${actNormativ}`)
  const docResp = await fetchCuTimeout(docUrl, 120000)
  if (!docResp.ok) throw new Error(`Doc HTTP ${docResp.status}`)
  console.log(`[legislatie] Document primit, parsez...`)
  const docHtml = await docResp.text()
  console.log(`[legislatie] HTML primit: ${Math.round(docHtml.length / 1024)} KB`)

  // Verifica daca articolele sunt in HTML (nu AJAX)
  if (!docHtml.includes(`id="${anchors[0]}"`)) {
    console.log(`[legislatie] Ancori absenti din HTML — site foloseste AJAX lazy load, skip`)
    return []
  }

  // Pas 3: extrage textul fiecarui articol din HTML
  let nouExtrase = 0
  let sarite = 0

  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i]
    const startIdx = docHtml.indexOf(`id="${anchor}"`)
    if (startIdx === -1) continue

    const nextIdx = i + 1 < anchors.length
      ? docHtml.indexOf(`id="${anchors[i + 1]}"`, startIdx + 1)
      : -1
    const endIdx = nextIdx !== -1 ? nextIdx : Math.min(startIdx + 8000, docHtml.length)

    const segment = docHtml.substring(startIdx, endIdx)
    const rawText = segment
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#\d+;/g, ' ')
      .replace(/\s+/g, ' ').trim()

    if (!rawText || rawText.length < 10) continue

    const artMatch = rawText.match(/^(Art\.?\s*\d+[\^]?[a-z]?)\s*[-—.]?\s*(.{0,150?}?)\s{2,}([\s\S]*)/)
    const nrArticol = artMatch ? artMatch[1].trim() : anchor
    const titluArticol = artMatch && artMatch[2] && artMatch[2].length < 150 ? artMatch[2].trim() || null : null
    const textArticol = (artMatch ? artMatch[3] : rawText).replace(/\s+/g, ' ').trim()

    if (textArticol.length < 5) continue

    if (existingNrs.has(nrArticol)) {
      sarite++
    } else {
      if (supabase) {
        await supabase.from('legislatie_articole').insert({
          act_normativ: actNormativ,
          domeniu,
          nr_articol: nrArticol,
          titlu_articol: titluArticol,
          text_articol: textArticol.substring(0, 5000),
          mo_nr: null,
          mo_data: null,
        })
      }
      existingNrs.add(nrArticol)
      nouExtrase++
    }

    if ((i + 1) % 100 === 0) {
      console.log(`[legislatie] ${actNormativ}: ${i + 1}/${anchors.length} | noi: ${nouExtrase} | sarite: ${sarite}`)
    }
  }

  console.log(`[legislatie] Finalizat ${actNormativ}: ${nouExtrase} noi, ${sarite} sarite`)
  return []
}

// GET /legislatie/test-fetch — diagnosticare conectivitate
app.get('/legislatie/test-fetch', async (req, res) => {
  const url = 'https://legislatie.just.ro/Public/DetaliiDocumentAfis/175630'
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 15000)
  try {
    const start = Date.now()
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: ctrl.signal,
    })
    clearTimeout(timer)
    const html = await resp.text()
    const anchors = [...html.matchAll(/href="[^"]*#(id_art[^"&]+)"/g)].length
    res.json({ ok: true, status: resp.status, htmlKB: Math.round(html.length / 1024), anchors, ms: Date.now() - start })
  } catch (e) {
    clearTimeout(timer)
    res.json({ ok: false, error: e.message })
  }
})

// GET /legislatie/status
app.get('/legislatie/status', async (req, res) => {
  if (!supabase) return res.status(503).json({ error: 'Supabase not configured' })

  const LEGI_NAMES = [
    'Codul Civil', 'Codul de Procedura Civila', 'Codul Penal',
    'Codul de Procedura Penala', 'Legea 31/1990', 'Legea 26/1990',
    'Legea 85/2014 (Insolventa)', 'Codul Muncii', 'Codul Fiscal',
    'Codul de Procedura Fiscala',
  ]

  const stats = {}
  let total = 0
  for (const act of LEGI_NAMES) {
    const { count, error: e } = await supabase
      .from('legislatie_articole')
      .select('*', { count: 'exact', head: true })
      .eq('act_normativ', act)
    if (e || !count) continue
    const { data: sample } = await supabase
      .from('legislatie_articole')
      .select('domeniu, updated_at')
      .eq('act_normativ', act)
      .limit(1)
    stats[act] = { count, domeniu: sample?.[0]?.domeniu || '', updated_at: sample?.[0]?.updated_at || '' }
    total += count
  }

  res.json({ acte: stats, total })
})

// POST /legislatie/scrape — admin only
app.post('/legislatie/scrape', async (req, res) => {
  const adminKey = req.headers['x-admin-key']
  if (!process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
    return res.status(403).json({ error: 'Forbidden' })
  }
  if (!supabase) return res.status(503).json({ error: 'Supabase not configured' })

  const { doc_id, act_normativ, domeniu } = req.body

  if (doc_id && act_normativ && domeniu) {
    res.json({ message: `Scraping pornit pentru ${act_normativ}` })

    scrapeLege(doc_id, act_normativ, domeniu).then(async (articole) => {
      if (!articole.length) return console.log(`[legislatie] Niciun articol: ${act_normativ}`)
      await supabase.from('legislatie_articole').delete().eq('act_normativ', act_normativ)
      for (let i = 0; i < articole.length; i += 500) {
        await supabase.from('legislatie_articole').insert(articole.slice(i, i + 500))
      }
      console.log(`[legislatie] ✓ Salvat ${articole.length} articole: ${act_normativ}`)
    }).catch(e => console.log(`[legislatie] ✗ Eroare ${act_normativ}:`, e.message))
    return
  }

  // Scrape toate legile
  res.json({ message: 'Scraping toate legile pornit' })
  scrapeToate()
})

// POST /legislatie/cauta
app.post('/legislatie/cauta', async (req, res) => {
  if (!supabase) return res.status(503).json({ error: 'Supabase not configured' })

  const { query, domeniu } = req.body
  if (!query?.trim()) return res.status(400).json({ error: 'Query required' })

  try {
    let termeni = [query.trim()]

    if (process.env.GROK_API_KEY) {
      try {
        const grokResp = await fetch('https://api.x.ai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${process.env.GROK_API_KEY}`,
          },
          body: JSON.stringify({
            model: 'grok-3-mini',
            messages: [
              {
                role: 'system',
                content: 'Ești asistent juridic specializat în drept românesc. La o interogare, returnezi DOAR un JSON array cu 3-5 termeni juridici cheie în română pentru căutare în legislație. Fără explicații.',
              },
              {
                role: 'user',
                content: `Interogare: "${query}"\nJSON array termeni:`,
              },
            ],
            max_tokens: 100,
          }),
        })

        if (grokResp.ok) {
          const grokData = await grokResp.json()
          const content = grokData.choices?.[0]?.message?.content?.trim() || ''
          const match = content.match(/\[[\s\S]*?\]/)
          if (match) {
            const parsed = JSON.parse(match[0])
            if (Array.isArray(parsed) && parsed.length > 0) {
              termeni = parsed.map(t => String(t).toLowerCase().trim()).filter(Boolean)
            }
          }
        }
      } catch (e) {
        console.log('[legislatie/cauta] Grok fallback la query original:', e.message)
      }
    }

    console.log(`[legislatie/cauta] "${query}" → [${termeni.join(', ')}]`)

    const { data, error } = await supabase.rpc('cauta_legislatie', {
      p_termeni: termeni.slice(0, 4),
      p_domeniu: domeniu || 'Toate',
    })

    if (error) {
      console.log('[legislatie/cauta] Supabase eroare:', error.message)
      return res.status(500).json({ error: error.message })
    }

    // Grupeaza pe act normativ
    const grouped = {}
    for (const art of (data || [])) {
      if (!grouped[art.act_normativ]) {
        grouped[art.act_normativ] = { act_normativ: art.act_normativ, domeniu: art.domeniu, articole: [] }
      }
      grouped[art.act_normativ].articole.push({
        nr: art.nr_articol,
        titlu: art.titlu_articol,
        text: art.text_articol,
        moNr: art.mo_nr,
        moData: art.mo_data,
      })
    }

    const rezultate = Object.values(grouped)
    console.log(`[legislatie/cauta] ${data?.length || 0} articole din ${rezultate.length} acte`)

    res.json({ rezultate, termeni })
  } catch (e) {
    console.log('[legislatie/cauta] Eroare:', e.message)
    res.status(500).json({ error: e.message })
  }
})

async function scrapeToate() {
  if (!supabase) return console.log('[cron] Supabase not configured, skip')
  console.log('[cron] Start scraping toate legile...')
  for (const lege of LEGI) {
    try {
      const articole = await scrapeLege(lege.id, lege.act, lege.domeniu)
      if (!articole.length) { console.log(`[cron] ✗ 0 articole: ${lege.act}`); continue }
      await supabase.from('legislatie_articole').delete().eq('act_normativ', lege.act)
      for (let i = 0; i < articole.length; i += 500) {
        await supabase.from('legislatie_articole').insert(articole.slice(i, i + 500))
      }
      console.log(`[cron] ✓ ${lege.act}: ${articole.length} articole`)
    } catch (e) {
      console.log(`[cron] ✗ ${lege.act}:`, e.message)
    }
  }
  console.log('[cron] Scraping finalizat.')
}

// Cron dezactivat — scraping manual prin scrape-pdf.js
// cron.schedule('0 3 * * 0', () => { scrapeToate() }, { timezone: 'Europe/Bucharest' })

// Keep-alive: ping Supabase luni + joi la 09:00 pentru a preveni pauza free tier
cron.schedule('0 9 * * 1,4', async () => {
  if (!supabase) return
  try {
    await supabase.from('profiles').select('id').limit(1)
    console.log('[keep-alive] Supabase ping OK')
  } catch (e) {
    console.log('[keep-alive] Supabase ping eroare:', e.message)
  }
}, { timezone: 'Europe/Bucharest' })

const PORT = process.env.PORT || 3000
app.listen(PORT, () => console.log(`Lexio scraper pornit pe portul ${PORT}`))
