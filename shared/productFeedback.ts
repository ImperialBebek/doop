/** Feedback a person leaves the Doop team from the app (the rail, the account
 *  menu, the canvas Help menu). Agents have their own channel: agentFeedback. */

export const MAX_PRODUCT_FEEDBACK_CHARS = 2000

export interface ProductFeedbackInput {
  message: string
  /** the path the person was on, for context; never trusted beyond display */
  page?: string
}
