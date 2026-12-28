import { Router, type Request } from 'express'
import { capture } from '../../ops/analytics.ts'
import { refuse, routesOn } from '../../http/apiRoute.ts'
import { env } from '../../env.ts'
import { sendMail } from '../../ops/mailer.ts'
import type { ProductFeedbackInput } from '../../../shared/productFeedback.ts'
import { rateLimiter } from '../../http/rateLimit.ts'

/**
 * `POST /api/product-feedback`: a short note from a signed-in person to the
 * people running this instance, emailed to `FEEDBACK_EMAIL`. Nothing is
 * stored. With the address unset the feature is off: `/api/me` says so and
 * the app shows no Feedback button.
 */

export function productFeedbackEnabled(): boolean {
  return !!env.FEEDBACK_EMAIL
}

/* a note is a few a day at most; this only stops a script from filling the inbox */
const notes = rateLimiter({ limit: 5, windowMs: 60 * 60 * 1000 })

/** Header values are one line: a name is the sender's to choose. */
function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim()
}

export function productFeedbackEmail(
  from: { name: string; email: string },
  feedback: ProductFeedbackInput,
  to: string,
) {
  const name = oneLine(from.name) || from.email
  return {
    to,
    replyTo: from.email,
    subject: `Doop feedback from ${name}`,
    text: [
      feedback.message,
      '',
      '--',
      `${name} <${from.email}>`,
      ...(feedback.page ? [`Page: ${feedback.page}`] : []),
    ].join('\n'),
  }
}

export const productFeedbackRouter = Router()
const on = routesOn(productFeedbackRouter, '/api/product-feedback')

/** Anyone signed in, while there is an address to send their note `to`. */
const writer = {
  admit: ({ user }: Request) => {
    const to = env.FEEDBACK_EMAIL
    return to ? { to, user: user! } : refuse(404, 'feedback is not set up on this server')
  },
}

on('POST /api/product-feedback', writer, async ({ to, user, body: feedback }) => {
  if (!notes.take(user.id)) return refuse(429, 'that is a lot of feedback in one hour; try again later')
  await sendMail(productFeedbackEmail(user, feedback, to))
  capture(user.id, 'product_feedback_sent', { length: feedback.message.length, page: feedback.page })
  return { ok: true }
})
