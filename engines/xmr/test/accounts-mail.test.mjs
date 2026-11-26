// Spec item: email transport without a library: spool files, or a local
// sendmail spawned with an argument array (no shell); headers cannot be
// injected; every message carries the anti-phishing line.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { A, boot, emailAccount, totpNow, verifierOf } from './accounts-helpers.mjs'

test('V-ACC29: spool writes one RFC 5322 .eml per message', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-spool-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const m = A.makeMailer({ mode: 'spool', spoolDir: join(dir, 'out'), from: 'xmrpad <no-reply@xmrpad.test>' })
  await m.send({ to: 'a@example.org', subject: 'hello', text: 'line one\nline two' })
  const files = readdirSync(join(dir, 'out'))
  assert.equal(files.length, 1)
  assert.match(files[0], /^\d+-[0-9a-f]{12}\.eml$/)
  const eml = readFileSync(join(dir, 'out', files[0]), 'utf8')
  assert.match(eml, /^From: xmrpad <no-reply@xmrpad\.test>\r\nTo: <a@example\.org>\r\nSubject: hello\r\nDate: .+\r\nMessage-ID: <[0-9a-f]{24}@xmrpad\.test>\r\nMIME-Version: 1\.0\r\n/)
  assert.ok(eml.includes('\r\n\r\nline one\r\nline two\r\n'))
})

test('V-ACC30: sendmail is spawned without a shell, recipient last, and refuses addresses that could be options or headers', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-sendmail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(dir, 'fake-sendmail.mjs')
  const out = join(dir, 'out.json')
  writeFileSync(
    script,
    `import { writeFileSync } from 'node:fs'
let s = ''
process.stdin.on('data', (d) => (s += d))
process.stdin.on('end', () => writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), eml: s })))
`,
  )
  const m = A.makeMailer({ mode: 'sendmail', sendmail: process.execPath, sendmailArgs: [script, '-i'] })
  await m.send({ to: 'b@example.org', subject: 'x', text: 'y' })
  const got = JSON.parse(readFileSync(out, 'utf8'))
  assert.deepEqual(got.argv, ['-i', 'b@example.org'])
  assert.match(got.eml, /^From: .*\r\nTo: <b@example\.org>\r\n/)
  for (const bad of ['-oQ/tmp/x@example.org', 'a@example.org\r\nBcc: c@example.org', 'a b@example.org', '$(id)@example.org', '`id`@example.org', 'a@example.org;rm -rf /']) {
    await assert.rejects(m.send({ to: bad, subject: 'x', text: 'y' }), /invalid address/, bad)
    assert.equal(A.normaliseEmail(bad), null, bad)
  }
  const eml = A.composeEml({ from: 'x <a@b.org>', to: 'c@d.org', subject: 'hi\r\nBcc: e@f.org', text: 'body' })
  assert.ok(!/\r\nBcc:/i.test(eml.split('\r\n\r\n')[0]), 'no header injection through the subject')
  const failing = A.makeMailer({ mode: 'sendmail', sendmail: join(dir, 'does-not-exist') })
  await assert.rejects(failing.send({ to: 'b@example.org', subject: 'x', text: 'y' }), /sendmail/)
})

test('mail off: email sign-in is refused rather than silently undeliverable', async () => {
  const m = A.makeMailer({ mode: 'off' })
  assert.equal(await m.send({ to: 'a@example.org', subject: 'x', text: 'y' }), false)
})

test('mail off: unlock requests are refused and never claim a message was sent', async (t) => {
  const s = await boot({ mailer: A.makeMailer({ mode: 'off' }) })
  t.after(s.close)
  const r = await s.client().post('/api/account/recover/request', { email: 'existing@example.org' })
  assert.equal(r.status, 503)
  assert.match(r.json.error, /email is not available/)
  assert.doesNotMatch(r.text, /message is on its way|sent|check your inbox/i)
})

test('mail off: an already-enrolled email, password and TOTP can still sign in', async (t) => {
  const s = await boot()
  t.after(s.close)
  const enrolled = await emailAccount(s, { email: 'already-enrolled@example.org', password: 'existing password' })
  s.accounts.mailer = A.makeMailer({ mode: 'off' })
  const c = s.client()
  const r = await c.post('/api/account/login/password', {
    email: enrolled.email,
    verifier: verifierOf(enrolled.password),
    totp: totpNow(enrolled.totp.secret, s.c),
  })
  assert.equal(r.status, 200)
  assert.equal(r.data.session.method, 'password')
})
